/**
 * sessionCustomAcpGuards — 自定义 ACP 会话生命周期与切换的集中式守卫与字段投影辅助。
 *
 * 集中承载 `sessionLifecycleOpsCoordinator` / `sessionRuntimeLifecycle` /
 * `sessionPromptCoordinator` / `sessionSwitchCoordinator` 共用的校验、信任闸与
 * `SessionMeta` 字段同步逻辑，消除跨协调器重复分支并保持单一语义真源。
 */

import {
  CUSTOM_ACP_CHAT_ONLY_CWD,
  customAcpDisplayLabel,
  type AdminCustomAcpProfile,
} from '@shared/customAcp';
import { resolveEffectivePromptUsageMode } from '@shared/customAcpCatalog';
import { sanitizeDshPresetForContext } from '@shared/dshPresets';
import { isCustomAcpEngine } from '@shared/engines';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { inheritPermissionMode } from '@shared/permissionModes';
import type { SessionCreateRequest } from '@shared/ipc';
import {
  ENGINE_LABELS,
  type AppSettings,
  type EngineId,
  type EngineSwitchOptions,
  type PermissionMode,
  type SessionMeta,
} from '@shared/types';
import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import { L } from '../../i18n';

export type CustomAcpMetaFields = Pick<
  SessionMeta,
  'customAcpEngineId' | 'customAcpEngineLabel' | 'customAcpEngineIcon' | 'customAcpConfigRevision'
>;

export function buildCustomAcpMetaFields(profile: AdminCustomAcpProfile | undefined): Partial<SessionMeta> {
  if (!profile) return {};
  return {
    customAcpEngineId: profile.id,
    customAcpEngineLabel: profile.label,
    ...(profile.icon ? { customAcpEngineIcon: profile.icon } : {}),
    customAcpConfigRevision: profile.configRevision,
  };
}

export function copyCustomAcpMetaFields(src: SessionMeta): Partial<SessionMeta> {
  if (!isCustomAcpEngine(src.engine)) return {};
  return {
    ...(src.customAcpEngineId ? { customAcpEngineId: src.customAcpEngineId } : {}),
    ...(src.customAcpEngineLabel ? { customAcpEngineLabel: src.customAcpEngineLabel } : {}),
    ...(src.customAcpEngineIcon ? { customAcpEngineIcon: src.customAcpEngineIcon } : {}),
    ...(src.customAcpConfigRevision !== undefined ? { customAcpConfigRevision: src.customAcpConfigRevision } : {}),
  };
}

export function copyNativeForkUsageBaseline(
  src: SessionMeta,
  native: { engineSessionId: string } | null,
): Partial<SessionMeta> {
  if (!native?.engineSessionId || !src.customAcpPromptUsageBaseline) return {};
  const profileId = src.customAcpEngineId?.trim();
  let profile: AdminCustomAcpProfile | undefined;
  try {
    profile = customAcpProfileStore.getProfile(profileId);
  } catch {
    // 无 Electron userData 的纯单测环境回落目录预设解析
    profile = undefined;
  }
  const effectiveMode = resolveEffectivePromptUsageMode(profile, undefined, profileId);
  const baselineMode = src.customAcpPromptUsageBaselineMode;
  if (effectiveMode !== 'cumulative') return {};
  if (baselineMode !== 'cumulative' && baselineMode !== undefined) return {};
  return {
    customAcpPromptUsageBaseline: { ...src.customAcpPromptUsageBaseline },
    customAcpPromptUsageBaselineMode: 'cumulative',
  };
}

/** 创建会话前的自定义 ACP 守卫（禁赛马 / 禁 XAgent / 禁 Worktree / 校验配置处于 active）。 */
export function resolveCustomAcpProfileForCreate(req: SessionCreateRequest): AdminCustomAcpProfile | undefined {
  if (!isCustomAcpEngine(req.engine)) return undefined;
  if (isHiddenDerivedSession(req)) {
    throw new Error(
      L(
        '自定义 ACP 引擎暂不支持赛马或跨引擎子代理。',
        'Custom ACP engines are not supported for Race or cross-engine subagents.',
      ),
    );
  }
  if (req.worktree?.mode === 'new') {
    throw new Error(
      L(
        '自定义 ACP 引擎暂不支持 Worktree 隔离创建。',
        'Custom ACP engines do not support Worktree isolation yet.',
      ),
    );
  }
  const profileId = req.customAcpEngineId?.trim();
  const targetState = customAcpProfileStore.getTargetState(profileId);
  if (targetState !== 'active' || !profileId) {
    throw new Error(
      targetState === 'disabled'
        ? L('该自定义 ACP 引擎已在设置中停用。', 'This custom ACP profile is disabled in Settings.')
        : targetState === 'needs-rebind'
          ? L(
              '数据目录迁移后，请先在设置 → 自定义 ACP 重新确认该引擎路径。',
              'Re-confirm this custom ACP executable path in Settings → Custom ACP after migration.',
            )
          : L('自定义 ACP 引擎配置不存在或已删除。', 'Custom ACP profile does not exist or was deleted.'),
    );
  }
  return customAcpProfileStore.getProfile(profileId);
}

/** 启动或续发消息前的自定义 ACP 只读与状态守卫（P0-1：活会话第 2+ 轮放行）。 */
export function assertCustomAcpReadyForRuntime(meta: SessionMeta, hasLiveAdapter: boolean): void {
  if (!isCustomAcpEngine(meta.engine)) return;
  const targetState = customAcpProfileStore.getTargetState(meta.customAcpEngineId);
  if (targetState === 'deleted') {
    throw new Error(
      L(
        '该自定义 ACP 引擎配置已被删除，会话保持只读；可切引擎或分支后继续。',
        'This custom ACP profile has been deleted; session remains read-only — switch engine or fork to continue.',
      ),
    );
  }
  if (targetState === 'disabled') {
    throw new Error(
      L(
        '该自定义 ACP 引擎已在设置中停用；请重新启用，或切引擎继续。',
        'This custom ACP profile is disabled in Settings; re-enable it or switch engine to continue.',
      ),
    );
  }
  if (targetState === 'needs-rebind') {
    throw new Error(
      L(
        '数据目录迁移后，请在设置 → 自定义 ACP 重新确认该引擎可执行文件路径。',
        'Re-confirm this custom ACP executable path in Settings → Custom ACP after data directory migration.',
      ),
    );
  }
  if (meta.acpResumable === false && Boolean(meta.engineSessionId) && !hasLiveAdapter) {
    throw new Error(
      L(
        '该自定义 ACP CLI 不支持跨重启恢复会话，历史记录保持只读；请分支或新建会话继续。',
        'This custom ACP CLI does not support resuming across restarts; history remains read-only — fork or start a new session to continue.',
      ),
    );
  }
}

/** 启动期统一信任闸（内置引擎遵循 workspaceAutoTrust；自定义 ACP 永不自动信任且纯聊天归一 `<chat-only>`）。 */
export async function ensureSessionStartTrust(params: {
  meta: SessionMeta;
  isScratchChatDir: boolean;
  workspaceAutoTrust: boolean;
  isTrusted: (engine: EngineId, cwd: string, profileId?: string) => Promise<{ trusted: boolean }>;
  confirm: (engine: EngineId, cwd: string, profileId?: string) => Promise<unknown>;
  createUntrustedError: (engine: EngineId, cwd: string, profileId?: string) => Error;
}): Promise<void> {
  const { meta, isScratchChatDir, workspaceAutoTrust, isTrusted, confirm, createUntrustedError } = params;
  if (isCustomAcpEngine(meta.engine)) {
    const trustCwd = !meta.cwd || isScratchChatDir ? CUSTOM_ACP_CHAT_ONLY_CWD : meta.cwd;
    const profileId = meta.customAcpEngineId;
    if (!(await isTrusted(meta.engine, trustCwd, profileId)).trusted) {
      throw createUntrustedError(meta.engine, trustCwd, profileId);
    }
    return;
  }
  if (!meta.cwd || isScratchChatDir) return;
  if ((await isTrusted(meta.engine, meta.cwd)).trusted) return;
  if (workspaceAutoTrust) await confirm(meta.engine, meta.cwd);
  else throw createUntrustedError(meta.engine, meta.cwd);
}

/** 创建期统一信任闸（包含自定义 ACP 纯聊天强制检查与禁止 workspaceAutoTrust 放行）。 */
export async function ensureCreateSessionTrust(params: {
  engine: EngineId;
  cwd: string;
  extraRoots: readonly string[];
  xagentCrossEngineWork: boolean;
  workspaceAutoTrust: boolean;
  profileId?: string;
  isTrusted: (engine: EngineId, cwd: string, profileId?: string) => Promise<{ trusted: boolean; source?: string }>;
  confirm: (engine: EngineId, cwd: string, profileId?: string) => Promise<unknown>;
  createUntrustedError: (engine: EngineId, cwd: string, profileId?: string) => Error;
}): Promise<string[]> {
  const {
    engine,
    cwd,
    extraRoots,
    xagentCrossEngineWork,
    workspaceAutoTrust,
    profileId,
    isTrusted,
    confirm,
    createUntrustedError,
  } = params;
  const customAcp = isCustomAcpEngine(engine);
  const candidates = cwd ? [cwd, ...extraRoots] : customAcp ? [CUSTOM_ACP_CHAT_ONLY_CWD] : [];
  const pendingStoreConfirmRoots: string[] = [];
  for (const root of candidates) {
    const trustCheck = customAcp ? await isTrusted(engine, root, profileId) : await isTrusted(engine, root);
    if (!trustCheck.trusted) {
      if (!customAcp && workspaceAutoTrust) await confirm(engine, root);
      else throw createUntrustedError(engine, root, profileId);
    } else if (xagentCrossEngineWork && trustCheck.source === 'store') {
      pendingStoreConfirmRoots.push(root);
    }
  }
  return pendingStoreConfirmRoots;
}

/** 计算创建期初始 model/effort/status（已过信任闸的自定义 ACP 冷启拉取模型与档位，优先取用户显式传入 → Profile 自定义默认 → 空值由 CLI 决定）。 */
export function resolveCreateSessionInitialState(
  engine: EngineId,
  modelId: string,
  effort: string | undefined,
  customAcpProfile?: Pick<AdminCustomAcpProfile, 'defaultModel' | 'defaultEffort'>,
): { modelId: string; effort: string | undefined; status: 'idle' | 'starting'; skipColdStart: boolean } {
  if (isCustomAcpEngine(engine)) {
    const resolvedModel = modelId.trim() || customAcpProfile?.defaultModel?.trim() || '';
    const resolvedEffort = effort?.trim() || customAcpProfile?.defaultEffort?.trim() || undefined;
    return { modelId: resolvedModel, effort: resolvedEffort, status: 'starting', skipColdStart: false };
  }
  return { modelId, effort, status: 'starting', skipColdStart: false };
}

/** 计算切引擎目标（支持自定义 ACP 同引擎 A → B 切换并清空模型/思考深度）。 */
export function resolveSessionSwitchTarget(params: {
  srcMeta: SessionMeta;
  engine: EngineId;
  settings: AppSettings;
  supportsAgentPreset: boolean;
  opts?: EngineSwitchOptions;
}): {
  engineChanged: boolean;
  targetModel: string;
  targetEffort: string | undefined;
  targetPreset: string | undefined;
  targetPermissionMode: PermissionMode;
} {
  const { srcMeta, engine, settings, supportsAgentPreset, opts } = params;
  const engineChanged = isEngineOrCustomAcpTargetChanged(srcMeta, engine, opts);
  const defaults = settings.engineDefaults?.[engine];
  const defaultsModel = opts?.modelId || (defaults?.modelId ?? '');
  const defaultsEffort = opts?.effort !== undefined ? opts.effort || undefined : defaults?.effort || undefined;
  const allowChatPreset = srcMeta.chatMode === 'chat';
  const rawPreset = !supportsAgentPreset
    ? undefined
    : opts?.agentPreset || (engineChanged ? defaults?.agentPreset || undefined : srcMeta.agentPreset) || undefined;
  const targetPreset = sanitizeDshPresetForContext(rawPreset, allowChatPreset);
  const customAcp = isCustomAcpEngine(engine);
  const targetAcpProfile = customAcp
    ? customAcpProfileStore.getProfile(opts?.customAcpEngineId?.trim() || (isCustomAcpEngine(srcMeta.engine) ? srcMeta.customAcpEngineId : undefined))
    : undefined;
  return {
    engineChanged,
    targetModel: customAcp
      ? (opts?.modelId?.trim() || targetAcpProfile?.defaultModel?.trim() || '')
      : opts?.modelId || (engineChanged ? defaultsModel : srcMeta.modelId),
    targetEffort: customAcp
      ? (opts?.effort !== undefined
          ? opts.effort || undefined
          : targetAcpProfile?.defaultEffort?.trim() || undefined)
      : opts?.effort !== undefined
        ? opts.effort || undefined
        : engineChanged
          ? defaultsEffort
          : srcMeta.effort,
    targetPreset,
    targetPermissionMode: inheritPermissionMode(srcMeta.engine, srcMeta.permissionMode, engine, settings.defaultPermissionMode),
  };
}

/** 非可恢复的自定义 ACP 活会话豁免空闲驱逐（P1-4）。 */
export function isLiveNonResumableCustomAcp(meta: SessionMeta): boolean {
  return isCustomAcpEngine(meta.engine) && meta.acpResumable === false && Boolean(meta.engineSessionId);
}

/** 普通 fork 守卫（禁自定义 ACP Sidechat）。 */
export function assertCustomAcpForkAllowed(meta: SessionMeta, opts?: { sidechat?: boolean }): void {
  if (opts?.sidechat && isCustomAcpEngine(meta.engine)) {
    throw new Error(
      L(
        '自定义 ACP 引擎暂不支持只读分支（Sidechat）。',
        'Custom ACP engines do not support read-only Sidechat branches yet.',
      ),
    );
  }
}

/** 切引擎预检/执行前的自定义 ACP 守卫（禁 Worktree 切入，返回校验通过的目标 profile）。 */
export function resolveCustomAcpSwitchTarget(
  srcMeta: SessionMeta,
  targetEngine: EngineId,
  opts?: EngineSwitchOptions,
  requireActiveProfile = true,
): AdminCustomAcpProfile | undefined {
  if (!isCustomAcpEngine(targetEngine)) return undefined;
  if (srcMeta.worktree) {
    throw new Error(
      L(
        '隔离 Worktree 会话暂不支持切换到自定义 ACP 引擎。',
        'Isolated Worktree sessions cannot switch to custom ACP engines yet.',
      ),
    );
  }
  if (!requireActiveProfile) return undefined;
  const targetProfileId =
    opts?.customAcpEngineId?.trim() || (isCustomAcpEngine(srcMeta.engine) ? srcMeta.customAcpEngineId : undefined);
  if (!targetProfileId || customAcpProfileStore.getTargetState(targetProfileId) !== 'active') {
    throw new Error(L('目标自定义 ACP 引擎不可用或已停用。', 'Target custom ACP profile is unavailable or disabled.'));
  }
  return customAcpProfileStore.getProfile(targetProfileId);
}

/** 判断切引擎是否触发引擎或自定义 ACP profile 变更（含同引擎 A → B profile 切换）。 */
export function isEngineOrCustomAcpTargetChanged(
  srcMeta: SessionMeta,
  targetEngine: EngineId,
  opts?: EngineSwitchOptions,
): boolean {
  if (targetEngine !== srcMeta.engine) return true;
  if (!isCustomAcpEngine(targetEngine)) return false;
  const nextId = opts?.customAcpEngineId?.trim();
  return Boolean(nextId && nextId !== (srcMeta.customAcpEngineId ?? ''));
}

/** 空会话原地切引擎时同步或清理自定义 ACP 元数据，返回需要广播的 patch（无变化返回 undefined）。 */
export function syncCustomAcpMetaOnInPlaceSwitch(
  meta: SessionMeta,
  targetEngine: EngineId,
  opts?: EngineSwitchOptions,
): Partial<SessionMeta> | undefined {
  if (isCustomAcpEngine(targetEngine)) {
    const profile = resolveCustomAcpSwitchTarget(meta, targetEngine, opts, true);
    if (!profile) {
      throw new Error(L('目标自定义 ACP 引擎不可用或已停用。', 'Target custom ACP profile is unavailable or disabled.'));
    }
    meta.customAcpEngineId = profile.id;
    meta.customAcpEngineLabel = profile.label;
    meta.customAcpEngineIcon = profile.icon;
    meta.customAcpConfigRevision = profile.configRevision;
    delete meta.customAcpConfigFingerprint;
    delete meta.acpResumable;
    delete meta.customAcpPromptUsageBaseline;
    delete meta.customAcpPromptUsageBaselineMode;
    return {
      customAcpEngineId: profile.id,
      customAcpEngineLabel: profile.label,
      customAcpEngineIcon: profile.icon,
      customAcpConfigRevision: profile.configRevision,
      acpResumable: undefined,
      customAcpPromptUsageBaseline: undefined,
      customAcpPromptUsageBaselineMode: undefined,
    };
  }
  const hadCustomAcpFields =
    meta.customAcpEngineId !== undefined ||
    meta.customAcpEngineLabel !== undefined ||
    meta.customAcpEngineIcon !== undefined ||
    meta.customAcpConfigRevision !== undefined ||
    meta.customAcpConfigFingerprint !== undefined ||
    meta.acpResumable !== undefined ||
    meta.customAcpPromptUsageBaseline !== undefined ||
    meta.customAcpPromptUsageBaselineMode !== undefined;
  if (!hadCustomAcpFields) return undefined;
  delete meta.customAcpEngineId;
  delete meta.customAcpEngineLabel;
  delete meta.customAcpEngineIcon;
  delete meta.customAcpConfigRevision;
  delete meta.customAcpConfigFingerprint;
  delete meta.acpResumable;
  delete meta.customAcpPromptUsageBaseline;
  delete meta.customAcpPromptUsageBaselineMode;
  return {
    customAcpEngineId: undefined,
    customAcpEngineLabel: undefined,
    customAcpEngineIcon: undefined,
    customAcpConfigRevision: undefined,
    acpResumable: undefined,
    customAcpPromptUsageBaseline: undefined,
    customAcpPromptUsageBaselineMode: undefined,
  };
}

/** 解析切引擎分隔卡两端的展示名（自定义 ACP 显示 profile 名称）。 */
export function resolveEngineSwitchLabels(
  srcMeta: SessionMeta,
  targetEngine: EngineId,
  targetProfile?: AdminCustomAcpProfile,
): { fromLabel: string; toLabel: string } {
  const fromLabel = customAcpDisplayLabel(
    srcMeta.engine,
    srcMeta.customAcpEngineId,
    customAcpProfileStore.getPublicProfiles(),
    srcMeta.customAcpEngineLabel,
  );
  const toLabel = targetProfile ? targetProfile.label : ENGINE_LABELS[targetEngine];
  return { fromLabel, toLabel };
}
