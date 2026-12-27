/**
 * MobileAuditRoleManagerSheet — 手机端审计角色预设管理抽屉（Settings / Fire 共用；中场调参不暴露入口）。
 *
 * 架构与交互：
 *  - 单一 `100dvh` `Sheet`，内部三视图原地切换：`list ↔ edit ↔ prompt-picker`（避免多层 Sheet 叠压）；
 *  - 复用 `useRaceAuditRolePresetController`：内置预设支持直接编辑与「恢复默认」（仅清文案覆写，保留模型绑定）；
 *  - 自定义预设上限 20 条，提示词上限 4000 字，删除走 3s 武装确认；
 *  - 提示词插入复用 `useMobilePromptsStore` + `insertPromptText`（纯内嵌 `prompt-picker` 视图，不嵌套 `PromptPickerSheet`）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, ChevronLeft, ChevronRight, Plus, RotateCcw, Search, Trash2, X } from 'lucide-react';

import {
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  type AuditLang,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { insertPromptText, filterAndSortPrompts } from '@shared/prompts';
import { effortLabel } from '@shared/format';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import {
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useT } from '../../i18n';
import type { EngineInfo, RemoteEngineSettingsCatalog } from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { useMobilePromptsStore } from '../../store/promptsStore';
import { useRemoteStore } from '../../store/remoteStore';
import { EngineIcon } from '../EngineIcon';
import { EnginePickerSheet } from '../EnginePickerSheet';
import { SelectSheet } from '../SelectSheet';
import { Sheet } from '../Sheet';
import { deriveRaceRoleFieldState, type RaceEngineDefaultsMap } from './raceRoleModel';

type ManagerView = 'list' | 'edit' | 'prompt-picker';
type ModelPickerField = 'engine' | 'model' | 'effort' | null;

export interface MobileAuditRoleManagerSheetProps {
  open: boolean;
  onClose: () => void;
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  engineDefaults?: RaceEngineDefaultsMap;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
}

export function MobileAuditRoleManagerSheet({
  open,
  onClose,
  rawPresets,
  lang,
  engines,
  catalog,
  engineDefaults,
  onCommit,
}: MobileAuditRoleManagerSheetProps): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const promptItems = useMobilePromptsStore((s) => s.items);
  const promptLoaded = useMobilePromptsStore((s) => s.loaded);
  const promptLoading = useMobilePromptsStore((s) => s.loading);
  const hydratePrompts = useMobilePromptsStore((s) => s.hydrate);
  const recordPromptUse = useMobilePromptsStore((s) => s.recordUse);

  const [view, setView] = useState<ManagerView>('list');
  const [promptQuery, setPromptQuery] = useState('');
  const [modelPicker, setModelPicker] = useState<ModelPickerField>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const selRef = useRef<{ start: number; end: number } | null>(null);

  const ctrl = useRaceAuditRolePresetController({
    rawPresets,
    lang,
    onCommit,
  });

  const deleteConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: 'two-step-3s',
    resetKey: ctrl.draft.id,
    disabled: ctrl.draft.builtin || ctrl.draft.isNew,
    onConfirm: () => {
      ctrl.deleteCustom(ctrl.draft.id);
      setView('list');
    },
  });

  useEffect(() => {
    if (!open) {
      setView('list');
      setPromptQuery('');
      setModelPicker(null);
      return;
    }
    setView('list');
    setModelPicker(null);
  }, [open]);

  useEffect(() => {
    if (open && view === 'prompt-picker' && !promptLoaded) {
      void hydratePrompts(false);
    }
  }, [open, view, promptLoaded, hydratePrompts]);

  const handleBack = (): void => {
    if (view === 'prompt-picker') {
      setView('edit');
      return;
    }
    if (view === 'edit') {
      setView('list');
      return;
    }
    onClose();
  };

  useBackIntercept(open && modelPicker === null, handleBack, { modal: 'mobile-audit-role-manager' });

  const filteredPrompts = useMemo(
    () => filterAndSortPrompts(promptItems, { query: promptQuery, tag: 'all' }),
    [promptItems, promptQuery],
  );

  const boundEngine = ctrl.draft.defaultEngine;
  const boundState = useMemo(() => {
    if (!boundEngine) return null;
    return deriveRaceRoleFieldState({
      role: 'auditor',
      value: {
        engine: boundEngine,
        modelId: ctrl.draft.defaultModelId,
        effort: ctrl.draft.defaultEffort,
      },
      engines: [...engines],
      catalog,
      engineDefaults,
      locale: lang,
      showAgentPreset: false,
    });
  }, [boundEngine, ctrl.draft.defaultEffort, ctrl.draft.defaultModelId, catalog, engineDefaults, engines, lang]);

  const openPromptPicker = (): void => {
    haptics.impact('light');
    const el = promptInputRef.current;
    selRef.current = el
      ? { start: el.selectionStart, end: el.selectionEnd }
      : { start: ctrl.draft.focusPrompt.length, end: ctrl.draft.focusPrompt.length };
    setPromptQuery('');
    setView('prompt-picker');
  };

  const applyPromptItem = (content: string, id: string): void => {
    const sel = selRef.current ?? { start: ctrl.draft.focusPrompt.length, end: ctrl.draft.focusPrompt.length };
    const next = insertPromptText(ctrl.draft.focusPrompt, sel.start, sel.end, content);
    ctrl.patchDraft({ focusPrompt: next.text.slice(0, MAX_AUDIT_ROLE_PROMPT_CHARS) });
    void recordPromptUse(id);
    showToast(t('promptsInserted'));
    setView('edit');
  };

  const handleEnginePick = (nextEngine: string): void => {
    const sameEngine = nextEngine === ctrl.draft.defaultEngine;
    ctrl.patchDraft({
      defaultEngine: nextEngine as import('@shared/types').EngineId,
      defaultModelId: sameEngine ? ctrl.draft.defaultModelId : '',
      defaultEffort: sameEngine ? ctrl.draft.defaultEffort : '',
    });
  };

  const handleSave = (): void => {
    if (ctrl.save()) {
      haptics.notification('success');
      setView('list');
    }
  };

  const headerTitle =
    view === 'prompt-picker'
      ? t('promptsTitle')
      : view === 'edit'
        ? ctrl.draft.isNew
          ? t('raceAuditRoleNewCustom')
          : ctrl.draft.name || t('raceAuditRoleManagerTitle')
        : t('raceAuditRoleManagerTitle');

  return (
    <>
      <Sheet
        open={open}
        onClose={onClose}
        dock
        fullHeight
        dismissable={modelPicker === null}
        cardClassName="h-[100dvh] flex flex-col"
      >
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 select-none"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {view !== 'list' && (
              <button
                type="button"
                onClick={handleBack}
                aria-label={t('racePageBack')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-soft transition active:scale-90 active:bg-bg-hover"
              >
                <ChevronLeft size={17} />
              </button>
            )}
            <span className="truncate text-[15.5px] font-semibold tracking-tight text-ink">
              {headerTitle}
            </span>
            {view === 'list' && (
              <span className="shrink-0 rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] text-ink-faint">
                {t('raceAuditRoleCustomCount', { n: ctrl.customCount, max: ctrl.maxCustom })}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6">
          {view === 'list' && (
            <div className="space-y-3">
              <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                {ctrl.presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    data-mobile-audit-preset={p.id}
                    onClick={() => {
                      haptics.impact('light');
                      ctrl.selectPreset(p.id);
                      setView('edit');
                    }}
                    className="flex w-full items-center gap-2.5 px-3.5 py-3 text-left transition active:bg-bg-hover"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-bg-hover">
                      {p.defaultEngine ? (
                        <EngineIcon engine={p.defaultEngine} size={14} />
                      ) : (
                        <span className="text-[12px]">🛡</span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-ink">{p.name}</span>
                        <span className="shrink-0 rounded bg-bg px-1.5 py-px text-[9.5px] text-ink-faint">
                          {p.builtin ? t('raceAuditRoleBuiltinBadge') : t('raceAuditRoleCustomBadge')}
                        </span>
                      </div>
                      {p.description && (
                        <p className="mt-0.5 truncate text-[11px] text-ink-faint">{p.description}</p>
                      )}
                    </div>
                    <ChevronRight size={15} className="shrink-0 text-ink-faint" />
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={!ctrl.canCreate}
                data-mobile-audit-preset-create=""
                onClick={() => {
                  if (ctrl.startCreate()) setView('edit');
                }}
                className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line text-[13px] font-medium text-ink-soft transition active:scale-[0.99] active:bg-bg-hover disabled:opacity-40"
              >
                <Plus size={15} />
                <span>
                  {ctrl.canCreate
                    ? t('raceAuditRoleNewCustom')
                    : t('raceAuditRoleCustomLimit', { max: ctrl.maxCustom })}
                </span>
              </button>

              <p className="px-1 text-[11px] leading-relaxed text-ink-faint">
                {t('raceAuditRoleSaveHint')}
              </p>
            </div>
          )}

          {view === 'edit' && (
            <div className="space-y-3.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="rounded-full bg-bg-panel px-2.5 py-0.5 text-[11px] font-medium text-ink-faint">
                  {ctrl.draft.builtin ? t('raceAuditRoleBuiltinBadge') : t('raceAuditRoleCustomBadge')}
                </span>
                {ctrl.draft.builtin && (
                  <button
                    type="button"
                    disabled={!ctrl.selectedPreset?.hasCopyOverride}
                    onClick={() => ctrl.resetCopy(ctrl.draft.id)}
                    data-mobile-audit-preset-reset=""
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] text-ink-soft transition active:bg-bg-hover disabled:opacity-40"
                  >
                    <RotateCcw size={12} />
                    <span>{t('raceAuditRoleResetDefault')}</span>
                  </button>
                )}
                {!ctrl.draft.builtin && !ctrl.draft.isNew && (
                  <button
                    type="button"
                    onClick={() => deleteConfirm.trigger()}
                    data-mobile-audit-preset-delete=""
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition ${
                      deleteConfirm.armed
                        ? 'bg-err text-white'
                        : 'text-err/80 active:bg-err/10'
                    }`}
                  >
                    <Trash2 size={12} />
                    <span>{deleteConfirm.armed ? t('raceAuditRoleDeleteArmed') : t('raceAuditRoleDelete')}</span>
                  </button>
                )}
              </div>

              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditRoleNameLabel')}</span>
                <input
                  type="text"
                  maxLength={MAX_AUDIT_ROLE_NAME_CHARS}
                  value={ctrl.draft.name}
                  onChange={(e) => ctrl.patchDraft({ name: e.target.value })}
                  placeholder={t('raceAuditRoleNamePlaceholder')}
                  className="w-full rounded-xl bg-bg-panel px-3 py-2 text-[13px] text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditRoleDescLabel')}</span>
                <input
                  type="text"
                  maxLength={MAX_AUDIT_ROLE_DESC_CHARS}
                  value={ctrl.draft.description}
                  onChange={(e) => ctrl.patchDraft({ description: e.target.value })}
                  placeholder={t('raceAuditRoleDescPlaceholder')}
                  className="w-full rounded-xl bg-bg-panel px-3 py-2 text-[12.5px] text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent"
                />
              </label>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditRolePromptLabel')}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={openPromptPicker}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-accent transition active:bg-accent/10"
                    >
                      <Bookmark size={12} />
                      <span>{t('promptsTitle')}</span>
                    </button>
                    <span className="font-mono text-[10.5px] text-ink-faint">
                      {ctrl.draft.focusPrompt.length}/{MAX_AUDIT_ROLE_PROMPT_CHARS}
                    </span>
                  </div>
                </div>
                <textarea
                  ref={promptInputRef}
                  rows={6}
                  maxLength={MAX_AUDIT_ROLE_PROMPT_CHARS}
                  value={ctrl.draft.focusPrompt}
                  onChange={(e) => ctrl.patchDraft({ focusPrompt: e.target.value })}
                  placeholder={t('raceAuditRolePromptPlaceholder')}
                  className="w-full resize-none rounded-xl bg-bg-panel px-3 py-2 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-ink-soft">
                    {t('raceAuditRoleModelBindingLabel')}
                  </span>
                  {boundEngine && (
                    <button
                      type="button"
                      onClick={() => ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' })}
                      className="text-[11px] text-ink-faint transition active:text-ink"
                    >
                      {t('raceAuditRoleClearModel')}
                    </button>
                  )}
                </div>
                <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                  <button
                    type="button"
                    onClick={() => setModelPicker('engine')}
                    className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[12.5px] active:bg-bg-hover"
                  >
                    <span className="text-ink-soft">{t('engine')}</span>
                    <span className="flex items-center gap-1.5 font-medium text-ink">
                      {boundEngine && <EngineIcon engine={boundEngine} size={13} />}
                      <span>{boundState?.engineShortText || t('raceAuditRoleModelUnset')}</span>
                    </span>
                  </button>
                  {boundEngine && (
                    <>
                      <button
                        type="button"
                        onClick={() => setModelPicker('model')}
                        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[12.5px] active:bg-bg-hover"
                      >
                        <span className="text-ink-soft">{t('model')}</span>
                        <span className="max-w-[60%] truncate font-mono text-[12px] text-ink">
                          {boundState?.modelShortText || t('raceFireModelEmpty')}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={boundState?.effortDisabled}
                        onClick={() => !boundState?.effortDisabled && setModelPicker('effort')}
                        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[12.5px] active:bg-bg-hover disabled:opacity-40"
                      >
                        <span className="text-ink-soft">{t('thinking')}</span>
                        <span className="text-ink">
                          {boundState?.effectiveEffort ? effortLabel(boundState.effectiveEffort) : '—'}
                        </span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {ctrl.draft.builtin && (
                <p className="px-1 text-[11px] leading-relaxed text-ink-faint">
                  {t('raceAuditRoleResetDefaultHint')}
                </p>
              )}
            </div>
          )}

          {view === 'prompt-picker' && (
            <div className="space-y-3 pt-1">
              <div className="flex items-center gap-2 rounded-xl bg-bg-panel px-3 py-2">
                <Search size={14} className="shrink-0 text-ink-faint" />
                <input
                  type="text"
                  value={promptQuery}
                  onChange={(e) => setPromptQuery(e.target.value)}
                  placeholder={t('promptsSearchPlaceholder')}
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-faint"
                />
              </div>
              {promptLoading && !promptLoaded ? (
                <div className="py-10 text-center text-[12px] text-ink-faint">{t('loading')}</div>
              ) : filteredPrompts.length === 0 ? (
                <div className="py-10 text-center text-[12px] text-ink-faint">
                  {t(promptQuery ? 'promptsNoMatches' : 'promptsEmptyTitle')}
                </div>
              ) : (
                <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                  {filteredPrompts.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => applyPromptItem(item.content, item.id)}
                      className="block w-full px-3.5 py-2.5 text-left transition active:bg-bg-hover"
                    >
                      <div className="truncate text-[13px] font-medium text-ink">{item.title}</div>
                      <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-normal text-ink-faint">
                        {item.content}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {view === 'edit' && (
          <div className="shrink-0 px-4 pb-4 pt-2">
            <button
              type="button"
              disabled={!ctrl.canSave || (!ctrl.isDirty && !ctrl.draft.isNew)}
              onClick={handleSave}
              data-mobile-audit-preset-save=""
              className={`flex h-10 w-full items-center justify-center rounded-xl text-[13px] font-semibold transition active:scale-[0.99] ${
                ctrl.canSave && (ctrl.isDirty || ctrl.draft.isNew)
                  ? 'bg-accent text-white shadow-sm'
                  : 'bg-bg-panel text-ink-faint'
              }`}
            >
              {t('save')}
            </button>
          </div>
        )}
      </Sheet>

      <EnginePickerSheet
        open={open && modelPicker === 'engine'}
        onClose={() => setModelPicker(null)}
        title={t('engine')}
        engines={engines}
        value={boundEngine ?? ''}
        onChange={handleEnginePick}
      />
      <SelectSheet
        open={open && modelPicker === 'model'}
        onClose={() => setModelPicker(null)}
        title={t('model')}
        value={boundState?.effectiveModelId ?? ''}
        options={boundState?.models ?? []}
        emptyText={t('raceFireModelEmpty')}
        listStyle="model"
        searchPlaceholder={t('modelSearchPlaceholder')}
        onChange={(modelId) => ctrl.patchDraft({ defaultModelId: modelId })}
      />
      <SelectSheet
        open={open && modelPicker === 'effort'}
        onClose={() => setModelPicker(null)}
        title={t('thinking')}
        value={boundState?.effectiveEffort ?? ''}
        options={boundState?.efforts ?? []}
        searchable={false}
        emptyText={t('raceFireEffortUnsupported')}
        onChange={(effort) => ctrl.patchDraft({ defaultEffort: effort })}
      />
    </>
  );
}
