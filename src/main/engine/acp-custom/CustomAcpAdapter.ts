/**
 * CustomAcpAdapter — 通用本地自定义 ACP v1 引擎适配器（`EngineId = 'acp'`, T2 核心面）。
 *
 * 复用基座：
 *  - `EngineSessionPipeline` + `AcpSessionCore` + `AcpTurnDriver` + `AcpTurnSuppression`
 *  - `acpInitialize` / `acpOpenSession` / `planAcpPermission` / `spawnAcpProcess`
 *  - `NdjsonAcpChannel` + `acpWireDecoder`
 *
 * 核心契约：
 *  1. 诚实两档权限 `default` / `yolo`：严格 `rawKind === 'allow_once'` 才自动放行，其余选项交用户确认；
 *  2. `readOnly === true` 强制 `approval-veto`（拒绝全部审批，实现 `ReadOnlyAttestable`）；
 *  3. 统一取消状态机：`cancel()` 立即开启 post-cancel 抑制、撤销待批权限、发 `session/cancel` 并武装有限宽限兜底；
 *  4. 恢复契约 653 / 587：仅在 `configFingerprint` 一致且 agent 声明 `loadSession`/`resume` 时恢复，
 *     降级前先 `cancelReplaySettlements()` 清定时器防竞态，失败透出 `session.contextLost`；
 *  5. 附件契约 465：仅在 agent 声明 `promptCapabilities.image` 且属白名单安全格式时内联图片，其余退化为路径引用。
 */

import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

import type { CustomAcpConfigFingerprint } from '@shared/customAcp';
import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import type { PermissionMode } from '@shared/types';

import {
  customAcpProfileStore,
  type CustomAcpProfileStore,
} from '../../config/customAcpProfileStore';
import { log } from '../../log/logger';
import { ACP_METHOD } from '../acp/acpChannel';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { planAcpPermission } from '../acp/acpPermission';
import { spawnAcpProcess, type AcpProcess, type AcpProcessExitInfo } from '../acp/acpProcess';
import { AcpSessionCore } from '../acp/acpSessionCore';
import { AcpTurnDriver } from '../acp/acpTurnDriver';
import { AcpTurnSuppression, type AcpSuppressionTiming } from '../acp/acpTurnSuppression';
import { acpCumulativeBreakdown } from '../acp/acpWire';
import { readInlineImageAsync } from '../attachments';
import type {
  DialectCensusAware,
  EngineAdapter,
  ReadOnlyAttestable,
  ReadOnlyAttestation,
} from '../EngineAdapter';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  decodeResult,
  type CanonicalFrame,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ResolvedProtocolProfile,
} from '../ir';
import { DEFAULT_ACP_FALLBACK_PROFILE } from '../plugins/acp.plugin';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { buildCustomAcpSpawnEnv, createCustomAcpRedactor } from './acpEnv';
import { decodeCustomAcpSessionUpdate } from './acpWireDecoder';
import {
  classifyCustomAcpError,
  parseCustomAcpInitialize,
  parseCustomAcpPermissionParams,
  parseCustomAcpPromptResult,
  parseCustomAcpSessionOpen,
  parseSessionUpdateParams,
} from './dialect/jsonRpc';
import { NdjsonAcpChannel } from './ndjsonAcpChannel';

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const INIT_TIMEOUT_MS = 30_000;
const SESSION_OPEN_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 5_000;

interface PendingPermission {
  readonly resolve: (response: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }) => void;
}

export interface CustomAcpInjectedTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderrTail?: readonly string[];
  readonly dispose: () => Promise<void>;
  readonly onExit?: (cb: (info: AcpProcessExitInfo) => void) => void;
}

export interface CustomAcpAdapterOptions {
  readonly sessionId?: string;
  readonly profileId: string;
  readonly cwd: string;
  readonly permissionMode?: PermissionMode;
  readonly resumeSessionId?: string;
  readonly expectedConfigFingerprint?: CustomAcpConfigFingerprint;
  readonly quietResumeFallback?: boolean;
  readonly systemPrompt?: string;
  readonly unattended?: boolean;
  readonly readOnly?: boolean;
  readonly turnTimeoutMin?: number;
  readonly protocolProfile?: ResolvedProtocolProfile;
  readonly store?: CustomAcpProfileStore;
  readonly replayQuietMs?: AcpSuppressionTiming;
  readonly cancelGraceMs?: number;
  readonly eofDrainMs?: number;
  /** 测试专用传输注入缝（绕过真实子进程 spawn，走完整 NdjsonAcpChannel + 协议栈）。 */
  readonly createTransport?: (opts: {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    redact: (s: string) => string;
  }) => CustomAcpInjectedTransport;
}

export { DEFAULT_ACP_FALLBACK_PROFILE };

function fingerprintsMatch(
  expected: CustomAcpConfigFingerprint | undefined,
  current: CustomAcpConfigFingerprint,
): boolean {
  if (!expected) return true;
  if (expected.version !== current.version || expected.mode !== current.mode) return false;
  if (expected.mode === 'ephemeral' && expected.bootId !== current.bootId) return false;
  return expected.hash === current.hash;
}

export class CustomAcpAdapter implements EngineAdapter, DialectCensusAware, ReadOnlyAttestable {
  readonly dialectCensus = new DialectCensusTracker('acp');

  private readonly store: CustomAcpProfileStore;
  private readonly readOnly: boolean;
  private readonly unattended: boolean;
  private readonly cancelGraceMs: number;
  private readonly pipeline: EngineSessionPipeline;
  private readonly core: AcpSessionCore<PendingPermission>;
  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnDriver: AcpTurnDriver<PendingPermission>;
  private readonly suppression: AcpTurnSuppression;

  private permissionMode: PermissionMode;
  private engineSessionId = '';
  private proc: AcpProcess | undefined;
  private injectedTransport: CustomAcpInjectedTransport | undefined;
  private channel: NdjsonAcpChannel | undefined;
  private redact: (text: string) => string = (s) => s;

  private supportsLoadSession = false;
  private supportsResumeSession = false;
  private supportsImagePrompt = false;
  private effectiveSystemPrompt: string | undefined;
  private systemPromptPending = false;

  private started = false;
  private disposed = false;
  private cancelRequestedForTurn = 0;
  private cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
  private turnError: { message: string; code?: string; transient?: boolean } | undefined;

  private static nextKernelSeq = 0;

  constructor(
    private readonly opts: CustomAcpAdapterOptions,
    emit: EmittedEventSink,
  ) {
    this.store = opts.store ?? customAcpProfileStore;
    this.readOnly = opts.readOnly === true;
    this.unattended = opts.unattended === true;
    this.cancelGraceMs = opts.cancelGraceMs ?? CANCEL_GRACE_MS;
    this.permissionMode = this.readOnly ? 'default' : (opts.permissionMode === 'yolo' ? 'yolo' : 'default');
    this.effectiveSystemPrompt = opts.systemPrompt?.trim() || undefined;

    this.suppression = new AcpTurnSuppression(
      {
        info: (message, data) => log.info('engine.acp-custom', message, data),
        debug: (message, data) => log.debug('engine.acp-custom', message, data),
      },
      opts.replayQuietMs,
    );

    this.pipeline = new EngineSessionPipeline({
      engine: 'acp',
      sessionId: opts.sessionId || `acp:${opts.profileId}#${++CustomAcpAdapter.nextKernelSeq}`,
      profile: opts.protocolProfile ?? DEFAULT_ACP_FALLBACK_PROFILE,
      emit,
      clock: {
        now: () => Date.now(),
        setTimeout: () => 0,
        clearTimeout: () => undefined,
      },
      toolCardOptions: {
        getCwd: () => this.opts.cwd,
        cleanTitle: 'execute-only',
        settledGuard: true,
      },
    });

    this.core = new AcpSessionCore<PendingPermission>({
      toolCards: this.pipeline.turnKernel.toolCards,
      getCwd: () => this.opts.cwd,
      usageProfile: this.pipeline.profile.usage,
    });

    const timeoutMin = Math.max(1, opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN);
    this.turnWatchdog = new TurnWatchdog(
      () => timeoutMin,
      (min) => {
        if (!this.turnDriver.turnActive) return;
        this.turnError = { message: `Custom ACP turn timed out after ${min}m` };
        void this.cancel();
      },
      () => {
        if (!this.turnDriver.turnActive) return;
        void this.dispose();
      },
    );

    this.turnDriver = new AcpTurnDriver<PendingPermission>({
      core: this.core,
      kernel: this.pipeline.turnKernel,
      watchdog: this.turnWatchdog,
      turnSettlement: this.pipeline.profile.turnSettlement,
      turnSettlementController: this.pipeline.settlement,
      prepareTurnEnd: () => {
        const err = this.turnError;
        this.turnError = undefined;
        return err ? { error: err } : undefined;
      },
      onCancelPermissions: () => {
        this.cancelPendingPermissions();
      },
    });
  }

  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  async assertReadOnlyEnforced(): Promise<ReadOnlyAttestation> {
    if (!this.readOnly) {
      throw new Error('CustomAcpAdapter is not running in read-only mode');
    }
    return {
      enforcement: 'approval-veto',
      active: true,
      toolMode: 'unknown',
      detail: 'All ACP session/request_permission calls are vetoed (cancelled)',
    };
  }

  private emitFrames(frames: CanonicalFrame[]): void {
    if (frames.length === 0 || this.pipeline.isDisposed()) return;
    this.pipeline.applyDecodeResult(decodeResult(frames));
  }

  async start(): Promise<{ engineSessionId: string }> {
    if (this.disposed) throw new Error('CustomAcpAdapter has already been disposed');
    if (this.started && this.engineSessionId) return { engineSessionId: this.engineSessionId };

    const resolved = this.store.resolveForSpawn(this.opts.profileId);
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }

    this.redact = createCustomAcpRedactor(Object.values(resolved.decryptedEnv));
    if (!this.effectiveSystemPrompt && resolved.systemPrompt) {
      this.effectiveSystemPrompt = resolved.systemPrompt;
    }

    const env = buildCustomAcpSpawnEnv({
      decryptedEnv: resolved.decryptedEnv,
      usesElectronNode: resolved.usesElectronNode,
    });

    let stdin: Writable;
    let stdout: Readable;
    let closeTransport: () => Promise<void>;

    if (this.opts.createTransport) {
      const transport = this.opts.createTransport({
        command: resolved.spawnSpec.command,
        args: resolved.spawnSpec.args,
        cwd: this.opts.cwd,
        env,
        redact: this.redact,
      });
      this.injectedTransport = transport;
      stdin = transport.stdin;
      stdout = transport.stdout;
      closeTransport = () => transport.dispose();
      transport.onExit?.((info) => this.handleProcessExit(info));
    } else {
      const proc = spawnAcpProcess({
        command: resolved.spawnSpec.command,
        args: resolved.spawnSpec.args,
        cwd: this.opts.cwd,
        env,
        shell: false,
        rawStdioOnly: true,
        redactStderrLine: this.redact,
        logScope: 'engine.acp-custom',
        onExit: (info) => this.handleProcessExit(info),
      });
      if (!proc.child) {
        await proc.dispose();
        throw new Error('Failed to spawn custom ACP process stdio pipes');
      }
      this.proc = proc;
      stdin = proc.child.stdin;
      stdout = proc.child.stdout;
      closeTransport = () => proc.dispose();
    }

    const channel = new NdjsonAcpChannel({
      stdin,
      stdout,
      close: closeTransport,
      eofDrainMs: this.opts.eofDrainMs,
      logScope: 'engine.acp-custom',
      redact: this.redact,
      onClosed: (reason) => this.handleChannelClosed(reason),
    });
    this.channel = channel;

    channel.onRequest(ACP_METHOD.sessionUpdate, (params) => {
      this.handleSessionUpdate(params);
    });
    channel.onRequest(ACP_METHOD.requestPermission, (params) => {
      return this.handlePermissionRequest(params);
    });

    try {
      const initRes = await acpInitialize(channel, {
        protocolVersion: 1,
        expectedProtocolVersion: 1,
        timeoutMs: INIT_TIMEOUT_MS,
        clientInfo: { name: 'CyberSlots', version: '1.0.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        onProtocolMismatch: (actual) =>
          new Error(`Unsupported ACP protocol version: ${String(actual)} (expected 1)`),
      });
      const parsedInit = parseCustomAcpInitialize(initRes.raw);
      this.supportsLoadSession = parsedInit.supportsLoadSession;
      this.supportsResumeSession = parsedInit.supportsResumeSession;
      this.supportsImagePrompt = parsedInit.supportsImagePrompt;

      const acpResumable = this.supportsLoadSession || this.supportsResumeSession;
      const fpOk = fingerprintsMatch(this.opts.expectedConfigFingerprint, resolved.configFingerprint);
      const canAttemptResume = Boolean(this.opts.resumeSessionId && acpResumable && fpOk);
      let resumedSuccessfully = false;
      let contextLostReason: string | undefined;

      if (this.opts.resumeSessionId && !fpOk) {
        contextLostReason = 'custom-acp-config-changed';
      }

      const openRaw = await acpOpenSession(channel, {
        params: { cwd: this.opts.cwd, mcpServers: [] },
        resumeSessionId: canAttemptResume ? this.opts.resumeSessionId : undefined,
        timeoutMs: SESSION_OPEN_TIMEOUT_MS,
        preferNativeResume: this.supportsResumeSession,
        supportsLoadSession: this.supportsLoadSession,
        shouldFallback: (err) => {
          const classified = classifyCustomAcpError(err);
          // 认证失败必须上抛，绝不静默降级新建覆盖上下文
          return !classified.isAuthRequired;
        },
        onResumeStart: () => {
          this.suppression.beginReplay();
        },
        onResumeEnd: ({ expectReplay, aborted }) => {
          this.suppression.endReplay({ expectReplay, aborted });
        },
        onFallback: async (err, createFresh) => {
          // P1-4 竞态收口：先清除全部回放定时器再解除抑制，避免 1200ms 延迟回写 idleSuppressed=true
          this.suppression.cancelReplaySettlements();
          this.suppression.setIdleSuppressed(false);
          contextLostReason = 'resume-fallback';
          log.warn('engine.acp-custom', 'ACP resume/load failed; falling back to session/new', {
            profileId: this.opts.profileId,
            error: this.redact(err instanceof Error ? err.message : String(err)),
          });
          return createFresh();
        },
      });

      const opened = parseCustomAcpSessionOpen(openRaw);
      const nextSessionId = opened.sessionId ?? (canAttemptResume && !contextLostReason ? this.opts.resumeSessionId : undefined);
      if (!nextSessionId) {
        throw new Error('ACP session open response did not include sessionId');
      }
      this.engineSessionId = nextSessionId;
      resumedSuccessfully = Boolean(canAttemptResume && !contextLostReason);
      this.systemPromptPending = Boolean(this.effectiveSystemPrompt && !resumedSuccessfully);
      this.started = true;

      const metaFrames: CanonicalFrame[] = [
        {
          kind: 'session.meta',
          patch: {
            customAcpConfigFingerprint: resolved.configFingerprint,
            acpResumable,
            ...(contextLostReason ? { resumeDowngraded: true } : {}),
          },
        },
        {
          kind: 'modes.update',
          current: this.permissionMode,
          available: ['default', 'yolo'],
          planMode: false,
        },
        { kind: 'session.status', status: 'idle' },
      ];
      if (contextLostReason && !this.opts.quietResumeFallback) {
        metaFrames.push({
          kind: 'session.contextLost',
          reason: contextLostReason,
          transcript: '',
        });
      }
      this.emitFrames(metaFrames);
      return { engineSessionId: this.engineSessionId };
    } catch (err) {
      const classified = classifyCustomAcpError(err);
      const stderrTail = (this.proc?.stderrTail ?? this.injectedTransport?.stderrTail ?? []).slice(-6);
      const detail = stderrTail.length > 0
        ? `${this.redact(classified.message)}\n${this.redact(stderrTail.join('\n'))}`
        : this.redact(classified.message);
      await this.dispose();
      throw new Error(detail);
    }
  }

  async prompt(text: string, attachments?: string[]): Promise<void> {
    if (this.disposed || !this.channel || !this.engineSessionId) {
      throw new Error('CustomAcpAdapter is not started');
    }

    await this.suppression.waitForReplaySettled();
    if (this.disposed) return;

    this.suppression.clearPostCancel();
    this.suppression.setIdleSuppressed(false);
    this.clearCancelGraceTimer();
    this.turnError = undefined;

    const blocks = await this.buildPromptContentBlocks(text, attachments);
    const turnId = this.turnDriver.startTurn();
    this.cancelRequestedForTurn = 0;

    try {
      const rawRes = await this.channel.request(ACP_METHOD.sessionPrompt, {
        sessionId: this.engineSessionId,
        prompt: blocks,
      });
      this.clearCancelGraceTimer();

      const parsed = parseCustomAcpPromptResult(rawRes);
      const breakdown = acpCumulativeBreakdown(parsed.raw);
      if (breakdown) {
        this.core.turnUsage.addCumulative(breakdown, { timing: { untimed: 'n/a' }, calls: 1 });
      }
      const stopReason = this.cancelRequestedForTurn === turnId ? 'cancelled' : parsed.stopReason;
      this.turnDriver.finishTurn(stopReason, { emitIdle: !this.disposed });
    } catch (err) {
      this.clearCancelGraceTimer();
      if (this.cancelRequestedForTurn === turnId) {
        this.turnDriver.finishTurn('cancelled', { emitIdle: !this.disposed });
        return;
      }
      const classified = classifyCustomAcpError(err);
      if (classified.isCanceled) {
        this.turnDriver.finishTurn('cancelled', { emitIdle: !this.disposed });
        return;
      }
      const stderrTail = (this.proc?.stderrTail ?? this.injectedTransport?.stderrTail ?? []).slice(-4);
      const redactedMsg = this.redact(classified.message);
      const fullMsg = stderrTail.length > 0 && !redactedMsg.includes(stderrTail[stderrTail.length - 1]!)
        ? `${redactedMsg}\n${this.redact(stderrTail.join('\n'))}`
        : redactedMsg;
      this.turnError = {
        message: fullMsg,
        ...(classified.code !== undefined ? { code: String(classified.code) } : {}),
      };
      this.turnDriver.finishTurn('error', { emitIdle: !this.disposed });
    }
  }

  async cancel(): Promise<void> {
    if (this.disposed || !this.turnDriver.turnActive) return;
    const turnId = this.turnDriver.turnId;
    this.cancelRequestedForTurn = turnId;
    this.suppression.suppressPostCancel(turnId);
    this.turnDriver.notifyCancel();

    if (this.channel && this.engineSessionId) {
      this.channel.notify(ACP_METHOD.sessionCancel, { sessionId: this.engineSessionId });
    }

    this.clearCancelGraceTimer();
    const timer = setTimeout(() => {
      this.cancelGraceTimer = undefined;
      if (this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) return;
      this.turnDriver.finishTurn('cancelled', { emitIdle: true });
    }, this.cancelGraceMs);
    timer.unref?.();
    this.cancelGraceTimer = timer;
  }

  async setModel(_modelId: string): Promise<ModelSwitchEffect> {
    // Phase 1：通用自定义 ACP 不承诺跨 CLI 统一动态切模型，诚实声明 next-turn。
    return 'next-turn';
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) {
      this.permissionMode = 'default';
      return;
    }
    this.permissionMode = mode === 'yolo' ? 'yolo' : 'default';
    this.emitFrames([
      {
        kind: 'modes.update',
        current: this.permissionMode,
        available: ['default', 'yolo'],
        planMode: false,
      },
    ]);
  }

  async setPlanMode(_active: boolean): Promise<void> {
    // Phase 1：planModeSupport = false，显式 no-op。
  }

  answerPermission(requestId: string, optionId?: string | string[]): boolean {
    const entry = this.core.pendingPermissions.get(requestId);
    if (!entry) return false;
    this.core.pendingPermissions.delete(requestId);

    const chosen = Array.isArray(optionId) ? optionId[0] : optionId;
    const cancelled = !chosen || chosen === CANCELLED_INTERACTION_OPTION_ID;
    entry.resolve(
      cancelled
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: chosen } },
    );
    this.emitFrames([
      {
        kind: 'permission.resolved',
        requestId,
        ...(chosen ? { optionId: chosen } : {}),
      },
    ]);
    return true;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearCancelGraceTimer();
    this.suppression.cancelReplaySettlements();
    this.cancelPendingPermissions();
    this.turnDriver.dispose({ cancelActiveTurn: true, emitIdle: false });
    this.pipeline.setStatus('closed');
    this.pipeline.dispose({ settleOpenTurn: false });

    const channel = this.channel;
    this.channel = undefined;
    if (channel) {
      await channel.close().catch(() => undefined);
    } else if (this.proc) {
      await this.proc.dispose().catch(() => undefined);
    } else if (this.injectedTransport) {
      await this.injectedTransport.dispose().catch(() => undefined);
    }
    this.proc = undefined;
    this.injectedTransport = undefined;
  }

  private async buildPromptContentBlocks(
    text: string,
    attachments?: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const blocks: Array<Record<string, unknown>> = [];
    const fallbackPaths: string[] = [];

    if (attachments && attachments.length > 0) {
      for (const filePath of attachments) {
        if (this.supportsImagePrompt) {
          const img = await readInlineImageAsync(filePath, MAX_INLINE_IMAGE_BYTES);
          if (img) {
            blocks.push({ type: 'image', mimeType: img.mediaType, data: img.data });
            continue;
          }
        }
        fallbackPaths.push(filePath);
      }
    }

    let body = text;
    if (fallbackPaths.length > 0) {
      const refs = fallbackPaths.map((p) => `[Attached file: ${p}]`).join('\n');
      body = body ? `${body}\n\n${refs}` : refs;
    }

    if (this.systemPromptPending && this.effectiveSystemPrompt) {
      this.systemPromptPending = false;
      body = `${this.effectiveSystemPrompt}\n\n${body}`;
    }

    blocks.unshift({ type: 'text', text: body });
    return blocks;
  }

  private handleSessionUpdate(params: unknown): void {
    if (this.disposed) return;
    const parsed = parseSessionUpdateParams(params);
    if (!parsed.update) return;
    if (parsed.sessionId && this.engineSessionId && parsed.sessionId !== this.engineSessionId) return;

    const update = parsed.update;
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined;
    const isMetaUpdate =
      kind === 'available_commands_update' ||
      kind === 'current_mode_update' ||
      kind === 'config_option_update' ||
      kind === 'session_info_update';

    const toolCallId =
      (kind === 'tool_call' || kind === 'tool_call_update') && typeof update.toolCallId === 'string'
        ? update.toolCallId
        : undefined;
    const existingToolUpdate = Boolean(toolCallId && this.core.toolCards.get(toolCallId));

    const suppressed = this.suppression.shouldSuppressUpdate({
      turnActive: this.turnDriver.turnActive,
      backgroundPending: false,
      idleUpdatesSuppressed: this.suppression.idleSuppressed,
      isMetaUpdate,
      existingToolUpdate,
    });
    if (suppressed) {
      this.suppression.noteSuppressedFrame(this.turnDriver.turnId, suppressed.reason, kind);
      return;
    }

    if (this.turnDriver.turnActive) {
      this.turnWatchdog.feed();
    }

    const decoded = decodeCustomAcpSessionUpdate(update, {
      turnId: this.turnDriver.turnId,
      census: this.dialectCensus,
      mergeToolArgs: (id, rawInput) => this.core.mergeToolArgs(id, rawInput),
      hasExistingTool: (id) => Boolean(this.core.toolCards.get(id)),
      existingToolKind: (id) => this.core.toolCards.get(id)?.toolKind,
    });

    for (const intent of decoded.intents) {
      if (intent.kind === 'tool.upsert') {
        if (intent.status === 'in_progress' || intent.status === 'pending') {
          this.turnWatchdog.holdTool(intent.toolCallId);
        } else if (intent.status === 'completed' || intent.status === 'failed' || intent.status === 'canceled') {
          this.turnWatchdog.releaseTool(intent.toolCallId);
          this.core.toolArgs.delete(intent.toolCallId);
        }
      }
    }

    this.pipeline.applyDecodeResult(decoded);
  }

  private async handlePermissionRequest(
    params: unknown,
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    if (this.disposed || this.readOnly) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const parsed = parseCustomAcpPermissionParams(params);
    if (!parsed) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const requestId = parsed.toolCallId ? `${parsed.toolCallId}:${randomUUID().slice(0, 8)}` : `acp-perm-${randomUUID()}`;
    const decision = planAcpPermission({
      requestId,
      options: parsed.options,
      title: parsed.title,
      ...(parsed.body ? { body: this.redact(parsed.body) } : {}),
      ...(parsed.toolCallId ? { toolCallId: parsed.toolCallId } : {}),
      turnActive: this.turnDriver.turnActive,
      autoApprove: this.unattended || this.permissionMode === 'yolo',
      // 诚实两档核心条款：仅当原始 wire kind === 'allow_once' 时才自动放行。
      strictAllowOnceOnly: true,
    });

    if (decision.action === 'cancel') {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.action === 'auto') {
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    }

    return new Promise((resolve) => {
      this.core.pendingPermissions.set(decision.requestId, { resolve });
      this.emitFrames([
        {
          kind: 'permission.request',
          turnId: this.turnDriver.turnId,
          requestId: decision.requestId,
          isQuestion: false,
          title: decision.title,
          ...(decision.body ? { body: decision.body } : {}),
          ...(decision.toolCallId ? { toolCallId: decision.toolCallId } : {}),
          options: decision.options,
        },
      ]);
    });
  }

  private cancelPendingPermissions(): void {
    this.core.cancelPermissions((requestId, entry) => {
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      this.emitFrames([{ kind: 'permission.resolved', requestId }]);
    });
  }

  private handleProcessExit(info: AcpProcessExitInfo): void {
    const errMsg = info.error?.message ?? `Custom ACP process exited (code=${String(info.code)}, signal=${String(info.signal)})`;
    this.channel?.notifyProcessExit(new Error(this.redact(errMsg)));
  }

  private handleChannelClosed(reason: Error): void {
    if (this.disposed) return;
    this.clearCancelGraceTimer();
    this.suppression.cancelReplaySettlements();
    this.cancelPendingPermissions();
    if (this.turnDriver.turnActive) {
      if (this.cancelRequestedForTurn === this.turnDriver.turnId) {
        this.turnDriver.finishTurn('cancelled', { emitIdle: false });
      } else {
        this.turnError = { message: this.redact(reason.message) };
        this.turnDriver.finishTurn('error', { emitIdle: false });
      }
    }
    this.pipeline.setStatus('closed', this.redact(reason.message));
  }

  private clearCancelGraceTimer(): void {
    if (this.cancelGraceTimer) {
      clearTimeout(this.cancelGraceTimer);
      this.cancelGraceTimer = undefined;
    }
  }
}
