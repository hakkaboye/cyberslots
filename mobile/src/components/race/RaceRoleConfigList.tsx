/**
 * RaceRoleConfigList — 移动端赛马角色配置公共组件。
 *
 * 统一承载三处赛马角色配置面：
 * 1. 设置 → 赛马 → 各角色默认（`RaceSettingsPanel`）
 * 2. 发起赛马 → 角色配置（`RaceFireSheet`）
 * 3. 赛马页 → 调整角色（`RaceTuneSheet`）
 *
 * 设计契约：
 * - 主行四维同构（`[图标 + 角色名] + [引擎短名] + [模型短名] + [思考深度]`，契约 261）；
 * - 消除灰盒套白框下拉胶囊（去 Box-in-Box，契约 53）与行尾无事件假箭头（契约 375）；
 * - 触发区采用 `.fade-text-right` 结尾 14px 渐变平滑羽化（契约 490）；
 * - 引擎选择统一走 `EnginePickerSheet`（复用新建对话同款 3 列品牌图标网格，无冗余搜索框）；
 * - 模型选择统一走 `SelectSheet(listStyle="model")`（复用 `ModelList` 分组与当前值打勾）；
 * - DSH 模式附翼按角色自动分流（Builder 可切标准/极简，只读角色展示标准模式 + 锁 + ⓘ 原因，契约 261）。
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, CircleHelp, Lock } from 'lucide-react';

import { useLocale, useT, type MobileMsgKey } from '../../i18n';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceRole,
} from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { EngineIcon } from '../EngineIcon';
import { EnginePickerSheet } from '../EnginePickerSheet';
import { Segmented } from '../Segmented';
import { ModelPillLabel } from '../ModelPillLabel';
import { SelectSheet } from '../SelectSheet';
import {
  buildRoleEngineSwitchPatch,
  buildRoleModelSwitchPatch,
  deriveRaceRoleFieldState,
  type DerivedRaceRoleFieldState,
  type RaceEngineDefaultsMap,
  type RaceRoleValue,
} from './raceRoleModel';

export const RACE_ROLE_LABEL_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  auditor2: 'raceRoleAuditor2',
  auditor3: 'raceRoleAuditor3',
  preJudge: 'raceRolePreJudge',
};

type RoleField = 'engine' | 'model' | 'effort' | 'preset';

export interface RaceAuditRolePickerConfig {
  /** 当前选中预设展示名。 */
  label: string;
  /** 当前选中预设 id。 */
  value: string;
  /** 可选预设列表。 */
  options: readonly { value: string; label: string; description?: string; disabled?: boolean }[];
  onChange: (presetId: string) => void;
}

export interface RaceRoleItemMeta {
  /** 总控档环节归属徽标文案（当前环节 / 待执行 / 已过）。 */
  phaseLabel?: string;
  /** `data-tune-phase` 属性值。 */
  phaseAttr?: string;
  /** 是否显示未保存修改金点。 */
  dirty?: boolean;
}

export interface RaceRoleConfigListProps {
  roles: readonly RemoteRaceRole[];
  values: Partial<Record<RemoteRaceRole, RaceRoleValue>>;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  /** 全局 `settings.engineDefaults`（用于直接回显引擎设置中配置的默认模型与思考深度）。 */
  engineDefaults?: RaceEngineDefaultsMap;
  /** true = 设置默认面（保留联动语义，显示引擎/目录默认值）；false = 发令 / 赛中调参面（物化具体值）。 */
  allowEmptyDefault?: boolean;
  /** 是否渲染 DSH 会话模式附翼（设置页 / 发令页 / 赛中调整都传 true）。 */
  showAgentPreset?: boolean;
  /** 执行者 dsh 模式是否可改：角色会话未创建 = true；已创建 = false（只读锁形）。 */
  builderPresetEditable?: boolean;
  /** 单角色聚焦态隐藏行内角色名（避免与抽屉头角色胶囊重复）。 */
  hideRoleName?: boolean;
  /** 逐角色附加元数据（环节归属徽标 / 修改标记）。 */
  roleMeta?: Partial<Record<RemoteRaceRole, RaceRoleItemMeta>>;
  /** 可选角色显示名覆盖（如多审计显示 `审计 1` / `审计 2`）。 */
  roleLabelOverrides?: Partial<Record<RemoteRaceRole, string>>;
  /** 审计角色预设选择器（存在时在卡片内渲染两层无框头：`审计 1` + phase 左，`预设 ▾` ≥30px 热区右）。 */
  auditRolePicker?: Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>>;
  /** 行根节点 data-* 属性名，默认 'data-race-role'。 */
  rowDataAttr?: 'data-race-role' | 'data-tune-role';
  /** 父容器打开态；父抽屉关闭时自动复位内部展开状态。 */
  active?: boolean;
  /** 子选择器弹层开关变化通知（供父级 Sheet 控制遮罩 dismissable 互斥）。 */
  onPickerOpenChange?: (open: boolean) => void;
  /** 角色字段增量变更统一回调。 */
  onChangeRole: (role: RemoteRaceRole, patch: Partial<RaceRoleValue>) => void;
}

const FALLBACK_ROLE_VALUE: RaceRoleValue = {
  engine: '',
  modelId: '',
  effort: '',
};

export function RaceRoleConfigList({
  roles,
  values,
  engines,
  catalog,
  engineDefaults,
  allowEmptyDefault = false,
  showAgentPreset = false,
  builderPresetEditable = true,
  hideRoleName = false,
  roleMeta,
  roleLabelOverrides,
  auditRolePicker,
  rowDataAttr = 'data-race-role',
  active = true,
  onPickerOpenChange,
  onChangeRole,
}: RaceRoleConfigListProps): JSX.Element {
  const t = useT();
  const [locale] = useLocale();
  const [picker, setPicker] = useState<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  const [presetWhyRole, setPresetWhyRole] = useState<RemoteRaceRole | null>(null);

  useEffect(() => {
    if (!active) {
      setPicker(null);
      setPresetWhyRole(null);
    }
  }, [active]);

  useEffect(() => {
    onPickerOpenChange?.(picker !== null);
  }, [picker, onPickerOpenChange]);

  const fallbackEngine = engines[0]?.id ?? '';
  const valueOf = (role: RemoteRaceRole): RaceRoleValue =>
    values[role] ?? { ...FALLBACK_ROLE_VALUE, engine: fallbackEngine };

  const stateOf = (role: RemoteRaceRole): DerivedRaceRoleFieldState =>
    deriveRaceRoleFieldState({
      role,
      value: valueOf(role),
      engines,
      catalog,
      engineDefaults,
      locale,
      showAgentPreset,
      builderPresetEditable,
    });

  // 锁存最后一次打开的 picker 上下文，保证 Sheet 240ms 离场动画期间标题与列表不闪空。
  const lastPickerRef = useRef<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  if (picker) lastPickerRef.current = picker;
  const activePicker = picker ?? lastPickerRef.current;
  const activeRole = activePicker?.role;
  const activeState = activeRole ? stateOf(activeRole) : null;
  const activeValue = activeRole ? valueOf(activeRole) : null;
  const activeRoleLabel = activeRole
    ? (roleLabelOverrides?.[activeRole] ?? t(RACE_ROLE_LABEL_KEYS[activeRole]))
    : '';
  const activePresetPicker = activeRole ? auditRolePicker?.[activeRole] : undefined;

  const openFieldPicker = (role: RemoteRaceRole, field: RoleField): void => {
    haptics.impact('light');
    setPicker({ role, field });
  };

  const handleEnginePick = (nextEngine: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextEngine === activeValue.engine) return;
    const patch = buildRoleEngineSwitchPatch(activeRole, nextEngine, catalog, {
      allowEmptyDefault,
      showAgentPreset,
      prevPreset: activeValue.agentPreset,
      engineDefaults,
    });
    // 执行者会话已建（锁定档）时，换引擎不得顺手改写已固化的模式 ——
    // 否则 dsh→codex→dsh 的往返会把草稿里的 minimal 静默重置成 standard。
    if (activeRole === 'builder' && !builderPresetEditable) delete patch.agentPreset;
    onChangeRole(activeRole, patch);
  };

  const handleModelPick = (nextModelId: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextModelId === (activeState?.effectiveModelId ?? '')) return;
    onChangeRole(
      activeRole,
      buildRoleModelSwitchPatch(activeValue.engine, nextModelId, catalog, {
        allowEmptyDefault,
        engineDefaults,
        prevEffort: activeValue.effort,
      }),
    );
  };

  const handleEffortPick = (nextEffort: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextEffort === (activeState?.effectiveEffort ?? '')) return;
    const storedEffort =
      allowEmptyDefault && activeState?.defaultEffort && nextEffort === activeState.defaultEffort
        ? ''
        : nextEffort;
    onChangeRole(activeRole, { effort: storedEffort });
  };

  // 三面（设置默认 / 发令 / 赛中调整）共用同一套外观：一体化内嵌分组卡（契约 53）。
  // 不再保留第二档容器外观 —— 那一档正是历史上两面观感分叉的来源。
  const containerCls =
    'divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75';
  const rowPadCls = 'px-3.5 py-2.5';

  return (
    <>
      <div className={containerCls}>
        {roles.map((role) => {
          const val = valueOf(role);
          const state = stateOf(role);
          const roleName = roleLabelOverrides?.[role] ?? t(RACE_ROLE_LABEL_KEYS[role]);
          const meta = roleMeta?.[role];
          const presetPicker = auditRolePicker?.[role];
          const modelDisplay = state.modelShortText || t('raceFireModelEmpty');
          const modelMuted = !state.modelShortText;
          const effortDisplay = state.effortText || '—';
          const rowProps = { [rowDataAttr]: role };

          return (
            <div key={role} {...rowProps}>
              {/* 审计槽位两层无框头（不受 hideRoleName 影响）：左「审计 N + 阶段」，右「预设名 ▾」≥30px 热区 */}
              {presetPicker && (
                <div className="flex items-center justify-between gap-2 px-3.5 pt-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[12px] font-semibold text-ink">{roleName}</span>
                    {meta?.dirty && (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: 'var(--accent)' }}
                      />
                    )}
                    {meta?.phaseLabel && (
                      <span
                        data-tune-phase={meta.phaseAttr}
                        className="truncate text-[10px] text-ink-faint"
                      >
                        {meta.phaseLabel}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    data-audit-role-trigger={role}
                    onClick={() => openFieldPicker(role, 'preset')}
                    className="inline-flex min-h-[30px] max-w-[60%] shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-accent transition active:scale-[0.98] active:bg-bg-hover"
                  >
                    <span className="truncate">{presetPicker.label}</span>
                    <ChevronDown size={13} className="shrink-0 opacity-75" />
                  </button>
                </div>
              )}
              <div className={`flex items-center gap-1.5 ${presetPicker ? 'px-3.5 pb-2.5 pt-0.5' : rowPadCls}`}>
                <EngineIcon engine={val.engine} size={14} className="shrink-0" />
                {!hideRoleName && !presetPicker && (
                  <div className="flex w-14 shrink-0 flex-col justify-center">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-[12px] font-semibold leading-snug text-ink">
                        {roleName}
                      </span>
                      {meta?.dirty && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ background: 'var(--accent)' }}
                        />
                      )}
                    </div>
                    {meta?.phaseLabel && (
                      <span
                        data-tune-phase={meta.phaseAttr}
                        className="truncate text-[10px] leading-tight text-ink-faint"
                      >
                        {meta.phaseLabel}
                      </span>
                    )}
                  </div>
                )}

                <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,0.72fr)_minmax(0,1.56fr)_minmax(0,0.72fr)] items-center gap-1">
                  <button
                    type="button"
                    data-role-field="engine"
                    aria-label={`${roleName} · ${t('engine')}`}
                    onClick={() => openFieldPicker(role, 'engine')}
                    className="min-w-0 rounded-lg px-2 py-1 text-left text-[11.5px] font-medium text-ink-soft transition hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover"
                  >
                    <span className="block overflow-hidden whitespace-nowrap fade-text-right">
                      {state.engineShortText}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-role-field="model"
                    aria-label={`${roleName} · ${t('model')}`}
                    onClick={() => openFieldPicker(role, 'model')}
                    className={`min-w-0 rounded-lg px-2 py-1 text-left text-[11.5px] transition ${
                      modelMuted ? 'text-ink-faint' : 'text-ink-soft'
                    } hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover`}
                  >
                    {state.selectedModelParts && !modelMuted ? (
                      <span className="block overflow-hidden whitespace-nowrap">
                        <ModelPillLabel
                          parts={state.selectedModelParts}
                          showProvider={state.isMultiProvider}
                          providerMaxWidthClass="max-w-[44px]"
                          modelClassName="text-ink-soft"
                          providerClassName="text-ink-faint"
                        />
                      </span>
                    ) : (
                      <span className="block overflow-hidden whitespace-nowrap fade-text-right">
                        {modelDisplay}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    data-role-field="effort"
                    disabled={state.effortDisabled}
                    aria-label={`${roleName} · ${t('thinking')}`}
                    onClick={() => !state.effortDisabled && openFieldPicker(role, 'effort')}
                    className={`min-w-0 rounded-lg px-2 py-1 text-left text-[11.5px] text-ink-soft transition ${
                      state.effortDisabled
                        ? 'cursor-not-allowed opacity-40'
                        : 'hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover'
                    }`}
                  >
                    <span className="block overflow-hidden whitespace-nowrap fade-text-right">
                      {effortDisplay}
                    </span>
                  </button>
                </div>
              </div>

              {/* DSH 模式附翼（Builder 可编辑，其余角色只读锁定，契约 261）：
                  左侧 w-3.5 (14px) 避让首行图标，w-14 与角色名同宽，控件左缘对齐上方引擎列 */}
              {state.presetWing === 'editable' && (
                <div
                  data-preset-wing="editable"
                  className={`flex flex-wrap items-center gap-1.5 ${rowPadCls}`}
                  style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}
                >
                  <div className="w-3.5 shrink-0" aria-hidden="true" />
                  {!hideRoleName && (
                    <span className="w-14 shrink-0 text-[11.5px] font-medium text-ink-soft">
                      {t('agentPreset')}
                    </span>
                  )}
                  <Segmented
                    size="sm"
                    value={state.effectivePreset}
                    options={[
                      { id: 'standard', label: t('agentPresetStandard') },
                      { id: 'minimal', label: t('agentPresetMinimal') },
                    ]}
                    onChange={(preset) => onChangeRole(role, { agentPreset: preset })}
                    className="shrink-0"
                  />
                </div>
              )}

              {state.presetWing === 'readonly' && (
                <div
                  data-preset-wing="readonly"
                  className={`flex flex-wrap items-center gap-1.5 ${rowPadCls}`}
                  style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}
                >
                  <div className="w-3.5 shrink-0" aria-hidden="true" />
                  {!hideRoleName && (
                    <span className="w-14 shrink-0 text-[11.5px] font-medium text-ink-soft">
                      {t('agentPreset')}
                    </span>
                  )}
                  <span
                    className="flex shrink-0 select-none items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-faint"
                    style={{ border: '1px solid var(--line)' }}
                  >
                    {t(state.effectivePreset === 'minimal' ? 'agentPresetMinimal' : 'agentPresetStandard')}
                    <Lock size={10} strokeWidth={2.5} />
                  </span>
                  <button
                    type="button"
                    onClick={() => setPresetWhyRole((cur) => (cur === role ? null : role))}
                    aria-expanded={presetWhyRole === role}
                    aria-label={t('raceDshPresetLockedWhy')}
                    className="flex shrink-0 items-center text-ink-faint transition active:scale-90"
                  >
                    <CircleHelp size={13} />
                  </button>
                  {presetWhyRole === role && (
                    <div className="w-full pl-5 pt-0.5 text-[10.5px] leading-snug text-ink-faint">
                      {t('raceDshPresetLockedWhy')}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 单实例二级弹层：常驻挂载以保留 Sheet 240ms 丝滑离场动画，未打开时内部返回 null 零开销 */}
      <EnginePickerSheet
        open={picker?.field === 'engine'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('engine')}` : t('engine')}
        engines={activeState?.selectableEngines ?? []}
        value={activeValue?.engine ?? ''}
        onChange={handleEnginePick}
      />

      <SelectSheet
        open={picker?.field === 'model'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('model')}` : t('model')}
        value={activeState?.effectiveModelId ?? ''}
        options={activeState?.models ?? []}
        emptyText={t('raceFireModelEmpty')}
        listStyle="model"
        searchPlaceholder={t('modelSearchPlaceholder')}
        onChange={handleModelPick}
      />

      <SelectSheet
        open={picker?.field === 'effort'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('thinking')}` : t('thinking')}
        value={activeState?.effectiveEffort ?? ''}
        options={activeState?.efforts ?? []}
        searchable={false}
        emptyText={t('raceFireEffortUnsupported')}
        onChange={handleEffortPick}
      />

      <SelectSheet
        open={picker?.field === 'preset'}
        onClose={() => setPicker(null)}
        title={t('raceAuditRolePickerTitle')}
        value={activePresetPicker?.value ?? ''}
        options={(activePresetPicker?.options ?? []).map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
          ...(opt.disabled ? { disabled: opt.disabled } : {}),
        }))}
        searchable={false}
        onChange={(presetId) => {
          activePresetPicker?.onChange(presetId);
        }}
      />
    </>
  );
}
