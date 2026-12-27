/**
 * useRaceAuditRolePresetController — 审计角色预设增删改与恢复默认共享控制器（R7-P 纯净，零平台依赖）。
 *
 * 纪律：
 *  - 内置预设支持直接编辑文案覆写与模型绑定；「恢复默认」**仅清除文案覆写**，保留模型绑定；
 *  - 自定义预设上限 `MAX_CUSTOM_AUDIT_ROLE_PRESETS`（20 条），提示词上限 `MAX_AUDIT_ROLE_PROMPT_CHARS`（4000 字）；
 *  - 删除自定义预设时通过 `onCommit({ deleteAuditRolePresetIds: [id] })` 交给主进程原子摘除 default/remembered 引用。
 */

import { useCallback, useMemo, useState } from 'react';
import {
  BUILTIN_AUDIT_ROLE_PRESET_MAP,
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  MAX_CUSTOM_AUDIT_ROLE_PRESETS,
  resetBuiltinAuditRolePresetCopy,
  resolveEffectiveAuditRolePresets,
  type AuditLang,
  type RaceAuditRolePreset,
  type ResolvedAuditRolePreset,
} from '@shared/raceAuditRoles';
import type { EngineId } from '@shared/types';

export interface AuditRolePresetDraft {
  id: string;
  isNew: boolean;
  builtin: boolean;
  name: string;
  description: string;
  focusPrompt: string;
  defaultEngine?: EngineId;
  defaultModelId: string;
  defaultEffort: string;
}

export interface AuditRolePresetCommitPatch {
  auditRolePresets?: RaceAuditRolePreset[];
  deleteAuditRolePresetIds?: string[];
}

export interface UseRaceAuditRolePresetControllerOptions {
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
  idFactory?: () => string;
}

function defaultIdFactory(): string {
  return `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function buildAuditRolePresetDraft(preset: ResolvedAuditRolePreset): AuditRolePresetDraft {
  return {
    id: preset.id,
    isNew: false,
    builtin: preset.builtin,
    name: preset.name,
    description: preset.description,
    focusPrompt: preset.focusPrompt,
    ...(preset.defaultEngine ? { defaultEngine: preset.defaultEngine } : {}),
    defaultModelId: preset.defaultModelId ?? '',
    defaultEffort: preset.defaultEffort ?? '',
  };
}

export function createEmptyCustomPresetDraft(id: string): AuditRolePresetDraft {
  return {
    id,
    isNew: true,
    builtin: false,
    name: '',
    description: '',
    focusPrompt: '',
    defaultModelId: '',
    defaultEffort: '',
  };
}

export function toPersistedAuditRolePreset(
  draft: AuditRolePresetDraft,
  lang: AuditLang,
): RaceAuditRolePreset {
  const name = draft.name.trim().slice(0, MAX_AUDIT_ROLE_NAME_CHARS);
  const description = draft.description.trim().slice(0, MAX_AUDIT_ROLE_DESC_CHARS);
  const focusPrompt = draft.focusPrompt.trim().slice(0, MAX_AUDIT_ROLE_PROMPT_CHARS);
  const model: Pick<RaceAuditRolePreset, 'defaultEngine' | 'defaultModelId' | 'defaultEffort'> =
    draft.defaultEngine
      ? {
          defaultEngine: draft.defaultEngine,
          ...(draft.defaultModelId.trim() ? { defaultModelId: draft.defaultModelId.trim().slice(0, 200) } : {}),
          ...(draft.defaultEffort.trim() ? { defaultEffort: draft.defaultEffort.trim().slice(0, 64) } : {}),
        }
      : {};

  const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(draft.id);
  if (builtin) {
    return {
      id: draft.id,
      builtin: true,
      ...(name && name !== builtin.name[lang] ? { name } : {}),
      ...(description && description !== builtin.description[lang] ? { description } : {}),
      ...(focusPrompt && focusPrompt !== builtin.focusPrompt[lang] ? { focusPrompt } : {}),
      ...model,
    };
  }

  return {
    id: draft.id,
    name,
    ...(description ? { description } : {}),
    focusPrompt,
    ...model,
  };
}

export function useRaceAuditRolePresetController({
  rawPresets,
  lang,
  onCommit,
  idFactory = defaultIdFactory,
}: UseRaceAuditRolePresetControllerOptions) {
  const presets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawPresets, lang),
    [rawPresets, lang],
  );
  const customCount = useMemo(() => presets.filter((p) => !p.builtin).length, [presets]);
  const canCreate = customCount < MAX_CUSTOM_AUDIT_ROLE_PRESETS;

  const [selectedId, setSelectedId] = useState<string>(() => presets[0]?.id ?? 'builtin:general');
  const [draft, setDraft] = useState<AuditRolePresetDraft>(() =>
    presets[0] ? buildAuditRolePresetDraft(presets[0]) : createEmptyCustomPresetDraft(idFactory()),
  );

  const selectedPreset = useMemo(
    () => (draft.isNew ? undefined : presets.find((p) => p.id === selectedId)),
    [draft.isNew, presets, selectedId],
  );

  const selectPreset = useCallback(
    (id: string) => {
      const target = presets.find((p) => p.id === id);
      if (!target) return;
      setSelectedId(target.id);
      setDraft(buildAuditRolePresetDraft(target));
    },
    [presets],
  );

  const startCreate = useCallback(() => {
    if (!canCreate) return false;
    const id = idFactory();
    setSelectedId(id);
    setDraft(createEmptyCustomPresetDraft(id));
    return true;
  }, [canCreate, idFactory]);

  const patchDraft = useCallback((patch: Partial<Omit<AuditRolePresetDraft, 'id' | 'isNew' | 'builtin'>>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const canSave = draft.name.trim().length > 0 && draft.focusPrompt.trim().length > 0;

  const isDirty = useMemo(() => {
    if (draft.isNew) {
      return Boolean(draft.name.trim() || draft.description.trim() || draft.focusPrompt.trim() || draft.defaultEngine);
    }
    if (!selectedPreset) return false;
    return (
      draft.name.trim() !== selectedPreset.name ||
      draft.description.trim() !== selectedPreset.description ||
      draft.focusPrompt.trim() !== selectedPreset.focusPrompt ||
      (draft.defaultEngine ?? '') !== (selectedPreset.defaultEngine ?? '') ||
      draft.defaultModelId.trim() !== (selectedPreset.defaultModelId ?? '') ||
      draft.defaultEffort.trim() !== (selectedPreset.defaultEffort ?? '')
    );
  }, [draft, selectedPreset]);

  const save = useCallback((): boolean => {
    if (!canSave) return false;
    if (draft.isNew && !canCreate) return false;
    const entry = toPersistedAuditRolePreset(draft, lang);
    onCommit({ auditRolePresets: [entry] });
    setSelectedId(entry.id);
    setDraft((prev) => ({
      ...prev,
      isNew: false,
      name: prev.name.trim(),
      description: prev.description.trim(),
      focusPrompt: prev.focusPrompt.trim(),
      defaultModelId: prev.defaultModelId.trim(),
      defaultEffort: prev.defaultEffort.trim(),
    }));
    return true;
  }, [canCreate, canSave, draft, lang, onCommit]);

  /** 恢复默认：仅清除内置预设文案覆写，完整保留用户配置的模型绑定。 */
  const resetCopy = useCallback(
    (id?: string): boolean => {
      const targetId = id ?? draft.id;
      const builtin = BUILTIN_AUDIT_ROLE_PRESET_MAP.get(targetId);
      if (!builtin) return false;
      const existing = (rawPresets ?? []).find((p) => p.id === targetId);
      const base: RaceAuditRolePreset = existing ?? { id: targetId, builtin: true };
      const cleared = resetBuiltinAuditRolePresetCopy(base);
      onCommit({ auditRolePresets: [cleared] });
      if (draft.id === targetId) {
        setDraft((prev) => ({
          ...prev,
          name: builtin.name[lang],
          description: builtin.description[lang],
          focusPrompt: builtin.focusPrompt[lang],
        }));
      }
      return true;
    },
    [draft.id, lang, onCommit, rawPresets],
  );

  const deleteCustom = useCallback(
    (id?: string): boolean => {
      const targetId = id ?? draft.id;
      if (BUILTIN_AUDIT_ROLE_PRESET_MAP.has(targetId)) return false;
      if (draft.isNew && draft.id === targetId) {
        const fallback = presets[0];
        if (fallback) {
          setSelectedId(fallback.id);
          setDraft(buildAuditRolePresetDraft(fallback));
        }
        return true;
      }
      onCommit({ deleteAuditRolePresetIds: [targetId] });
      const fallback = presets.find((p) => p.id !== targetId) ?? presets[0];
      if (fallback) {
        setSelectedId(fallback.id);
        setDraft(buildAuditRolePresetDraft(fallback));
      }
      return true;
    },
    [draft.id, draft.isNew, onCommit, presets],
  );

  return {
    presets,
    customCount,
    maxCustom: MAX_CUSTOM_AUDIT_ROLE_PRESETS,
    canCreate,
    selectedId,
    selectedPreset,
    draft,
    canSave,
    isDirty,
    selectPreset,
    startCreate,
    patchDraft,
    save,
    resetCopy,
    deleteCustom,
  };
}
