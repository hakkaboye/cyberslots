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
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import type { CustomAcpConfigFingerprint } from '@shared/customAcp';
import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import { isPlainRecord } from '@shared/jsonNarrow';
import type { PermissionMode } from '@shared/types';

import { customAcpProfileStore, type CustomAcpProfileStore } from '../../config/customAcpProfileStore';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { ACP_METHOD } from '../acp/acpChannel';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { planAcpPermission } from '../acp/acpPermission';
import { spawnAcpProcess, type AcpProcess, type AcpProcessExitInfo } from '../acp/acpProcess';
import { AcpSessionCore } from '../acp/acpSessionCore';
import { AcpTurnDriver } from '../acp/acpTurnDriver';
import { AcpTurnSuppression, type AcpSuppressionTiming } from '../acp/acpTurnSuppression';
import { acpCumulativeBreakdown } from '../acp/acpWire';
import { isTextLikePath, readInlineImageAsync } from '../attachments';
import type { UsageBreakdown } from '../turnUsage';
import type {
  DialectCensusAware,
  EffortSyncResult,
  EffortSyncable,
  EngineAdapter,
  Forkable,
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
  coerceElicitationFieldAnswer,
  parseCustomAcpElicitationParams,
  type CustomAcpElicitationField,
} from './dialect/elicitation';
import {
  classifyCustomAcpError,
  deriveCustomAcpModelAndEffort,
  findCustomAcpModeConfigOption,
  findCustomAcpModelConfigOption,
  findCustomAcpThoughtConfigOption,
  parseCustomAcpConfigOptions,
  parseCustomAcpInitialize,
  parseCustomAcpModels,
  parseCustomAcpModes,
  parseCustomAcpPermissionParams,
  parseCustomAcpPromptResult,
  parseCustomAcpSessionOpen,
  parseSessionUpdateParams,
  type ParsedCustomAcpConfigOption,
  type ParsedCustomAcpModelsState,
  type ParsedCustomAcpModesState,
} from './dialect/jsonRpc';
import { NdjsonAcpChannel } from './ndjsonAcpChannel';

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_EMBEDDED_TEXT_BYTES = 256 * 1024;
const INIT_TIMEOUT_MS = 30_000;
const SESSION_OPEN_TIMEOUT_MS = 30_000;
const SESSION_CLOSE_TIMEOUT_MS = 800;
const SESSION_FORK_TIMEOUT_MS = 30_000;
const FORK_CLOSE_TIMEOUT_MS = 1_000;
const CONTROL_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 5_000;
const PROMPT_CANCELLED = Symbol('prompt-cancelled');

const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

type ElicitationResponse =
  | { action: 'accept'; content: Record<string, string | string[] | boolean | number> }
  | { action: 'decline' }
  | { action: 'cancel' };

type PendingPermission =
  | {
      readonly kind: 'permission';
      readonly resolve: (response: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }) => void;
    }
  | {
      readonly kind: 'elicitation';
      readonly field: CustomAcpElicitationField;
      readonly resolveAnswer: (value: { cancelled: true } | { cancelled: false; value: string | string[] | boolean | number | undefined }) => void;
    };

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
  readonly initialModel?: string;
  readonly initialEffort?: string;
  readonly initialPromptUsageBaseline?: UsageBreakdown;
  readonly initialPlanMode?: boolean;
  readonly controlTimeoutMs?: number;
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

export class CustomAcpAdapter implements EngineAdapter, DialectCensusAware, ReadOnlyAttestable, EffortSyncable, Forkable {
  readonly dialectCensus = new DialectCensusTracker('acp');

  private readonly store: CustomAcpProfileStore;
  private readonly readOnly: boolean;
  private readonly unattended: boolean;
  private readonly cancelGraceMs: number;
  private readonly controlTimeoutMs: number;
  private readonly pipeline: EngineSessionPipeline;
  private readonly core: AcpSessionCore<PendingPermission, ParsedCustomAcpConfigOption>;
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
  private supportsForkSession = false;
  private supportsCloseSession = false;
  private supportsImagePrompt = false;
  private supportsEmbeddedContextPrompt = false;
  private supportsAudioPrompt = false;
  private planActive = false;
  private desiredPlanMode: boolean | undefined;
  private prePlanModeId: string | undefined;
  private effectiveSystemPrompt: string | undefined;
  private systemPromptPending = false;

  private modelsState: ParsedCustomAcpModelsState | undefined;
  private modesState: ParsedCustomAcpModesState | undefined;
  private currentModel = '';
  private currentEffort: string | undefined;
  private desiredInitialModel: string | undefined;
  private desiredInitialEffort: string | undefined;
  private modelControlUnsupported = false;
  private effortControlUnsupported = false;
  private nextTurnModelRequired = false;
  private nextTurnEffortRequired = false;
  private promptInFlight = false;
  private unsettledPromptRpcs = 0;
  private readonly promptCancelWaiters = new Map<number, () => void>();
  private promptUsageBaselineSeeded = false;
  private resumedNativeSession = false;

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
    this.controlTimeoutMs = opts.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    this.permissionMode = this.readOnly ? 'default' : (opts.permissionMode === 'yolo' ? 'yolo' : 'default');
    this.effectiveSystemPrompt = opts.systemPrompt?.trim() || undefined;
    this.desiredInitialModel = opts.initialModel?.trim() || undefined;
    this.desiredInitialEffort = opts.initialEffort?.trim() || undefined;
    this.desiredPlanMode = opts.initialPlanMode;
    this.lastPromptUsage = opts.initialPromptUsageBaseline;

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

    this.core = new AcpSessionCore<PendingPermission, ParsedCustomAcpConfigOption>({
      toolCards: this.pipeline.turnKernel.toolCards,
      getCwd: () => this.opts.cwd,
      usageProfile: this.pipeline.profile.usage,
    });

    const timeoutMin = Math.max(0, opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN);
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
    channel.onRequest(ACP_METHOD.elicitationCreate, (params) => {
      return this.handleElicitationRequest(params);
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
          elicitation: true,
        },
        onProtocolMismatch: (actual) =>
          new Error(`Unsupported ACP protocol version: ${String(actual)} (expected 1)`),
      });
      const parsedInit = parseCustomAcpInitialize(initRes.raw);
      this.supportsLoadSession = parsedInit.supportsLoadSession;
      this.supportsResumeSession = parsedInit.supportsResumeSession;
      this.supportsForkSession = parsedInit.supportsForkSession;
      this.supportsCloseSession = parsedInit.supportsCloseSession;
      this.supportsImagePrompt = parsedInit.supportsImagePrompt;
      this.supportsEmbeddedContextPrompt = parsedInit.supportsEmbeddedContextPrompt;
      this.supportsAudioPrompt = parsedInit.supportsAudioPrompt;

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
        shouldFallbackResumeToLoad: (err) => {
          const classified = classifyCustomAcpError(err);
          if (classified.isAuthRequired) return false;
          if (classified.isMethodNotFound || classified.code === -32002 || classified.code === -32004) return true;
          return /\b(?:session\s+not\s+found|session\s+does\s+not\s+exist|resource\s+unavailable)\b/i.test(classified.message);
        },
        shouldFallbackLoadToNew: (err) => {
          const classified = classifyCustomAcpError(err);
          if (classified.isAuthRequired) return false;
          if (classified.isMethodNotFound || classified.code === -32002 || classified.code === -32004) return true;
          return /\b(?:session\s+not\s+found|session\s+does\s+not\s+exist|resource\s+unavailable)\b/i.test(classified.message);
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
      if (canAttemptResume && !contextLostReason && opened.sessionId && opened.sessionId !== this.opts.resumeSessionId) {
        throw new Error(`ACP resume identity mismatch: expected ${this.opts.resumeSessionId}, received ${opened.sessionId}`);
      }
      const nextSessionId = opened.sessionId ?? (canAttemptResume && !contextLostReason ? this.opts.resumeSessionId : undefined);
      if (!nextSessionId) {
        throw new Error('ACP session open response did not include sessionId');
      }
      this.engineSessionId = nextSessionId;
      resumedSuccessfully = Boolean(canAttemptResume && !contextLostReason);
      this.resumedNativeSession = resumedSuccessfully;
      if (!resumedSuccessfully) this.lastPromptUsage = undefined;
      this.systemPromptPending = Boolean(this.effectiveSystemPrompt && !resumedSuccessfully);
      this.modelsState = opened.models;
      this.modesState = opened.modes;
      this.planActive = !this.readOnly && opened.modes?.currentModeId?.toLowerCase() === 'plan';
      this.core.setConfigOptions(opened.configOptions ?? []);
      this.started = true;

      const noticeFrames = await this.applyInitialSessionSelections(resumedSuccessfully);
      await this.syncExactAgentMode(this.permissionMode);
      if (this.desiredPlanMode !== undefined) {
        await this.setPlanMode(this.desiredPlanMode);
      }

      const controlFrames = this.buildModelAndEffortFrames();
      const metaFrames: CanonicalFrame[] = [
        {
          kind: 'session.meta',
          patch: {
            customAcpConfigFingerprint: resolved.configFingerprint,
            acpResumable,
            ...(contextLostReason ? { resumeDowngraded: true } : {}),
          },
        },
        this.buildModesFrame(),
        ...controlFrames,
        ...noticeFrames,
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
    if (this.promptInFlight || this.unsettledPromptRpcs > 0) {
      throw new Error('Previous ACP prompt is still settling; wait for it or dispose the adapter before starting another turn');
    }
    const systemPromptBefore = this.systemPromptPending;
    this.promptInFlight = true;
    try {
      await this.runPrompt(text, attachments);
    } catch (err) {
      this.systemPromptPending ||= systemPromptBefore;
      throw err;
    } finally {
      this.promptInFlight = false;
    }
  }

  private async runPrompt(text: string, attachments?: string[]): Promise<void> {
    if (this.disposed || !this.channel || !this.engineSessionId) {
      throw new Error('CustomAcpAdapter is not started');
    }

    await this.suppression.waitForReplaySettled();
    if (this.disposed) return;

    this.suppression.clearPostCancel();
    this.suppression.setIdleSuppressed(false);
    this.clearCancelGraceTimer();
    this.turnError = undefined;
    await this.applyNextTurnSelections();

    const systemPromptBefore = this.systemPromptPending;
    const blocks = await this.buildPromptContentBlocks(text, attachments);
    const turnId = this.turnDriver.startTurn();
    this.cancelRequestedForTurn = 0;

    try {
      const request = this.channel.request(ACP_METHOD.sessionPrompt, {
        sessionId: this.engineSessionId,
        prompt: blocks,
      });
      this.unsettledPromptRpcs += 1;
      void request.then(
        () => { this.unsettledPromptRpcs = Math.max(0, this.unsettledPromptRpcs - 1); },
        () => { this.unsettledPromptRpcs = Math.max(0, this.unsettledPromptRpcs - 1); },
      );
      const cancelPromise = new Promise<typeof PROMPT_CANCELLED>((resolve) => {
        this.promptCancelWaiters.set(turnId, () => resolve(PROMPT_CANCELLED));
      });
      let rawRes: unknown;
      try {
        rawRes = await Promise.race([request, cancelPromise]);
      } finally {
        this.promptCancelWaiters.delete(turnId);
      }
      this.clearCancelGraceTimer();
      if (rawRes === PROMPT_CANCELLED || this.turnDriver.turnId !== turnId) return;

      const parsed = parseCustomAcpPromptResult(rawRes);
      this.recordPromptUsage(acpCumulativeBreakdown(parsed.raw));
      const stopReason = this.cancelRequestedForTurn === turnId ? 'cancelled' : parsed.stopReason;
      this.turnDriver.finishTurn(stopReason, { emitIdle: !this.disposed });
    } catch (err) {
      this.clearCancelGraceTimer();
      this.systemPromptPending ||= systemPromptBefore;
      if (this.turnDriver.turnId !== turnId) return;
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
      this.promptCancelWaiters.get(turnId)?.();
    }, this.cancelGraceMs);
    timer.unref?.();
    this.cancelGraceTimer = timer;
  }

  async setModel(modelId: string): Promise<ModelSwitchEffect> {
    const target = modelId.trim();
    this.desiredInitialModel = target || undefined;
    this.nextTurnModelRequired = false;
    const defer = (): ModelSwitchEffect => {
      this.nextTurnModelRequired = true;
      return 'next-turn';
    };
    if (!target || this.disposed || !this.channel || !this.engineSessionId || this.modelControlUnsupported) {
      return defer();
    }
    const modelOption = findCustomAcpModelConfigOption(this.core.configOptions);
    if (modelOption) {
      try {
        const res = await this.channel.request(ACP_METHOD.sessionSetConfigOption, {
          sessionId: this.engineSessionId,
          configId: modelOption.id,
          value: target,
        }, this.controlTimeoutMs);
        this.applyControlResponse(res, { modelOptionId: modelOption.id, modelValue: target });
        this.emitFrames(this.buildModelAndEffortFrames());
        return this.currentModel === target ? 'hot' : defer();
      } catch (err) {
        if (classifyCustomAcpError(err).isMethodNotFound) {
          this.modelControlUnsupported = true;
          log.warn('engine.acp-custom', 'Agent does not support session/set_config_option for model', {
            profileId: this.opts.profileId,
          });
          return defer();
        }
        throw err;
      }
    }
    if (this.modelsState) {
      try {
        const res = await this.channel.request(ACP_METHOD.sessionSetModel, {
          sessionId: this.engineSessionId,
          modelId: target,
        }, this.controlTimeoutMs);
        this.applyControlResponse(res, { modelValue: target });
        this.emitFrames(this.buildModelAndEffortFrames());
        return this.currentModel === target ? 'hot' : defer();
      } catch (err) {
        if (classifyCustomAcpError(err).isMethodNotFound) {
          this.modelControlUnsupported = true;
          log.warn('engine.acp-custom', 'Agent does not support session/set_model', {
            profileId: this.opts.profileId,
          });
          return defer();
        }
        throw err;
      }
    }
    return defer();
  }

  async setEffort(effort: string | undefined): Promise<EffortSyncResult> {
    const target = effort?.trim() || undefined;
    this.desiredInitialEffort = target;
    this.nextTurnEffortRequired = false;
    const defer = (effective: string | undefined): EffortSyncResult => {
      this.nextTurnEffortRequired = true;
      return { effect: 'next-turn', effective };
    };
    if (this.disposed || !this.channel || !this.engineSessionId || this.effortControlUnsupported) {
      return defer(target);
    }
    const thoughtOption = findCustomAcpThoughtConfigOption(this.core.configOptions);
    if (!thoughtOption || (!target && thoughtOption.options.length === 0)) {
      return defer(target);
    }
    if (target && thoughtOption.options.length > 0 && !thoughtOption.options.some((opt) => opt.value === target)) {
      log.debug('engine.acp-custom', 'Requested effort is not offered by current ACP model', {
        profileId: this.opts.profileId,
        requested: target,
        model: this.currentModel || undefined,
      });
      return defer(this.currentEffort);
    }
    try {
      const res = await this.channel.request(ACP_METHOD.sessionSetConfigOption, {
        sessionId: this.engineSessionId,
        configId: thoughtOption.id,
        value: target ?? '',
      }, this.controlTimeoutMs);
      this.applyControlResponse(res, { thoughtOptionId: thoughtOption.id, thoughtValue: target ?? '' });
      this.emitFrames(this.buildModelAndEffortFrames());
      const effective = this.currentEffort || undefined;
      if (!target) return { effect: 'hot', effective };
      return effective === target ? { effect: 'hot', effective } : defer(effective);
    } catch (err) {
      if (classifyCustomAcpError(err).isMethodNotFound) {
        this.effortControlUnsupported = true;
        log.warn('engine.acp-custom', 'Agent does not support session/set_config_option for thought_level', {
          profileId: this.opts.profileId,
        });
        return defer(target);
      }
      throw err;
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) {
      this.permissionMode = 'default';
      return;
    }
    const nextMode: PermissionMode = mode === 'yolo' ? 'yolo' : 'default';
    await this.syncExactAgentMode(nextMode);
    this.permissionMode = nextMode;
    this.emitFrames([this.buildModesFrame()]);
  }

  async setPlanMode(active: boolean): Promise<void> {
    if (this.readOnly) {
      this.planActive = false;
      return;
    }
    const targetPlan = Boolean(active);
    this.desiredPlanMode = targetPlan;
    if (this.disposed || !this.channel || !this.engineSessionId) {
      this.planActive = targetPlan;
      return;
    }
    const exactPlan = this.findExactModeTarget('plan');
    if (!exactPlan) {
      // 未暴露原生 plan 模式的 CLI 诚实保持 no-op，避免伪造状态。
      this.planActive = false;
      this.emitFrames([this.buildModesFrame()]);
      return;
    }
    if (targetPlan) {
      if (!this.planActive) {
        this.prePlanModeId = exactPlan.current ?? this.permissionMode;
      }
      const ok = await this.sendExactModeTarget(exactPlan, exactPlan.value);
      this.planActive = ok;
    } else {
      const restoreId = this.prePlanModeId ?? this.permissionMode;
      this.prePlanModeId = undefined;
      const restoreTarget = this.findExactModeTarget(restoreId);
      if (restoreTarget) {
        await this.sendExactModeTarget(restoreTarget, restoreTarget.value);
      }
      this.planActive = false;
    }
    this.emitFrames([this.buildModesFrame()]);
  }

  async fork(): Promise<{ engineSessionId: string } | null> {
    if (!this.supportsForkSession || !this.started || this.disposed || !this.channel || !this.engineSessionId) {
      return null;
    }
    const channel = this.channel;
    const forkRequest = channel.request(ACP_METHOD.sessionFork, {
      cwd: this.opts.cwd,
      mcpServers: [],
      sessionId: this.engineSessionId,
    });
    let forkSettled = false;
    const closeLateFork = async (raw: unknown): Promise<void> => {
      if (forkSettled) return;
      const obj = isPlainRecord(raw) ? raw : undefined;
      const id = typeof obj?.sessionId === 'string' ? obj.sessionId.trim() : '';
      if (id && id !== this.engineSessionId) await this.closeForkedHandle(id);
    };
    try {
      const forkedRaw = await withDeadline(
        forkRequest,
        SESSION_FORK_TIMEOUT_MS,
        () => new Error('Custom ACP session/fork timed out'),
      );
      forkSettled = true;
      const forkedObj = isPlainRecord(forkedRaw) ? forkedRaw : undefined;
      const forkedId = typeof forkedObj?.sessionId === 'string' ? forkedObj.sessionId.trim() : '';
      if (!forkedId || forkedId === this.engineSessionId || !this.supportsCloseSession) return null;
      // 契约 763：只有父侧分支句柄确实关闭，才能把原生 fork 视为成功。
      if (!(await this.closeForkedHandle(forkedId))) return null;
      return { engineSessionId: forkedId };
    } catch (err) {
      if (!forkSettled) void forkRequest.then(closeLateFork, () => undefined).catch(() => undefined);
      log.warn('engine.acp-custom', 'ACP session/fork rejected; falling back to history seed', {
        profileId: this.opts.profileId,
        error: this.redact(err instanceof Error ? err.message : String(err)),
      });
      return null;
    }
  }

  private async closeForkedHandle(sessionId: string): Promise<boolean> {
    if (!this.channel || !this.supportsCloseSession) return false;
    try {
      await withDeadline(
        this.channel.request(ACP_METHOD.sessionClose, { sessionId }),
        FORK_CLOSE_TIMEOUT_MS,
        () => new Error('Custom ACP forked session/close timed out'),
      );
      return true;
    } catch (err) {
      log.warn('engine.acp-custom', 'Failed to close forked ACP session handle', {
        profileId: this.opts.profileId,
        error: this.redact(err instanceof Error ? err.message : String(err)),
      });
      return false;
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): boolean {
    const entry = this.core.pendingPermissions.get(requestId);
    if (!entry) return false;

    if (entry.kind === 'elicitation') {
      const trimmedNote = note?.trim() ?? '';
      const first = Array.isArray(optionId) ? optionId[0] : optionId;
      const cancelled =
        !trimmedNote && (!optionId || (Array.isArray(optionId) ? optionId.length === 0 : first === CANCELLED_INTERACTION_OPTION_ID));
      let answer: { cancelled: true } | { cancelled: false; value: string | string[] | boolean | number | undefined };
      if (cancelled) {
        answer = { cancelled: true };
      } else {
        const rawAnswer = trimmedNote && entry.field.options.length === 0
          ? note ?? ''
          : trimmedNote && first === '__custom__'
            ? note ?? ''
            : (Array.isArray(optionId) ? optionId : (first ?? note ?? ''));
        const value = coerceElicitationFieldAnswer(entry.field, rawAnswer);
        if (entry.field.kind === 'number' && value === undefined) return false;
        answer = { cancelled: false, value };
      }
      this.core.pendingPermissions.delete(requestId);
      entry.resolveAnswer(answer);
      if (this.core.pendingPermissions.size === 0) this.turnWatchdog.resume();
      this.emitFrames([
        {
          kind: 'permission.resolved',
          requestId,
          ...(optionId ? { optionId } : {}),
          ...(trimmedNote ? { note: note ?? '' } : {}),
        },
      ]);
      return true;
    }

    const chosen = Array.isArray(optionId) ? optionId[0] : optionId;
    const cancelled = !chosen || chosen === CANCELLED_INTERACTION_OPTION_ID;
    this.core.pendingPermissions.delete(requestId);
    entry.resolve(
      cancelled
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: chosen } },
    );
    if (this.core.pendingPermissions.size === 0) this.turnWatchdog.resume();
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

    const channel = this.channel;
    const closeSessionId = this.supportsCloseSession && this.started ? this.engineSessionId : '';
    this.channel = undefined;

    if (channel && closeSessionId) {
      try {
        await withDeadline(
          channel.request(ACP_METHOD.sessionClose, { sessionId: closeSessionId }),
          SESSION_CLOSE_TIMEOUT_MS,
          () => new Error('Custom ACP session/close timed out'),
        );
      } catch (err) {
        log.debug('engine.acp-custom', 'graceful session/close skipped', {
          profileId: this.opts.profileId,
          error: this.redact(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    this.turnDriver.dispose({ cancelActiveTurn: true, emitIdle: false });
    this.pipeline.setStatus('closed');
    this.pipeline.dispose({ settleOpenTurn: false });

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

  private recordPromptUsage(breakdown: UsageBreakdown | undefined): void {
    if (!breakdown || (breakdown.inputTokens === 0 && breakdown.cachedInputTokens === 0 && breakdown.outputTokens === 0)) return;
    const previous = this.lastPromptUsage;
    if (this.resumedNativeSession && !this.promptUsageBaselineSeeded) {
      this.promptUsageBaselineSeeded = true;
      if (!previous) {
        this.core.turnUsage.addCumulative(breakdown, { timing: { untimed: 'n/a' }, origin: 'resume-seed' });
        this.lastPromptUsage = breakdown;
        this.emitPromptUsageBaseline(breakdown);
        return;
      }
      this.core.turnUsage.addCumulative(previous, { timing: { untimed: 'n/a' }, origin: 'resume-seed' });
    }
    if (previous && (
      breakdown.inputTokens < previous.inputTokens ||
      breakdown.cachedInputTokens < previous.cachedInputTokens ||
      breakdown.outputTokens < previous.outputTokens
    )) {
      this.core.turnUsage.addCumulative(breakdown, { timing: { untimed: 'n/a' }, origin: 'resume-seed' });
      this.core.turnUsage.add(breakdown, { timing: { untimed: 'n/a' }, calls: 1 });
      this.lastPromptUsage = breakdown;
      this.emitPromptUsageBaseline(breakdown);
      return;
    }
    this.core.turnUsage.addCumulative(breakdown, { timing: { untimed: 'n/a' }, calls: 1 });
    this.lastPromptUsage = breakdown;
    this.emitPromptUsageBaseline(breakdown);
  }

  private lastPromptUsage: UsageBreakdown | undefined;

  private emitPromptUsageBaseline(breakdown: UsageBreakdown): void {
    this.emitFrames([{
      kind: 'session.meta',
      patch: { customAcpPromptUsageBaseline: { ...breakdown } },
    }]);
  }

  private async applyNextTurnSelections(): Promise<void> {
    if (this.nextTurnModelRequired) {
      const target = this.desiredInitialModel;
      let applied = false;
      try {
        applied = !target || (await this.setModel(target)) === 'hot';
      } catch {
        applied = false;
      } finally {
        this.nextTurnModelRequired = false;
      }
      if (!applied) {
        const derived = deriveCustomAcpModelAndEffort({ models: this.modelsState, configOptions: this.core.configOptions });
        this.emitFrames([
          ...(derived.model ? this.buildModelAndEffortFrames() : [{ kind: 'models.update', current: '', available: [] } as CanonicalFrame]),
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `模型「${target ?? ''}」未能即时应用，已回退到 CLI 当前值「${derived.model?.current ?? 'CLI default'}」。`,
              `Model "${target ?? ''}" could not be applied; fell back to CLI current value "${derived.model?.current ?? 'CLI default'}".`,
            ),
          },
        ]);
      }
    }
    if (this.nextTurnEffortRequired) {
      const target = this.desiredInitialEffort;
      let applied = false;
      try {
        applied = (await this.setEffort(target)).effect === 'hot';
      } catch {
        applied = false;
      } finally {
        this.nextTurnEffortRequired = false;
      }
      if (!applied) {
        const derived = deriveCustomAcpModelAndEffort({ models: this.modelsState, configOptions: this.core.configOptions });
        this.emitFrames([
          ...(derived.effort ? this.buildModelAndEffortFrames() : [{ kind: 'thinking.update', current: '', available: [], model: this.currentModel } as CanonicalFrame]),
          { kind: 'session.meta', patch: { effort: derived.effort?.current } },
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `思考深度「${target ?? ''}」未能即时应用，已回退到 CLI 当前值「${derived.effort?.current ?? 'CLI default'}」。`,
              `Effort level "${target ?? ''}" could not be applied; fell back to CLI current value "${derived.effort?.current ?? 'CLI default'}".`,
            ),
          },
        ]);
      }
    }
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
        if (this.supportsAudioPrompt) {
          const audio = await this.readInlineAudio(filePath);
          if (audio) {
            blocks.push({ type: 'audio', mimeType: audio.mimeType, data: audio.data });
            continue;
          }
        }
        if (this.supportsEmbeddedContextPrompt && isTextLikePath(filePath)) {
          const res = await this.readEmbeddedTextResource(filePath);
          if (res) {
            blocks.push({ type: 'resource', resource: res });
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
      onConfigOptions: (rawOptions) => this.handleConfigOptionsUpdate(rawOptions),
      onCurrentMode: (modeId) => this.handleCurrentModeUpdate(modeId),
      onUsage: (usage) => {
        this.core.applyUsageUpdate(usage);
        this.emitFrames([
          {
            kind: 'usage.update',
            used: usage.used,
            size: usage.size,
            ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
          },
        ]);
      },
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
    if (!parsed || (parsed.sessionId && this.engineSessionId && parsed.sessionId !== this.engineSessionId)) {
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
      this.core.pendingPermissions.set(decision.requestId, { kind: 'permission', resolve });
      this.turnWatchdog.pause();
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

  private async handleElicitationRequest(params: unknown): Promise<ElicitationResponse> {
    if (this.disposed || this.readOnly || this.unattended) {
      return { action: 'decline' };
    }
    const form = parseCustomAcpElicitationParams(params);
    if (!form) {
      return { action: 'decline' };
    }
    const content: Record<string, string | string[] | boolean | number> = {};
    for (const field of form.fields) {
      if (this.disposed) return { action: 'cancel' };
      const requestId = `acp-elicit-${randomUUID()}`;
      const answer = await new Promise<{ cancelled: true } | { cancelled: false; value: string | string[] | boolean | number | undefined }>((resolveAnswer) => {
        this.core.pendingPermissions.set(requestId, {
          kind: 'elicitation',
          field,
          resolveAnswer,
        });
        this.turnWatchdog.pause();
        this.emitFrames([
          {
            kind: 'permission.request',
            turnId: this.turnDriver.turnId,
            requestId,
            isQuestion: true,
            ...(field.kind === 'multi' ? { multiSelect: true } : {}),
            allowFreeText: field.options.length === 0,
            title: field.title,
            ...(field.description || form.message ? { body: field.description ?? form.message } : {}),
            options: field.options,
          },
        ]);
      });
      if (answer.cancelled) {
        return { action: 'decline' };
      }
      if (answer.value !== undefined) {
        content[field.key] = answer.value;
      }
    }
    return { action: 'accept', content };
  }

  private async readInlineAudio(filePath: string): Promise<{ mimeType: string; data: string } | undefined> {
    const mimeType = AUDIO_MIME_BY_EXT[extname(filePath).toLowerCase()];
    if (!mimeType) return undefined;
    try {
      const st = await stat(filePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_INLINE_AUDIO_BYTES) return undefined;
      const buf = await readFile(filePath);
      return { mimeType, data: buf.toString('base64') };
    } catch {
      return undefined;
    }
  }

  private async readEmbeddedTextResource(
    filePath: string,
  ): Promise<{ uri: string; mimeType: string; text: string } | undefined> {
    try {
      const st = await stat(filePath);
      if (!st.isFile() || st.size === 0 || st.size > MAX_EMBEDDED_TEXT_BYTES) return undefined;
      const buf = await readFile(filePath);
      if (buf.includes(0)) return undefined;
      const ext = extname(filePath).toLowerCase();
      const mimeType = ext === '.json' ? 'application/json' : ext === '.md' ? 'text/markdown' : 'text/plain';
      return { uri: pathToFileURL(filePath).href, mimeType, text: buf.toString('utf8') };
    } catch {
      return undefined;
    }
  }

  private findExactModeTarget(
    targetMode: string,
  ): { kind: 'config-option'; configId: string; value: string; current?: string } | { kind: 'modes'; value: string; current?: string } | undefined {
    const want = targetMode.toLowerCase();
    const modeOption = findCustomAcpModeConfigOption(this.core.configOptions);
    if (modeOption) {
      const exactOpt = modeOption.options.find((o) => o.value.toLowerCase() === want);
      if (exactOpt) {
        return { kind: 'config-option', configId: modeOption.id, value: exactOpt.value, current: modeOption.currentValue };
      }
      return undefined;
    }
    const exactMode = this.modesState?.availableModes.find((m) => m.id.toLowerCase() === want);
    if (exactMode) {
      return { kind: 'modes', value: exactMode.id, current: this.modesState?.currentModeId };
    }
    return undefined;
  }

  private async sendExactModeTarget(
    target: { kind: 'config-option'; configId: string } | { kind: 'modes' },
    value: string,
  ): Promise<boolean> {
    if (!this.channel || !this.engineSessionId) return false;
    if (target.kind === 'config-option') {
      const res = await this.channel.request(ACP_METHOD.sessionSetConfigOption, {
        sessionId: this.engineSessionId,
        configId: target.configId,
        value,
      }, this.controlTimeoutMs);
      this.applyControlResponse(res, {});
    } else {
      await this.channel.request(ACP_METHOD.sessionSetMode, {
        sessionId: this.engineSessionId,
        modeId: value,
      }, this.controlTimeoutMs);
      this.modesState = {
        currentModeId: value,
        availableModes: this.modesState?.availableModes ?? [],
      };
    }
    return true;
  }

  private cancelPendingPermissions(): void {
    this.core.cancelPermissions((requestId, entry) => {
      if (entry.kind === 'elicitation') {
        entry.resolveAnswer({ cancelled: true });
      } else {
        entry.resolve({ outcome: { outcome: 'cancelled' } });
      }
      this.emitFrames([{ kind: 'permission.resolved', requestId }]);
    });
    if (this.core.pendingPermissions.size === 0) this.turnWatchdog.resume();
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

  private buildModelAndEffortFrames(): CanonicalFrame[] {
    const derived = deriveCustomAcpModelAndEffort({
      models: this.modelsState,
      configOptions: this.core.configOptions,
    });
    const frames: CanonicalFrame[] = [];
    if (derived.model) {
      this.currentModel = derived.model.current;
      frames.push({
        kind: 'models.update',
        current: derived.model.current,
        available: derived.model.available,
        ...(derived.model.labels ? { labels: derived.model.labels } : {}),
      });
    }
    if (derived.effort) {
      this.currentEffort = derived.effort.current;
      frames.push({
        kind: 'thinking.update',
        current: derived.effort.current,
        available: derived.effort.available,
        model: this.currentModel,
      });
    }
    return frames;
  }

  private applyControlResponse(
    raw: unknown,
    fallback: {
      modelOptionId?: string;
      modelValue?: string;
      thoughtOptionId?: string;
      thoughtValue?: string;
    },
  ): void {
    const obj = isPlainRecord(raw) ? raw : undefined;
    if (obj && Array.isArray(obj.configOptions)) {
      this.core.setConfigOptions(parseCustomAcpConfigOptions(obj.configOptions));
    } else if (fallback.modelOptionId && fallback.modelValue !== undefined) {
      this.core.setConfigOptions(
        this.core.configOptions.map((opt) =>
          opt.id === fallback.modelOptionId ? { ...opt, currentValue: fallback.modelValue } : opt,
        ),
      );
    } else if (fallback.thoughtOptionId && fallback.thoughtValue !== undefined) {
      this.core.setConfigOptions(
        this.core.configOptions.map((opt) =>
          opt.id === fallback.thoughtOptionId ? { ...opt, currentValue: fallback.thoughtValue } : opt,
        ),
      );
    }

    const parsedModels = obj ? parseCustomAcpModels(obj.models) : undefined;
    if (parsedModels) {
      this.modelsState = parsedModels;
    } else if (fallback.modelValue !== undefined && this.modelsState && !fallback.modelOptionId) {
      this.modelsState = {
        ...this.modelsState,
        currentModelId: fallback.modelValue,
      };
    }

    const parsedModes = obj ? parseCustomAcpModes(obj.modes) : undefined;
    if (parsedModes) {
      this.modesState = parsedModes;
    }
  }

  private buildModesFrame(): CanonicalFrame {
    const planSupported = Boolean(this.findExactModeTarget('plan'));
    return {
      kind: 'modes.update',
      current: this.permissionMode,
      available: ['default', 'yolo'],
      planMode: planSupported && this.planActive,
      planSupported,
    };
  }

  private handleConfigOptionsUpdate(rawOptions: unknown): void {
    if (!Array.isArray(rawOptions)) return;
    this.core.setConfigOptions(parseCustomAcpConfigOptions(rawOptions));
    this.emitFrames([this.buildModesFrame(), ...this.buildModelAndEffortFrames()]);
  }

  private handleCurrentModeUpdate(modeId: string): void {
    // 仅观测记录 agent 当前 mode，绝不让远端通知把宿主权限从 default 擅自提权为 yolo。
    this.modesState = {
      currentModeId: modeId,
      availableModes: this.modesState?.availableModes ?? [],
    };
    if (modeId.toLowerCase() === 'plan' && !this.readOnly) {
      this.planActive = true;
    } else if (this.planActive && modeId.toLowerCase() !== 'plan') {
      this.planActive = false;
    }
    this.emitFrames([this.buildModesFrame()]);
  }

  private async applyInitialSessionSelections(resumedSuccessfully: boolean): Promise<CanonicalFrame[]> {
    const notices: CanonicalFrame[] = [];
    const modelSourceZh = resumedSuccessfully ? '上次使用的模型' : '自定义默认模型';
    const modelSourceEn = resumedSuccessfully ? 'Previous model' : 'Custom default model';
    const effortSourceZh = resumedSuccessfully ? '上次使用的思考深度' : '自定义默认思考深度';
    const effortSourceEn = resumedSuccessfully ? 'Previous effort level' : 'Custom default effort level';

    if (this.desiredInitialModel) {
      const wantModel = this.desiredInitialModel;
      const derived = deriveCustomAcpModelAndEffort({
        models: this.modelsState,
        configOptions: this.core.configOptions,
      });
      if (!derived.model) {
        this.currentModel = '';
        notices.push(
          { kind: 'models.update', current: '', available: [] },
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `${modelSourceZh}「${wantModel}」无法验证或应用，已回退到 CLI 默认。`,
              `${modelSourceEn} "${wantModel}" could not be verified or applied; fell back to CLI default.`,
            ),
          },
        );
      } else if (derived.model.current !== wantModel) {
        const listed = derived.model.available.length === 0 || derived.model.available.includes(wantModel);
        if (!listed) {
          const fallbackLabel = derived.model.current || 'CLI default';
          log.warn('engine.acp-custom', 'Initial custom ACP model unavailable; falling back to CLI default', {
            profileId: this.opts.profileId,
            requested: wantModel,
            fallback: derived.model.current,
            resumed: resumedSuccessfully,
          });
          notices.push({
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `${modelSourceZh}「${wantModel}」当前不可用，已回退到 CLI 默认「${fallbackLabel}」。`,
              `${modelSourceEn} "${wantModel}" is unavailable; fell back to CLI default "${fallbackLabel}".`,
            ),
          });
        } else {
          try {
            const effect = await this.setModel(wantModel);
            if (effect !== 'hot' && derived.model.current !== wantModel) {
              const fallbackLabel = derived.model.current || 'CLI default';
              notices.push({
                kind: 'system.notice',
                turnId: 0,
                text: L(
                  `${modelSourceZh}「${wantModel}」未能即时应用，已保留 CLI 默认「${fallbackLabel}」。`,
                  `${modelSourceEn} "${wantModel}" could not be applied immediately; keeping CLI default "${fallbackLabel}".`,
                ),
              });
            }
          } catch (err) {
            const fallbackLabel = derived.model.current || 'CLI default';
            log.warn('engine.acp-custom', 'Failed to apply initial custom ACP model; keeping agent default', {
              profileId: this.opts.profileId,
              model: wantModel,
              error: this.redact(err instanceof Error ? err.message : String(err)),
            });
            notices.push({
              kind: 'system.notice',
              turnId: 0,
              text: L(
                `${modelSourceZh}「${wantModel}」切换被拒绝，已回退到 CLI 默认「${fallbackLabel}」。`,
                `${modelSourceEn} "${wantModel}" was rejected; fell back to CLI default "${fallbackLabel}".`,
              ),
            });
          }
        }
      }
    }

    if (this.desiredInitialEffort) {
      const wantEffort = this.desiredInitialEffort;
      const derived = deriveCustomAcpModelAndEffort({
        models: this.modelsState,
        configOptions: this.core.configOptions,
      });
      if (!derived.effort) {
        this.currentEffort = undefined;
        notices.push(
          { kind: 'thinking.update', current: '', available: [], model: this.currentModel },
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `${effortSourceZh}「${wantEffort}」无法验证或应用，已回退到 CLI 默认。`,
              `${effortSourceEn} "${wantEffort}" could not be verified or applied; fell back to CLI default.`,
            ),
          },
        );
      } else if (derived.effort.current !== wantEffort) {
        if (!derived.effort.available.includes(wantEffort)) {
          log.warn('engine.acp-custom', 'Initial custom ACP effort unavailable; falling back to CLI default', {
            profileId: this.opts.profileId,
            requested: wantEffort,
            fallback: derived.effort.current,
            resumed: resumedSuccessfully,
          });
          notices.push({
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `${effortSourceZh}「${wantEffort}」当前不可用，已回退到 CLI 默认「${derived.effort.current}」。`,
              `${effortSourceEn} "${wantEffort}" is unavailable; fell back to CLI default "${derived.effort.current}".`,
            ),
          });
        } else {
          try {
            const outcome = await this.setEffort(wantEffort);
            if (outcome.effect !== 'hot' && derived.effort.current !== wantEffort) {
              notices.push({
                kind: 'system.notice',
                turnId: 0,
                text: L(
                  `${effortSourceZh}「${wantEffort}」未能即时应用，已保留 CLI 默认「${derived.effort.current}」。`,
                  `${effortSourceEn} "${wantEffort}" could not be applied immediately; keeping CLI default "${derived.effort.current}".`,
                ),
              });
            }
          } catch (err) {
            log.warn('engine.acp-custom', 'Failed to apply initial custom ACP effort; keeping agent default', {
              profileId: this.opts.profileId,
              effort: wantEffort,
              error: this.redact(err instanceof Error ? err.message : String(err)),
            });
            notices.push({
              kind: 'system.notice',
              turnId: 0,
              text: L(
                `${effortSourceZh}「${wantEffort}」切换被拒绝，已回退到 CLI 默认「${derived.effort.current}」。`,
                `${effortSourceEn} "${wantEffort}" was rejected; fell back to CLI default "${derived.effort.current}".`,
              ),
            });
          }
        }
      }
    }

    if (this.desiredInitialEffort) {
      const actual = deriveCustomAcpModelAndEffort({ models: this.modelsState, configOptions: this.core.configOptions });
      notices.unshift({ kind: 'session.meta', patch: { effort: actual.effort?.current } });
    }
    this.nextTurnModelRequired = false;
    this.nextTurnEffortRequired = false;
    return notices;
  }

  private async syncExactAgentMode(targetMode: PermissionMode): Promise<void> {
    if (this.disposed || this.readOnly || !this.channel || !this.engineSessionId) return;
    // 安全红线：仅当 Agent 精确同名暴露 `default` 或 `yolo` mode 时才同步，绝不盲猜异名模式绕过 strictAllowOnceOnly。
    const target = this.findExactModeTarget(targetMode);
    if (!target) return;
    await this.sendExactModeTarget(target, target.value);
  }

  private clearCancelGraceTimer(): void {
    if (this.cancelGraceTimer) {
      clearTimeout(this.cancelGraceTimer);
      this.cancelGraceTimer = undefined;
    }
  }
}
