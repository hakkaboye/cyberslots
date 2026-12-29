import { resolveEffectivePromptUsageMode } from '@shared/customAcpCatalog';
import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';

import { customAcpProfileStore } from '../../config/customAcpProfileStore';

import {
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  resolveProtocolProfile,
  type ProtocolProfile,
} from '../ir';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * 通用自定义 ACP 引擎协议档单源（插件与 CustomAcpAdapter 共用）。
 */
export const DEFAULT_ACP_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createAuthoritativeKernelModes(),
  background: {
    keyed: false,
    pendingChannel: false,
    pendingTtlMs: 0,
    retiredMax: 64,
    underflowPolicy: 'ignore',
    survivableAcrossTurnKinds: [],
    scenarioLifecycle: 'unsupported',
  },
  turnSettlement: {
    quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.acp,
    supportsSpontaneousTurns: false,
    spontaneousStopReason: 'end_turn',
    continuationFlagMode: 'none',
    supportsNoOpReplayGuard: false,
    spontaneousShowStats: false,
    keepDurationKey: true,
  },
  usage: {
    accountingSource: 'result-only',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: false,
    allowApproxFallback: false,
    contextResetOnCompaction: false,
    timing: { main: 'none', subagent: 'none' },
  },
  compaction: {
    mode: 'prompt-command',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: false,
    requiresProjectionRefreshAfter: false,
    emitsCard: false,
  },
  retry: {
    ownership: 'client-chain',
    maxEngineAttempts: 0,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: false,
    noticeMode: 'none',
    settleOpenOnTurnEnd: false,
  },
  question: {
    authority: 'tool-lifecycle',
    flow: 'unsupported',
    settleOpenOnTurnEnd: true,
    supportsBackNavigation: false,
    defaultSkipOptionId: null,
    emitResolvedOnSettleOpen: true,
    clearFlowsOnSettleOpen: true,
  },
  subagentCard: {
    cardMode: 'snapshot',
    closeDebounceMs: 0,
    splitCardsSupported: false,
    supportsCards: false,
  },
  steer: {
    ackMode: 'unsupported',
    turnTopology: 'in-turn',
    cancelSupported: false,
    boundarySignalKind: 'none',
    handoffTimeoutMs: 4_000,
  },
});

export const ACP_PLUGIN: MainEnginePlugin<'acp'> = {
  id: 'acp',
  tier: ENGINE_TIER.acp,
  capability: ENGINE_CAPABILITIES.acp,
  certification: ENGINE_CERTIFIED_VERSIONS.acp,
  protocolProfile: DEFAULT_ACP_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'per-session', idleTtlMs: 10 * 60_000, restartCost: 2 },
  builtinMcpTransport: 'none',
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  probeCustomAcp: async (profileId, mode, cwd) => {
    const { probeCustomAcpProfile } = await import('../acp-custom/probeCustomAcp');
    return probeCustomAcpProfile(profileId, mode, { cwd });
  },
  discoverCustomAcp: async () => {
    const { discoverLocalCustomAcp } = await import('../acp-custom/discoverCustomAcp');
    return discoverLocalCustomAcp();
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, effectiveResumeSessionId, quietResumeFallback, readOnly } = ctx;
    const profileId = meta.customAcpEngineId?.trim();
    if (!profileId) {
      throw new Error('Custom ACP session is missing customAcpEngineId');
    }
    const profile = customAcpProfileStore.getProfile(profileId);
    const effectiveUsageMode = resolveEffectivePromptUsageMode(profile, undefined, profileId);
    const baselineMode = meta.customAcpPromptUsageBaselineMode;
    const initialPromptUsageBaseline =
      effectiveUsageMode === 'cumulative' && (baselineMode === 'cumulative' || baselineMode === undefined)
        ? meta.customAcpPromptUsageBaseline
        : undefined;
    const hasPersistedPromptUsageBaseline =
      meta.customAcpPromptUsageBaseline !== undefined || meta.customAcpPromptUsageBaselineMode !== undefined;
    const { CustomAcpAdapter } = await import('../acp-custom/CustomAcpAdapter');
    // 安全红线：Phase 1 禁用自定义 ACP 的 runtimeWire 录制，避免泄露用户自定义 CLI 原始流量与敏感环境输出。
    return new CustomAcpAdapter(
      {
        sessionId: meta.id,
        profileId,
        cwd: meta.cwd,
        permissionMode: meta.permissionMode,
        initialModel: meta.modelId || undefined,
        initialEffort: meta.effort || undefined,
        initialPromptUsageBaseline,
        hasPersistedPromptUsageBaseline,
        promptUsageMode: effectiveUsageMode,
        initialPlanMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        expectedConfigFingerprint: meta.customAcpConfigFingerprint,
        quietResumeFallback,
        unattended: sessionPolicyFor(meta).unattended,
        readOnly,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        protocolProfile: resolveProtocolProfile(ACP_PLUGIN.protocolProfile),
      },
      sink,
    );
  },
};
