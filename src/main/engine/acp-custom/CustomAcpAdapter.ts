/**
 * CustomAcpAdapter — 通用本地自定义 ACP v1 引擎适配器（`EngineId = 'acp'`, T2 核心面）。
 *
 * 复用基座：
 *  - `EngineSessionPipeline` + `AcpSessionCore` + `AcpTurnDriver` + `AcpTurnSuppression`
 *  - `acpInitialize` / `acpOpenSession` / `planAcpPermission` / `spawnAcpProcess`
 *  - `NdjsonAcpChannel` + `acpWireDecoder` + `CustomAcpControls` + `CustomAcpInteractions`
 *
 * 核心契约：
 *  1. 诚实两档权限 `default` / `yolo`：严格唯一 `rawKind === 'allow_once'` 才自动放行，其余选项交用户确认或无人值守取消；
 *  2. `readOnly === true` 强制 `approval-veto`（拒绝全部审批，实现 `ReadOnlyAttestable`）；
 *  3. 双定时器分离：普通用户取消走 `cancelGraceTimer`（保活 + `still settling` 防串账），看门狗超时走 `watchdogGraceTimer`（强制退役）；
 *  4. 恢复契约 653 / 587：仅在 `configFingerprint` 一致且 agent 声明 `loadSession`/`resume` 时恢复，
 *     降级前先 `cancelReplaySettlements()` 与重置控制面状态，失败透出 `session.contextLost`；
 *  5. 附件契约 465：仅在 agent 声明 `promptCapabilities.image` 且属白名单安全格式时内联图片，其余退化为路径引用。
 */

import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import type { CustomAcpConfigFingerprint, CustomAcpPromptUsageMode } from '@shared/customAcp';
import { resolveEffectivePromptUsageMode } from '@shared/customAcpCatalog';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import type { PermissionMode } from '@shared/types';

import { customAcpProfileStore, type CustomAcpProfileStore } from '../../config/customAcpProfileStore';
import type { CustomAcpRuntimeSource } from '../../config/customAcpRuntime';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { ACP_METHOD } from '../acp/acpChannel';
import { acpInitialize, acpOpenSession } from '../acp/acpHandshake';
import { spawnAcpProcess, type AcpProcess, type AcpProcessExitInfo } from '../acp/acpProcess';
import { AcpSessionCore } from '../acp/acpSessionCore';
import { AcpTurnDriver } from '../acp/acpTurnDriver';
import { AcpTurnSuppression, type AcpSuppressionTiming } from '../acp/acpTurnSuppression';
import { acpCumulativeBreakdown } from '../acp/acpWire';
import { isTextLikePath, readInlineImageAsync } from '../attachments';
import type {
  DialectCensusAware,
  EffortSyncResult,
  EffortSyncable,
  EngineAdapter,
  Forkable,
  PermissionAnswerOutcome,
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
import type { UsageBreakdown } from '../turnUsage';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { buildCustomAcpSpawnEnv, createCustomAcpRedactor } from './acpEnv';
import { decodeCustomAcpSessionUpdate } from './acpWireDecoder';
import { CustomAcpControls } from './customAcpControls';
import { CustomAcpInteractions, type PendingPermission } from './customAcpInteractions';
import {
  classifyCustomAcpError,
  parseCustomAcpForkResult,
  parseCustomAcpInitialize,
  parseCustomAcpPromptResult,
  parseCustomAcpSessionOpen,
  parseSessionUpdateParams,
  type ParsedCustomAcpConfigOption,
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
const CANCEL_GRACE_MS = 3_000;
const UNREQUESTED_CANCEL_GRACE_MS = 800;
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
  /** 会话元数据中是否仍存在持久化的旧基线或模式字段（用于 per-turn 或降级新建时清空落盘残留）。 */
  readonly hasPersistedPromptUsageBaseline?: boolean;
  readonly promptUsageMode?: CustomAcpPromptUsageMode;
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

interface RetireRuntimeOptions {
  readonly reason: string;
  readonly stopReason: 'error' | 'cancelled';
  readonly error?: { readonly code?: string; readonly transient?: boolean };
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
  private readonly controls: CustomAcpControls;
  private readonly interactions: CustomAcpInteractions;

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
  private acpResumable = false;
  private effectiveSystemPrompt: string | undefined;
  private systemPromptPending = false;

  private promptInFlight = false;
  private unsettledPromptRpcs = 0;
  private readonly promptCancelWaiters = new Map<number, () => void>();
  private promptUsageMode: CustomAcpPromptUsageMode = 'per-turn';
  private promptUsageBaselineSeeded = false;
  private promptUsageBaselineCleared = false;
  private resumedNativeSession = false;
  private lastPromptUsage: UsageBreakdown | undefined;

  private started = false;
  private startCompleted = false;
  private disposed = false;
  private teardownPromise: Promise<void> | undefined;
  private spawnStartedAt = 0;
  private runtimeSource: CustomAcpRuntimeSource = 'direct';
  private channelClosed = false;
  private channelCloseError: Error | undefined;
  private exitLogged = false;
  private readonly startupNonJsonStdout: string[] = [];
  private cancelRequestedForTurn = 0;
  private watchdogTriggeredTurn = 0;
  private cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdogGraceTimer: ReturnType<typeof setTimeout> | undefined;
  private unrequestedCancelTimer: ReturnType<typeof setTimeout> | undefined;
  private unrequestedCancelAbort: (() => void) | undefined;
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
    this.effectiveSystemPrompt = opts.systemPrompt?.trim() || undefined;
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

    this.controls = new CustomAcpControls(
      {
        profileId: opts.profileId,
        readOnly: this.readOnly,
        controlTimeoutMs: this.controlTimeoutMs,
        core: this.core,
        getChannel: () => this.channel,
        getEngineSessionId: () => this.engineSessionId,
        isDisposed: () => this.disposed,
        isStartCompleted: () => this.startCompleted,
        isChannelClosedOrDisposed: () => this.channelClosed || this.disposed || this.proc?.exited === true,
        redact: (text) => this.redact(text),
        emitFrames: (frames) => this.emitFrames(frames),
      },
      {
        permissionMode: opts.permissionMode,
        initialModel: opts.initialModel,
        initialEffort: opts.initialEffort,
        initialPlanMode: opts.initialPlanMode,
      },
    );

    this.interactions = new CustomAcpInteractions({
      readOnly: this.readOnly,
      unattended: this.unattended,
      core: this.core,
      getEngineSessionId: () => this.engineSessionId,
      getPermissionMode: () => this.controls.getPermissionMode(),
      isDisposed: () => this.disposed,
      isTurnActive: () => this.turnDriver.turnActive,
      getTurnId: () => this.turnDriver.turnId,
      isTurnCancelledOrWatchdog: (turnId) =>
        this.cancelRequestedForTurn === turnId || this.watchdogTriggeredTurn === turnId,
      pauseWatchdog: () => this.turnWatchdog.pause(),
      resumeWatchdog: () => this.turnWatchdog.resume(),
      setStatus: (status, detail) => this.pipeline.setStatus(status, detail),
      redact: (text) => this.redact(text),
      emitFrames: (frames) => this.emitFrames(frames),
    });

    const timeoutMin = Math.max(0, opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN);
    this.turnWatchdog = new TurnWatchdog(
      () => timeoutMin,
      (min) => {
        if (this.disposed || !this.turnDriver.turnActive) return;
        const turnId = this.turnDriver.turnId;
        if (this.cancelRequestedForTurn === turnId) return;
        this.watchdogTriggeredTurn = turnId;
        this.turnError = {
          message: `Custom ACP turn timed out after ${min}m`,
          code: 'custom-acp-watchdog-timeout',
          transient: false,
        };
        this.interactions.cancelPendingPermissions('turn-cancel');
        this.suppression.suppressPostCancel(turnId);
        if (this.channel && this.engineSessionId) {
          this.channel.notify(ACP_METHOD.sessionCancel, { sessionId: this.engineSessionId });
        }
        this.armWatchdogGraceTimer(turnId, `Custom ACP turn timed out after ${min}m`);
      },
      () => {
        if (this.disposed || !this.turnDriver.turnActive) return;
        const turnId = this.turnDriver.turnId;
        if (this.watchdogTriggeredTurn !== turnId) return;
        this.retireWatchdogHungTurn(turnId, 'Custom ACP turn watchdog kill escalated');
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
        this.interactions.cancelPendingPermissions('turn-cancel');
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

  private assertStartAlive(): void {
    if (this.channelClosed || this.disposed || this.proc?.exited === true) {
      throw this.channelCloseError ?? new Error('ACP stdout stream ended');
    }
  }

  async start(): Promise<{ engineSessionId: string }> {
    if (this.disposed) throw new Error('CustomAcpAdapter has already been disposed');
    if (this.startCompleted && this.engineSessionId) return { engineSessionId: this.engineSessionId };

    const resolved = this.store.resolveForSpawn(this.opts.profileId);
    if (!resolved.ok) {
      log.warn('engine.acp-custom', 'custom ACP start resolve failed', {
        profileId: this.opts.profileId,
        sessionId: this.opts.sessionId,
        code: resolved.code,
        error: resolved.message,
      });
      throw new Error(resolved.message);
    }

    this.promptUsageMode = resolveEffectivePromptUsageMode(
      resolved.profile,
      this.opts.promptUsageMode,
      this.opts.profileId,
    );
    this.runtimeSource = resolved.runtimeSource;
    this.spawnStartedAt = Date.now();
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
        destroyPipesAfterExitGraceMs: Math.max(2_000, (this.opts.eofDrainMs ?? 500) + 500),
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

    log.info('engine.acp-custom', 'custom ACP process spawn', {
      profileId: this.opts.profileId,
      sessionId: this.opts.sessionId,
      pid: this.proc?.pid,
      command: this.redact(resolved.spawnSpec.command),
      entry: this.redact(resolved.realPath),
      argCount: resolved.profile.args.length,
      runtimeSource: resolved.runtimeSource,
      usesElectronNode: resolved.usesElectronNode,
      unwrapped: resolved.spawnSpec.unwrapped,
    });

    const channel = new NdjsonAcpChannel({
      stdin,
      stdout,
      close: closeTransport,
      eofDrainMs: this.opts.eofDrainMs,
      logScope: 'engine.acp-custom',
      redact: this.redact,
      onNonJsonLine: (line) => {
        if (this.started || !line.trim()) return;
        this.startupNonJsonStdout.push(line);
        if (this.startupNonJsonStdout.length > 8) this.startupNonJsonStdout.shift();
      },
      onClosed: (reason) => {
        this.channelClosed = true;
        this.channelCloseError = reason;
        this.handleChannelClosed(reason);
      },
    });
    this.channel = channel;

    channel.onRequest(ACP_METHOD.sessionUpdate, (params) => {
      this.handleSessionUpdate(params);
    });
    channel.onRequest(ACP_METHOD.requestPermission, (params) => {
      return this.interactions.handlePermissionRequest(params);
    });
    channel.onRequest(ACP_METHOD.elicitationCreate, (params) => {
      return this.interactions.handleElicitationRequest(params);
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
      this.assertStartAlive();

      const parsedInit = parseCustomAcpInitialize(initRes.raw);
      this.supportsLoadSession = parsedInit.supportsLoadSession;
      this.supportsResumeSession = parsedInit.supportsResumeSession;
      this.supportsForkSession = parsedInit.supportsForkSession;
      this.supportsCloseSession = parsedInit.supportsCloseSession;
      this.supportsImagePrompt = parsedInit.supportsImagePrompt;
      this.supportsEmbeddedContextPrompt = parsedInit.supportsEmbeddedContextPrompt;
      this.supportsAudioPrompt = parsedInit.supportsAudioPrompt;

      const acpResumable = this.supportsLoadSession || this.supportsResumeSession;
      this.acpResumable = acpResumable;
      const fpOk = fingerprintsMatch(this.opts.expectedConfigFingerprint, resolved.configFingerprint);
      const canAttemptResume = Boolean(this.opts.resumeSessionId && acpResumable && fpOk);
      let resumedSuccessfully = false;
      let contextLostReason: string | undefined;

      if (this.opts.resumeSessionId && !fpOk) {
        contextLostReason = 'custom-acp-config-changed';
      }

      this.controls.resetForSessionOpen();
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
          // P1-4 竞态收口：先清除全部回放定时器与控制态再降级，避免 1200ms 延迟回写或旧推送串台
          this.suppression.cancelReplaySettlements();
          this.suppression.setIdleSuppressed(false);
          this.controls.resetForSessionOpen();
          contextLostReason = 'resume-fallback';
          log.warn('engine.acp-custom', 'ACP resume/load failed; falling back to session/new', {
            profileId: this.opts.profileId,
            error: this.redact(err instanceof Error ? err.message : String(err)),
          });
          return createFresh();
        },
      });
      this.assertStartAlive();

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
      this.controls.applySessionOpen(opened);
      this.started = true;

      const noticeFrames = await this.controls.applyInitialSessionSelections(resumedSuccessfully);
      this.assertStartAlive();

      if (!this.controls.computePlanActive()) {
        await this.controls.syncExactAgentMode(this.controls.getPermissionMode());
        this.assertStartAlive();
      }

      const desiredPlanMode = this.controls.getDesiredPlanMode();
      if (desiredPlanMode !== undefined && desiredPlanMode !== this.controls.computePlanActive()) {
        await this.controls.setPlanMode(desiredPlanMode);
        this.assertStartAlive();
      }

      const controlFrames = this.controls.buildModelAndEffortFrames();
      const hasStaleBaseline =
        this.opts.initialPromptUsageBaseline !== undefined || this.opts.hasPersistedPromptUsageBaseline === true;
      const shouldClearStaleBaseline =
        hasStaleBaseline &&
        (this.promptUsageMode === 'per-turn' || !resumedSuccessfully || this.opts.initialPromptUsageBaseline === undefined);
      if (shouldClearStaleBaseline) {
        this.lastPromptUsage = undefined;
        this.promptUsageBaselineCleared = true;
      }
      const metaFrames: CanonicalFrame[] = [
        {
          kind: 'session.meta',
          patch: {
            customAcpConfigFingerprint: resolved.configFingerprint,
            acpResumable,
            ...(contextLostReason ? { resumeDowngraded: true } : {}),
            ...(shouldClearStaleBaseline
              ? { customAcpPromptUsageBaseline: undefined, customAcpPromptUsageBaselineMode: undefined }
              : {}),
          },
        },
        this.controls.buildModesFrame(),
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
      this.assertStartAlive();
      this.emitFrames(metaFrames);
      this.startCompleted = true;
      return { engineSessionId: this.engineSessionId };
    } catch (err) {
      const classified = classifyCustomAcpError(err);
      const drained =
        this.proc && (this.proc.exited || this.channelClosed)
          ? await this.proc.waitForExitAndDrain?.(1_500)
          : undefined;
      const stderrTail = (drained?.stderrTail ?? this.proc?.stderrTail ?? this.injectedTransport?.stderrTail ?? []).slice(-8);
      let baseMessage = this.redact(classified.message);
      if (baseMessage === 'ACP stdout stream ended' && drained) {
        if (drained.error?.message) {
          baseMessage = this.redact(drained.error.message);
        } else if (drained.code !== null && drained.code !== undefined) {
          baseMessage = `${baseMessage} (exit code ${drained.code})`;
        } else if (drained.signal) {
          baseMessage = `${baseMessage} (signal ${drained.signal})`;
        }
      }
      const extraLines =
        stderrTail.length > 0
          ? this.redact(stderrTail.join('\n'))
          : this.startupNonJsonStdout.length > 0
            ? this.redact(`[stdout] ${this.startupNonJsonStdout.join('\n')}`)
            : '';
      const detail = extraLines ? `${baseMessage}\n${extraLines}` : baseMessage;
      log.warn('engine.acp-custom', 'custom ACP startup failed', {
        profileId: this.opts.profileId,
        sessionId: this.opts.sessionId,
        pid: this.proc?.pid,
        runtimeSource: this.runtimeSource,
        code: drained?.code,
        signal: drained?.signal,
        durationMs: this.spawnStartedAt ? Date.now() - this.spawnStartedAt : undefined,
        error: baseMessage.slice(0, 300),
        ...(extraLines ? { stderrTail: extraLines.slice(0, 500) } : {}),
      });
      await this.dispose();
      throw new Error(detail);
    }
  }

  async prompt(text: string, attachments?: string[]): Promise<void> {
    if (this.disposed) {
      throw new Error('CustomAcpAdapter has already been disposed');
    }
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
    if (this.disposed || !this.channel || !this.engineSessionId) return;

    this.suppression.clearPostCancel();
    this.suppression.setIdleSuppressed(false);
    this.clearCancelGraceTimer();
    this.clearWatchdogGraceTimer();
    this.clearUnrequestedCancelTimer();
    this.turnError = undefined;
    await this.controls.applyNextTurnSelections();
    if (this.disposed || !this.channel || !this.engineSessionId) return;

    const systemPromptBefore = this.systemPromptPending;
    const blocks = await this.buildPromptContentBlocks(text, attachments);
    if (this.disposed || !this.channel || !this.engineSessionId) return;

    this.cancelRequestedForTurn = 0;
    this.watchdogTriggeredTurn = 0;
    const turnId = this.turnDriver.startTurn();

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
      this.clearWatchdogGraceTimer();
      if (rawRes === PROMPT_CANCELLED || this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) {
        return;
      }

      const parsed = parseCustomAcpPromptResult(rawRes);
      this.recordPromptUsage(acpCumulativeBreakdown(parsed.raw));
      if (this.cancelRequestedForTurn === turnId) {
        this.turnError = undefined;
        this.turnDriver.finishTurn('cancelled', { emitIdle: !this.disposed });
        return;
      }
      if (this.watchdogTriggeredTurn === turnId) {
        this.turnDriver.finishTurn('error', { emitIdle: !this.disposed });
        return;
      }
      if (parsed.stopReason === 'cancelled' && this.proc) {
        this.turnWatchdog.disarm();
        const crashed = await this.waitForUnrequestedCancelExit(turnId);
        this.clearCancelGraceTimer();
        this.clearWatchdogGraceTimer();
        if (crashed || this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) {
          return;
        }
        if (this.cancelRequestedForTurn === turnId) {
          this.turnError = undefined;
          this.turnDriver.finishTurn('cancelled', { emitIdle: !this.disposed });
          return;
        }
        if (this.watchdogTriggeredTurn === turnId) {
          this.turnDriver.finishTurn('error', { emitIdle: !this.disposed });
          return;
        }
      }
      this.turnDriver.finishTurn(parsed.stopReason, { emitIdle: !this.disposed });
    } catch (err) {
      this.clearCancelGraceTimer();
      this.clearWatchdogGraceTimer();
      this.systemPromptPending ||= systemPromptBefore;
      if (this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) return;
      if (this.cancelRequestedForTurn === turnId) {
        this.turnError = undefined;
        this.turnDriver.finishTurn('cancelled', { emitIdle: !this.disposed });
        return;
      }
      if (this.watchdogTriggeredTurn === turnId) {
        this.turnDriver.finishTurn('error', { emitIdle: !this.disposed });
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

  /** H9：未请求取消但 agent 返回 `stopReason:'cancelled'` 时，仅在真实子进程存在时短等 800ms 判定是否进程崩溃。 */
  private async waitForUnrequestedCancelExit(turnId: number): Promise<boolean> {
    const proc = this.proc;
    if (!proc) return false;
    if (proc.exited) {
      const drained = await proc.waitForExitAndDrain?.(300);
      await this.retireRuntime({
        reason: drained?.error?.message ?? `Custom ACP process exited (code=${String(drained?.code)}, signal=${String(drained?.signal)})`,
        stopReason: 'error',
      });
      return true;
    }
    const waitExit = proc.waitForExitAndDrain?.(UNREQUESTED_CANCEL_GRACE_MS);
    if (!waitExit) return false;
    const raceOutcome = await new Promise<{ aborted: true } | { aborted: false; info: AcpProcessExitInfo | undefined }>((resolve) => {
      let settled = false;
      const done = (value: { aborted: true } | { aborted: false; info: AcpProcessExitInfo | undefined }): void => {
        if (settled) return;
        settled = true;
        this.clearUnrequestedCancelTimer();
        resolve(value);
      };
      this.unrequestedCancelAbort = () => done({ aborted: true });
      const timer = setTimeout(() => done({ aborted: false, info: undefined }), UNREQUESTED_CANCEL_GRACE_MS);
      timer.unref?.();
      this.unrequestedCancelTimer = timer;
      void waitExit.then((info) => done({ aborted: false, info }), () => done({ aborted: false, info: undefined }));
    });
    if (this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) {
      return true;
    }
    if (raceOutcome.aborted) {
      return false;
    }
    if (raceOutcome.info || this.proc?.exited) {
      const info = raceOutcome.info;
      await this.retireRuntime({
        reason: info?.error?.message ?? `Custom ACP process exited (code=${String(info?.code)}, signal=${String(info?.signal)})`,
        stopReason: 'error',
      });
      return true;
    }
    return false;
  }

  async cancel(): Promise<void> {
    if (this.disposed || !this.turnDriver.turnActive) return;
    const turnId = this.turnDriver.turnId;
    this.cancelRequestedForTurn = turnId;
    this.turnError = undefined;
    this.clearUnrequestedCancelTimer();
    this.suppression.suppressPostCancel(turnId);
    this.turnDriver.notifyCancel();

    if (this.channel && this.engineSessionId) {
      this.channel.notify(ACP_METHOD.sessionCancel, { sessionId: this.engineSessionId });
    }

    if (this.watchdogTriggeredTurn === turnId) {
      // 看门狗已触发后再由用户取消：保持看门狗退役路径（不装 cancelGraceTimer、不 disarm onKill）。
      if (!this.watchdogGraceTimer) {
        this.armWatchdogGraceTimer(turnId, 'Custom ACP cancel timed out after watchdog timeout');
      }
      return;
    }

    this.turnWatchdog.disarm();
    this.clearCancelGraceTimer();
    const timer = setTimeout(() => {
      this.cancelGraceTimer = undefined;
      if (this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) return;
      this.turnError = undefined;
      this.turnDriver.finishTurn('cancelled', { emitIdle: true });
      this.promptCancelWaiters.get(turnId)?.();
    }, this.cancelGraceMs);
    timer.unref?.();
    this.cancelGraceTimer = timer;
  }

  async setModel(modelId: string): Promise<ModelSwitchEffect> {
    return this.controls.setModel(modelId);
  }

  async setEffort(effort: string | undefined): Promise<EffortSyncResult> {
    return this.controls.setEffort(effort);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    return this.controls.setMode(mode);
  }

  async setPlanMode(active: boolean): Promise<void> {
    return this.controls.setPlanMode(active);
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
      const id = parseCustomAcpForkResult(raw);
      if (id && id !== this.engineSessionId) await this.closeForkedHandle(id);
    };
    try {
      const forkedRaw = await withDeadline(
        forkRequest,
        SESSION_FORK_TIMEOUT_MS,
        () => new Error('Custom ACP session/fork timed out'),
      );
      forkSettled = true;
      const forkedId = parseCustomAcpForkResult(forkedRaw) ?? '';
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

  answerPermission(requestId: string, optionId?: string | string[], note?: string): PermissionAnswerOutcome {
    return this.interactions.answerPermission(requestId, optionId, note);
  }

  private retireRuntime(opts: RetireRuntimeOptions): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    let finishTeardown!: () => void;
    this.teardownPromise = new Promise<void>((resolve) => {
      finishTeardown = resolve;
    });
    this.disposed = true;
    const channel = this.channel;
    const proc = this.proc;
    const injected = this.injectedTransport;
    this.channel = undefined;
    this.proc = undefined;
    this.injectedTransport = undefined;

    this.turnWatchdog.disarm();
    this.clearCancelGraceTimer();
    this.clearWatchdogGraceTimer();
    this.clearUnrequestedCancelTimer();
    this.suppression.cancelReplaySettlements();
    this.wakePromptCancelWaiters();
    this.interactions.cancelPendingPermissions('turn-cancel');

    if (this.turnDriver.turnActive) {
      if (opts.stopReason === 'cancelled') {
        this.turnError = undefined;
      } else if (opts.error || !this.turnError) {
        const transient = this.acpResumable ? opts.error?.transient : false;
        this.turnError = {
          message: this.redact(opts.reason),
          ...(opts.error?.code ? { code: opts.error.code } : {}),
          ...(transient !== undefined ? { transient } : {}),
        };
      } else if (!this.acpResumable) {
        this.turnError = { ...this.turnError, transient: false };
      }
      this.turnDriver.finishTurn(opts.stopReason, { emitIdle: false });
    }

    if (this.startCompleted && !this.acpResumable) {
      this.emitFrames([
        {
          kind: 'system.notice',
          turnId: 0,
          text: L(
            '外部 ACP 进程已退出，且该 CLI 不支持恢复会话，本对话已转为只读。',
            'The external ACP process exited and this CLI does not support session resume; this conversation is now read-only.',
          ),
        },
      ]);
    }

    this.pipeline.setStatus('closed', 'engine-exited');
    this.pipeline.dispose({ settleOpenTurn: false });

    void (async () => {
      try {
        if (channel) {
          await channel.close().catch(() => undefined);
        } else if (proc) {
          await proc.dispose().catch(() => undefined);
        } else if (injected) {
          await injected.dispose().catch(() => undefined);
        }
      } finally {
        finishTeardown();
      }
    })();
    return this.teardownPromise;
  }

  async dispose(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    let finishTeardown!: () => void;
    this.teardownPromise = new Promise<void>((resolve) => {
      finishTeardown = resolve;
    });
    this.disposed = true;
    const channel = this.channel;
    const proc = this.proc;
    const injected = this.injectedTransport;
    const closeSessionId = this.supportsCloseSession && this.started ? this.engineSessionId : '';
    const shouldCloseSession = Boolean(channel && closeSessionId && !this.channelClosed);
    this.channel = undefined;
    this.proc = undefined;
    this.injectedTransport = undefined;

    this.clearCancelGraceTimer();
    this.clearWatchdogGraceTimer();
    this.clearUnrequestedCancelTimer();
    this.suppression.cancelReplaySettlements();
    this.wakePromptCancelWaiters();
    this.turnWatchdog.disarm();
    this.interactions.cancelPendingPermissions('turn-cancel');

    void (async () => {
      try {
        if (shouldCloseSession && channel) {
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
        } else if (proc) {
          await proc.dispose().catch(() => undefined);
        } else if (injected) {
          await injected.dispose().catch(() => undefined);
        }
      } finally {
        finishTeardown();
      }
    })();
    return this.teardownPromise;
  }

  private recordPromptUsage(breakdown: UsageBreakdown | undefined): void {
    if (!breakdown || (breakdown.inputTokens === 0 && breakdown.cachedInputTokens === 0 && breakdown.outputTokens === 0)) return;

    if (this.promptUsageMode === 'per-turn') {
      this.core.turnUsage.add(breakdown, { timing: { untimed: 'n/a' }, calls: 1 });
      if (!this.promptUsageBaselineCleared && this.lastPromptUsage !== undefined) {
        this.promptUsageBaselineCleared = true;
        this.lastPromptUsage = undefined;
        this.emitFrames([{
          kind: 'session.meta',
          patch: {
            customAcpPromptUsageBaseline: undefined,
            customAcpPromptUsageBaselineMode: undefined,
          },
        }]);
      }
      return;
    }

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

  private emitPromptUsageBaseline(breakdown: UsageBreakdown): void {
    this.emitFrames([{
      kind: 'session.meta',
      patch: {
        customAcpPromptUsageBaseline: { ...breakdown },
        customAcpPromptUsageBaselineMode: 'cumulative',
      },
    }]);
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

    if (
      this.turnDriver.turnActive &&
      this.watchdogTriggeredTurn !== this.turnDriver.turnId &&
      this.cancelRequestedForTurn !== this.turnDriver.turnId
    ) {
      this.turnWatchdog.feed();
    }

    const decoded = decodeCustomAcpSessionUpdate(update, {
      turnId: this.turnDriver.turnId,
      census: this.dialectCensus,
      mergeToolArgs: (id, rawInput) => this.core.mergeToolArgs(id, rawInput),
      hasExistingTool: (id) => Boolean(this.core.toolCards.get(id)),
      existingToolKind: (id) => this.core.toolCards.get(id)?.toolKind,
      onConfigOptions: (rawOptions) => this.controls.handleConfigOptionsUpdate(rawOptions),
      onCurrentMode: (modeId) => this.controls.handleCurrentModeUpdate(modeId),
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
          this.interactions.cancelPermissionsForToolCall(intent.toolCallId);
        }
      }
    }

    this.pipeline.applyDecodeResult(decoded);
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

  private handleProcessExit(info: AcpProcessExitInfo): void {
    const expected = this.disposed;
    const pid = this.proc?.pid;
    const logExit = (finalInfo: AcpProcessExitInfo): void => {
      if (this.exitLogged) return;
      this.exitLogged = true;
      const tail = finalInfo.stderrTail.length > 0 ? this.redact(finalInfo.stderrTail.slice(-6).join('\n')).slice(0, 500) : undefined;
      const payload = {
        profileId: this.opts.profileId,
        sessionId: this.opts.sessionId,
        pid,
        code: finalInfo.code,
        signal: finalInfo.signal,
        durationMs: this.spawnStartedAt ? Date.now() - this.spawnStartedAt : undefined,
        expected,
        ...(finalInfo.error ? { spawnError: this.redact(finalInfo.error.message).slice(0, 300) } : {}),
        ...(!expected && tail ? { stderrTail: tail } : {}),
      };
      if (expected) {
        log.info('engine.acp-custom', 'custom ACP process exited', payload);
      } else {
        log.warn('engine.acp-custom', 'custom ACP process exited unexpectedly', payload);
      }
    };
    if (this.proc?.waitForExitAndDrain) {
      void this.proc.waitForExitAndDrain(1_000).then((drained) => logExit(drained ?? info)).catch(() => logExit(info));
    } else {
      logExit(info);
    }
    const errMsg = info.error?.message ?? `Custom ACP process exited (code=${String(info.code)}, signal=${String(info.signal)})`;
    this.channel?.notifyProcessExit(new Error(this.redact(errMsg)));
  }

  private handleChannelClosed(reason: Error): void {
    if (this.disposed) return;
    if (!this.startCompleted) {
      this.channelClosed = true;
      this.channelCloseError = reason;
      return;
    }
    const stopReason = this.turnDriver.turnActive && this.cancelRequestedForTurn === this.turnDriver.turnId
      ? 'cancelled'
      : 'error';
    void this.retireRuntime({ reason: reason.message, stopReason });
  }

  private armWatchdogGraceTimer(turnId: number, timeoutReason: string): void {
    this.clearWatchdogGraceTimer();
    const timer = setTimeout(() => {
      this.watchdogGraceTimer = undefined;
      if (this.disposed || !this.turnDriver.turnActive || this.turnDriver.turnId !== turnId) return;
      if (this.watchdogTriggeredTurn !== turnId) return;
      this.retireWatchdogHungTurn(turnId, timeoutReason);
    }, this.cancelGraceMs);
    timer.unref?.();
    this.watchdogGraceTimer = timer;
  }

  private retireWatchdogHungTurn(turnId: number, timeoutReason: string): void {
    if (this.cancelRequestedForTurn === turnId) {
      void this.retireRuntime({
        reason: 'Custom ACP cancel timed out after watchdog timeout',
        stopReason: 'cancelled',
      });
      return;
    }
    void this.retireRuntime({
      reason: timeoutReason,
      stopReason: 'error',
      error: { code: 'custom-acp-watchdog-kill', transient: false },
    });
  }

  private wakePromptCancelWaiters(): void {
    for (const wake of [...this.promptCancelWaiters.values()]) {
      wake();
    }
    this.promptCancelWaiters.clear();
  }

  private clearCancelGraceTimer(): void {
    if (this.cancelGraceTimer) {
      clearTimeout(this.cancelGraceTimer);
      this.cancelGraceTimer = undefined;
    }
  }

  private clearWatchdogGraceTimer(): void {
    if (this.watchdogGraceTimer) {
      clearTimeout(this.watchdogGraceTimer);
      this.watchdogGraceTimer = undefined;
    }
  }

  private clearUnrequestedCancelTimer(): void {
    if (this.unrequestedCancelTimer) {
      clearTimeout(this.unrequestedCancelTimer);
      this.unrequestedCancelTimer = undefined;
    }
    const abort = this.unrequestedCancelAbort;
    this.unrequestedCancelAbort = undefined;
    abort?.();
  }
}
