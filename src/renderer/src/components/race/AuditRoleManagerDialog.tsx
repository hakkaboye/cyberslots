/**
 * AuditRoleManagerDialog — 桌面端审计角色预设管理弹窗（Settings / Fire 共用；中场调参不暴露入口）。
 *
 * 视觉与契约：
 *  - `DialogFrame` + `DialogHeader`/`DialogFooter`（`scrollDivider` 仅挂滚动正文邻边，D3 / 契约 491）；
 *  - 层级 `z="z-[55]"` 严格高于发令弹窗（`z-40`）与调参弹窗（`z-50`），低于全局 critical 档（`>=60`）；
 *  - 提示词输入区复用 `PromptTextInsertButton allowManage={false}`，避免跳设置丢失草稿；
 *  - 内置预设支持直接编辑与「恢复默认」（仅清除文案覆写，保留模型绑定）；
 *  - 自定义预设上限 20 条，删除走 3s 武装原地确认，主进程原子摘除 default/remembered 引用。
 */

import { useEffect, useMemo, useRef } from 'react';
import { Plus, RotateCcw, Trash2, X } from 'lucide-react';

import {
  MAX_AUDIT_ROLE_DESC_CHARS,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  type AuditLang,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { effortLabel } from '@shared/format';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import type { EngineId, PartialEngineMap } from '@shared/types';
import {
  useRaceAuditRolePresetController,
  type AuditRolePresetCommitPatch,
} from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { useT } from '../../i18n';
import DialogFrame, { DialogFooter, DialogHeader } from '../DialogFrame';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from '../EngineIcon';
import { IconButton } from '../IconButton';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { PromptTextInsertButton } from '../composer/PromptTextInsertButton';

export interface AuditRoleManagerDialogProps {
  open: boolean;
  onClose: () => void;
  rawPresets?: readonly RaceAuditRolePreset[];
  lang: AuditLang;
  availability?: PartialEngineMap<boolean> | null;
  onCommit: (patch: AuditRolePresetCommitPatch) => void;
}

export default function AuditRoleManagerDialog({
  open,
  onClose,
  rawPresets,
  lang,
  availability,
  onCommit,
}: AuditRoleManagerDialogProps): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const promptRef = useRef<HTMLTextAreaElement>(null);

  const ctrl = useRaceAuditRolePresetController({
    rawPresets,
    lang,
    onCommit,
  });

  const watchedEngines = useMemo(
    () => (ctrl.draft.defaultEngine ? [ctrl.draft.defaultEngine] : []),
    [ctrl.draft.defaultEngine],
  );
  const { effectiveModelOptions, resolveTarget } = useEngineRoleSelection({
    enabled: open,
    engines: watchedEngines,
  });

  const deleteConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: 'two-step-3s',
    resetKey: ctrl.draft.id,
    disabled: ctrl.draft.builtin,
    onConfirm: () => {
      ctrl.deleteCustom(ctrl.draft.id);
    },
  });

  // 每次打开弹窗时确保编辑草稿与最新 presets 对齐（避免外部更新后留陈旧值）。
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      const first = ctrl.presets[0];
      if (first) ctrl.selectPreset(first.id);
    }
    prevOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const boundEngine = ctrl.draft.defaultEngine;
  const resolvedBound = boundEngine
    ? resolveTarget(boundEngine, {
        modelId: ctrl.draft.defaultModelId,
        effort: ctrl.draft.defaultEffort,
      })
    : undefined;
  const modelItems = boundEngine
    ? [...effectiveModelOptions(boundEngine, { current: resolvedBound?.effectiveModelId })]
    : [];
  const effortOpts = resolvedBound?.efforts ?? [];

  const handleEngineChange = (value: string): void => {
    if (!value) {
      ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' });
      return;
    }
    const nextEngine = value as EngineId;
    const sameEngine = nextEngine === ctrl.draft.defaultEngine;
    ctrl.patchDraft({
      defaultEngine: nextEngine,
      defaultModelId: sameEngine ? ctrl.draft.defaultModelId : '',
      defaultEffort: sameEngine ? ctrl.draft.defaultEffort : '',
    });
  };

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      mode="window"
      z="z-[55]"
      source="race.auditRoleManager"
      ariaLabel={t('raceAuditRoleManagerTitle')}
      className="flex h-[min(640px,84vh)] w-[780px] max-w-[94vw] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl"
    >
      <DialogHeader className="justify-between gap-2 px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold text-ink">{t('raceAuditRoleManagerTitle')}</span>
          <span className="shrink-0 rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] text-ink-faint">
            {t('raceAuditRoleCustomCount', { n: ctrl.customCount, max: ctrl.maxCustom })}
          </span>
        </div>
        <IconButton
          bare
          label={t('close')}
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          <X size={16} />
        </IconButton>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧预设列表 */}
        <div className="flex w-[256px] shrink-0 flex-col border-r border-line/60 bg-bg-panel/30">
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
            {ctrl.presets.map((p) => {
              const active = !ctrl.draft.isNew && ctrl.selectedId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  data-audit-preset-item={p.id}
                  onClick={() => ctrl.selectPreset(p.id)}
                  className={`flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left transition ${
                    active ? 'bg-accent-soft text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                  }`}
                >
                  <div className="flex w-full items-center gap-1.5">
                    {p.defaultEngine && <EngineIcon engine={p.defaultEngine} size={11} className="shrink-0 opacity-80" />}
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{p.name}</span>
                    <span className="shrink-0 rounded bg-bg px-1 py-px text-[9.5px] text-ink-faint">
                      {p.builtin ? t('raceAuditRoleBuiltinBadge') : t('raceAuditRoleCustomBadge')}
                    </span>
                  </div>
                  {p.description && (
                    <span className="mt-0.5 w-full truncate text-[10.5px] text-ink-faint">{p.description}</span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="shrink-0 border-t border-line/60 p-2">
            <Tip content={ctrl.canCreate ? undefined : t('raceAuditRoleCustomLimit', { max: ctrl.maxCustom })}>
              <button
                type="button"
                disabled={!ctrl.canCreate}
                onClick={() => ctrl.startCreate()}
                data-audit-preset-create=""
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line px-2.5 py-1.5 text-[12px] font-medium text-ink-soft transition hover:border-accent/60 hover:text-accent disabled:opacity-40"
              >
                <Plus size={13} />
                <span>{t('raceAuditRoleNewCustom')}</span>
              </button>
            </Tip>
          </div>
        </div>

        {/* 右侧编辑表单 */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-faint">
                {ctrl.draft.builtin ? t('raceAuditRoleBuiltinBadge') : t('raceAuditRoleCustomBadge')}
              </span>
              {ctrl.draft.builtin && (
                <Tip content={t('raceAuditRoleResetDefaultHint')}>
                  <button
                    type="button"
                    disabled={!ctrl.selectedPreset?.hasCopyOverride}
                    onClick={() => ctrl.resetCopy(ctrl.draft.id)}
                    data-audit-preset-reset=""
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                  >
                    <RotateCcw size={11} />
                    <span>{t('raceAuditRoleResetDefault')}</span>
                  </button>
                </Tip>
              )}
            </div>
            {!ctrl.draft.builtin && !ctrl.draft.isNew && (
              <button
                type="button"
                onClick={() => deleteConfirm.trigger()}
                data-audit-preset-delete=""
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  deleteConfirm.armed
                    ? 'border-err bg-err/10 font-medium text-err'
                    : 'border-transparent text-ink-faint hover:bg-bg-hover hover:text-err'
                }`}
              >
                <Trash2 size={11} />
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
              className="w-full rounded-lg border border-line bg-bg-input px-3 py-1.5 text-[12.5px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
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
              className="w-full rounded-lg border border-line bg-bg-input px-3 py-1.5 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
            />
          </label>

          <div className="flex min-h-0 flex-1 flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditRolePromptLabel')}</span>
              <div className="flex items-center gap-2">
                <PromptTextInsertButton
                  value={ctrl.draft.focusPrompt}
                  targetRef={promptRef}
                  onChange={(focusPrompt) => ctrl.patchDraft({ focusPrompt })}
                  allowManage={false}
                />
                <span className="font-mono text-[10.5px] text-ink-faint">
                  {ctrl.draft.focusPrompt.length}/{MAX_AUDIT_ROLE_PROMPT_CHARS}
                </span>
              </div>
            </div>
            <textarea
              ref={promptRef}
              maxLength={MAX_AUDIT_ROLE_PROMPT_CHARS}
              value={ctrl.draft.focusPrompt}
              onChange={(e) => ctrl.patchDraft({ focusPrompt: e.target.value })}
              placeholder={t('raceAuditRolePromptPlaceholder')}
              className="min-h-[120px] w-full flex-1 resize-y rounded-lg border border-line bg-bg-input px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
            />
          </div>

          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditRoleModelBindingLabel')}</span>
              {boundEngine && (
                <button
                  type="button"
                  onClick={() => ctrl.patchDraft({ defaultEngine: undefined, defaultModelId: '', defaultEffort: '' })}
                  className="text-[11px] text-ink-faint transition hover:text-ink"
                >
                  {t('raceAuditRoleClearModel')}
                </button>
              )}
            </div>
            <div className="grid grid-cols-[minmax(190px,1.2fr)_minmax(0,1.25fr)_92px] gap-2">
              <Select
                value={boundEngine ?? ''}
                onChange={handleEngineChange}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                <option value="">{t('raceAuditRoleModelUnset')}</option>
                {engineOrder.map((eng) => (
                  <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                    {ENGINE_LABELS[eng]}
                    {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                  </option>
                ))}
              </Select>
              <Select
                value={resolvedBound?.effectiveModelId ?? ''}
                onChange={(v) => ctrl.patchDraft({ defaultModelId: v })}
                disabled={!boundEngine || modelItems.length === 0}
                items={modelItems.length > 0 ? modelItems : [{ value: '', label: '—', disabled: true }]}
                searchPlaceholder={t('ocSearchModel')}
                emptyText={t('ocNoMatch')}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
              />
              <Select
                value={resolvedBound?.effectiveEffort ?? ''}
                onChange={(v) => ctrl.patchDraft({ defaultEffort: v })}
                disabled={!boundEngine || effortOpts.length === 0}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
              >
                {!boundEngine || effortOpts.length === 0 ? (
                  <option value="">—</option>
                ) : (
                  effortOpts.map((ef) => (
                    <option key={ef} value={ef}>
                      {effortLabel(ef)}
                    </option>
                  ))
                )}
              </Select>
            </div>
          </div>
        </div>
      </div>

      <DialogFooter className="justify-between gap-3 px-5 py-3">
        <span className="min-w-0 truncate text-[11px] text-ink-faint">{t('raceAuditRoleSaveHint')}</span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-line px-4 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover"
          >
            {t('close')}
          </button>
          <button
            type="button"
            disabled={!ctrl.canSave || (!ctrl.isDirty && !ctrl.draft.isNew)}
            onClick={() => ctrl.save()}
            data-audit-preset-save=""
            className="rounded-xl bg-accent px-4 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-35"
          >
            {t('raceSaveConfig')}
          </button>
        </div>
      </DialogFooter>
    </DialogFrame>
  );
}
