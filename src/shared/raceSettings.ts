import { engineSupportsAgentPreset } from './engineCapabilities';
import {
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  applyDeleteAuditRolePresets,
  isBuiltinAuditPresetId,
  sanitizeAuditRolePresets,
  sanitizeAuditorPresetIds,
  type RaceAuditRolePreset,
} from './raceAuditRoles';
import {
  RACE_ADOPT_STRATEGIES,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_RACER_ADOPT_STRATEGIES,
  RACE_ROLES,
  type RaceAdoptStrategy,
  type RaceMaxRepairRounds,
  type RacePreJudgeMode,
  type RaceRacerAdoptStrategy,
  type RaceRole,
} from './race';
import { LEGACY_ENGINE_ID_OMP_RPC, normalizeEngineId, type RaceRoleDefaultSetting, type RaceSettings } from './types';

export const RACE_DEFAULT_ROLES: readonly RaceRole[] = [...RACE_ROLES, 'preJudge'];
export const RACE_PRE_JUDGE_MODES: readonly RacePreJudgeMode[] = ['off', 'suggest', 'auto', 'designate'];
export { RACE_ADOPT_STRATEGIES, RACE_RACER_ADOPT_STRATEGIES, type RaceRacerAdoptStrategy };
export const RACE_BUILDER_AGENT_PRESETS = ['standard', 'minimal'] as const;
export type RaceBuilderAgentPreset = (typeof RACE_BUILDER_AGENT_PRESETS)[number];

/** 归一赛马角色默认 agentPreset：仅 builder 且引擎支持 preset 时保留合法枚举，其余一律清零。 */
export function sanitizeRaceRoleAgentPreset(
  role: string,
  engine: string | undefined,
  raw: unknown,
): RaceBuilderAgentPreset | undefined {
  if (role !== 'builder' || !engineSupportsAgentPreset(engine)) return undefined;
  if (raw === 'minimal') return 'minimal';
  if (raw === 'standard') return 'standard';
  return undefined;
}

export interface SanitizePersistedRaceRolesHooks {
  onInvalidRole?: (role: string) => void;
  onLegacyMigrated?: (role: string) => void;
  onUnknownEngine?: (role: string, rawEngine: string, fallback: RaceRoleDefaultSetting['engine']) => void;
}

/** 落盘/迁移期赛马角色表消毒（legacy 引擎 id 归一、未知引擎回退、builder preset 白名单）。 */
export function sanitizePersistedRaceRoles(
  rawRoles: unknown,
  defaultRoles: Readonly<Record<string, RaceRoleDefaultSetting>>,
  defaultFallbackEngine: RaceRoleDefaultSetting['engine'],
  hooks?: SanitizePersistedRaceRolesHooks,
): Record<string, RaceRoleDefaultSetting> {
  const out: Record<string, RaceRoleDefaultSetting> = {};
  if (!isRecord(rawRoles)) return out;
  for (const [role, raw] of Object.entries(rawRoles)) {
    if (!isRecord(raw)) {
      hooks?.onInvalidRole?.(role);
      continue;
    }
    const fallback = defaultRoles[role]?.engine ?? defaultFallbackEngine;
    const normalized = normalizeEngineId(raw.engine);
    let engine: RaceRoleDefaultSetting['engine'];
    let engineFellBack = false;
    if (normalized) {
      engine = normalized;
      if (raw.engine === LEGACY_ENGINE_ID_OMP_RPC) hooks?.onLegacyMigrated?.(role);
    } else {
      engine = fallback;
      engineFellBack = true;
      hooks?.onUnknownEngine?.(role, typeof raw.engine === 'string' ? raw.engine : typeof raw.engine, fallback);
    }
    const agentPreset = sanitizeRaceRoleAgentPreset(role, engine, raw.agentPreset);
    out[role] = {
      engine,
      // 引擎已回退时旧 slug 在目标引擎目录里不存在：与 sessions 迁移同口径清空，
      // 否则 codex 会带 gemini-* 启动并报 modelNotFound。
      modelId: engineFellBack ? '' : typeof raw.modelId === 'string' ? raw.modelId : '',
      ...(engineFellBack ? {} : typeof raw.effort === 'string' ? { effort: raw.effort } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    };
  }
  return out;
}

export interface RaceRoleDefaultPatch {
  engine?: RaceRoleDefaultSetting['engine'];
  modelId?: string;
  effort?: string;
  agentPreset?: string | null;
}

export const RACE_DESKTOP_BOOLEAN_FLAGS = [
  'worktreeIsolation',
  'diffReview',
  'raceReport',
  'snapshotReplay',
  'diffArena',
  'roleLibrary',
  'resumeTimeline',
] as const;
export type RaceDesktopBooleanFlag = (typeof RACE_DESKTOP_BOOLEAN_FLAGS)[number];

export interface RaceSettingsPatch {
  enableRacerC?: boolean;
  defaultPreJudgeMode?: RacePreJudgeMode;
  defaultDesignateStrategy?: RaceAdoptStrategy | null;
  defaultMaxRepairRounds?: RaceMaxRepairRounds;
  /** 增量合并预设（按 id 覆写/新增）；若需删除自定义预设请传 `deleteAuditRolePresetIds`。 */
  auditRolePresets?: RaceAuditRolePreset[];
  /** 显式删除自定义审计角色预设（原子同步摘除 default/remembered 引用）。 */
  deleteAuditRolePresetIds?: string[];
  defaultAuditorPresetIds?: string[];
  rememberedAuditorPresetIds?: string[] | null;
  roles?: Partial<Record<RaceRole, RaceRoleDefaultPatch>>;
  worktreeIsolation?: boolean;
  diffReview?: boolean;
  raceReport?: boolean;
  snapshotReplay?: boolean;
  diffArena?: boolean;
  roleLibrary?: boolean;
  resumeTimeline?: boolean;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeRoleString(
  target: RaceRoleDefaultSetting,
  field: 'modelId' | 'effort',
  value: unknown,
  max: number,
): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  target[field] = value.trim().slice(0, max);
  return true;
}

export function mergeRaceSettingsPatch(current: RaceSettings, raw: unknown): RaceSettings | null {
  if (!isRecord(raw)) return null;
  const next: RaceSettings = { ...current, roles: { ...current.roles } };

  if (raw.enableRacerC !== undefined) {
    if (typeof raw.enableRacerC !== 'boolean') return null;
    next.enableRacerC = raw.enableRacerC;
  }
  if (raw.defaultPreJudgeMode !== undefined) {
    if (!RACE_PRE_JUDGE_MODES.includes(raw.defaultPreJudgeMode as RacePreJudgeMode)) return null;
    next.defaultPreJudgeMode = raw.defaultPreJudgeMode as RacePreJudgeMode;
  }
  if (raw.defaultDesignateStrategy !== undefined) {
    if (raw.defaultDesignateStrategy === null || raw.defaultDesignateStrategy === '') {
      delete next.defaultDesignateStrategy;
    } else {
      if (!RACE_RACER_ADOPT_STRATEGIES.includes(raw.defaultDesignateStrategy as RaceRacerAdoptStrategy)) return null;
      next.defaultDesignateStrategy = raw.defaultDesignateStrategy as RaceAdoptStrategy;
    }
  }
  if (raw.defaultMaxRepairRounds !== undefined) {
    if (
      typeof raw.defaultMaxRepairRounds !== 'number' ||
      !(RACE_MAX_REPAIR_OPTIONS as readonly number[]).includes(raw.defaultMaxRepairRounds)
    ) {
      return null;
    }
    next.defaultMaxRepairRounds = raw.defaultMaxRepairRounds as RaceMaxRepairRounds;
  }
  for (const flag of RACE_DESKTOP_BOOLEAN_FLAGS) {
    if (raw[flag] === undefined) continue;
    if (typeof raw[flag] !== 'boolean') return null;
    next[flag] = raw[flag];
  }
  if (raw.auditRolePresets !== undefined) {
    if (!Array.isArray(raw.auditRolePresets)) return null;
    const incoming = sanitizeAuditRolePresets(raw.auditRolePresets);
    if (incoming.length === 0 && raw.auditRolePresets.length > 0) return null;
    const mergedMap = new Map<string, RaceAuditRolePreset>();
    for (const p of next.auditRolePresets ?? []) mergedMap.set(p.id, p);
    for (const p of incoming) mergedMap.set(p.id, p);
    const merged = [...mergedMap.values()];
    const customCount = merged.filter((p) => !isBuiltinAuditPresetId(p.id)).length;
    if (customCount > MAX_CUSTOM_AUDIT_ROLE_PRESETS) return null;
    next.auditRolePresets = merged;
  }
  if (raw.deleteAuditRolePresetIds !== undefined) {
    if (!Array.isArray(raw.deleteAuditRolePresetIds) || raw.deleteAuditRolePresetIds.some((x) => typeof x !== 'string')) {
      return null;
    }
    const deleted = applyDeleteAuditRolePresets(next, raw.deleteAuditRolePresetIds);
    next.auditRolePresets = deleted.auditRolePresets;
    next.defaultAuditorPresetIds = deleted.defaultAuditorPresetIds;
    if (deleted.rememberedAuditorPresetIds?.length) {
      next.rememberedAuditorPresetIds = deleted.rememberedAuditorPresetIds;
    } else {
      delete next.rememberedAuditorPresetIds;
    }
  }
  if (raw.defaultAuditorPresetIds !== undefined) {
    if (!Array.isArray(raw.defaultAuditorPresetIds) || raw.defaultAuditorPresetIds.some((x) => typeof x !== 'string')) {
      return null;
    }
    const sanitized = sanitizeAuditorPresetIds(raw.defaultAuditorPresetIds, next.auditRolePresets, {
      allowDuplicates: false,
      minCount: 1,
      fallbackToGeneral: false,
    });
    if (sanitized.length === 0) return null;
    next.defaultAuditorPresetIds = sanitized;
  } else if (raw.deleteAuditRolePresetIds !== undefined && !next.defaultAuditorPresetIds?.length) {
    next.defaultAuditorPresetIds = [DEFAULT_BUILTIN_AUDIT_PRESET_ID];
  }
  if (raw.rememberedAuditorPresetIds !== undefined) {
    if (raw.rememberedAuditorPresetIds === null) {
      delete next.rememberedAuditorPresetIds;
    } else if (
      !Array.isArray(raw.rememberedAuditorPresetIds) ||
      raw.rememberedAuditorPresetIds.some((x) => typeof x !== 'string')
    ) {
      return null;
    } else {
      const sanitized = sanitizeAuditorPresetIds(raw.rememberedAuditorPresetIds, next.auditRolePresets, {
        allowDuplicates: false,
        minCount: 0,
        fallbackToGeneral: false,
      });
      if (sanitized.length > 0) next.rememberedAuditorPresetIds = sanitized;
      else delete next.rememberedAuditorPresetIds;
    }
  }
  if (raw.roles === undefined) return next;
  if (!isRecord(raw.roles)) return null;
  if (Object.keys(raw.roles).some((role) => !RACE_DEFAULT_ROLES.includes(role as RaceRole))) return null;

  for (const role of RACE_DEFAULT_ROLES) {
    const value = raw.roles[role];
    if (value === undefined) continue;
    if (!isRecord(value)) return null;
    const previous = next.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
    const engine = value.engine === undefined ? previous.engine : normalizeEngineId(value.engine);
    if (!engine) return null;
    const roleNext: RaceRoleDefaultSetting = { ...previous, engine };
    if (!mergeRoleString(roleNext, 'modelId', value.modelId, 200)) return null;
    if (!mergeRoleString(roleNext, 'effort', value.effort, 64)) return null;
    if (value.agentPreset !== undefined) {
      if (value.agentPreset === null || value.agentPreset === '') {
        delete roleNext.agentPreset;
      } else if (typeof value.agentPreset !== 'string') {
        return null;
      } else {
        const trimmed = value.agentPreset.trim();
        if (!(RACE_BUILDER_AGENT_PRESETS as readonly string[]).includes(trimmed)) return null;
        roleNext.agentPreset = trimmed;
      }
    }
    const normalizedPreset = sanitizeRaceRoleAgentPreset(role, engine, roleNext.agentPreset);
    if (normalizedPreset) roleNext.agentPreset = normalizedPreset;
    else delete roleNext.agentPreset;
    next.roles[role] = roleNext;
  }
  return next;
}
