/**
 * SettingsRace — 桌面设置页「赛马」分类配置面板（各角色默认 + AI 初审，顺序对齐发起赛马）。
 *
 * 与手机端 `RaceSettingsPanel` 读写同一份 `AppSettings.race`（契约 488）：
 * - 发起面板打开时以此预填；空模型/空档位表示跟随「引擎设置默认 → 模型目录默认 → 最高档」；
 * - 执行者（Builder）支持预设 DSH 模式（standard / minimal），只读角色配 DSH 时展示只读标准模式锁形附翼（契约 261）。
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  sanitizeRaceMaxRepairRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { toPersistedAuditRolePreset } from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { pickNextAuditorPresetId } from '@shared-ui/hooks/useRaceAuditorSelectionController';
import type { AppSettings, RaceRoleDefaultSetting } from '@shared/types';
import { adoptStrategyLabel, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { DEFAULT_ENGINE_ORDER, useEngineOrder } from './EngineIcon';
import { applyFollowDefaultRolePatch, useEngineRoleSelection } from '../hooks/useEngineRoleSelection';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Tip } from './Tip';
import AuditRoleManagerDialog from './race/AuditRoleManagerDialog';
import AuditRolePicker from './race/AuditRolePicker';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowValue } from './race/RaceRoleRows';
import { ChevronRight } from 'lucide-react';
const NON_AUDITOR_ROLES: readonly RaceRole[] = RACE_ROLES.filter((r) => r !== 'auditor');

function RaceSection({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <section data-settings-section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div data-settings-section-title className="text-[12px] font-semibold text-ink-soft">
          {title}
        </div>
        {extra}
      </div>
      {children}
    </section>
  );
}

export interface RacePaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

export function RacePane({ settings, commit }: RacePaneProps): JSX.Element {
  const t = useT();
  const lang = settings.language ?? 'zh';
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const race = settings.race ?? { enableRacerC: false, roles: {} };
  const [managerOpen, setManagerOpen] = useState(false);
  const rawAuditPresets = race.auditRolePresets;
  const effectiveAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, lang),
    [rawAuditPresets, lang],
  );
  const defaultAuditorPresetIds = useMemo(
    () =>
      sanitizeAuditorPresetIds(race.defaultAuditorPresetIds, rawAuditPresets, {
        allowDuplicates: false,
        minCount: 1,
        maxCount: 3,
        fallbackToGeneral: true,
      }),
    [race.defaultAuditorPresetIds, rawAuditPresets],
  );
  const activeAuditorSlots = useMemo(
    () => AUDITOR_ROLES.slice(0, defaultAuditorPresetIds.length),
    [defaultAuditorPresetIds.length],
  );
  const watchedEngines = useMemo(
    () => [
      race.roles.preJudge?.engine,
      ...RACE_ROLES.map((r) => race.roles[r]?.engine),
      ...effectiveAuditPresets.map((p) => p.defaultEngine),
    ],
    [race.roles, effectiveAuditPresets],
  );
  const { modelOptions, effectiveModelOptions, resolveTarget } = useEngineRoleSelection({ enabled: true, engines: watchedEngines });
  // 与发令物化对齐：目录内明确无思考档的模型清除陈旧 effort，有档位或目录外模型保留原值。
  const resolveRaceSettingsTarget = useCallback<typeof resolveTarget>(
    (engine, target, options) =>
      resolveTarget(engine, target, { unknownEffortPolicy: 'clear-when-no-efforts', ...options }),
    [resolveTarget],
  );

  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const currentMode = (race.defaultPreJudgeMode ?? 'off') as RacePreJudgeMode;
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[currentMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [currentMode]);
  const defaultFallbackEngine = engineOrder[0] ?? DEFAULT_ENGINE_ORDER[0]!;
  const fallbackAuditorCfg: RaceRoleDefaultSetting = race.roles.auditor ?? {
    engine: defaultFallbackEngine,
    modelId: '',
    effort: '',
  };

  // 各角色当前值（审计槽位优先回显绑定预设的模型配置，未绑定则跟随 roles.auditor 兜底）。
  const roleValues = NON_AUDITOR_ROLES.reduce<Partial<Record<RaceRole, RaceRoleRowValue>>>((acc, role) => {
    acc[role] = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    return acc;
  }, {});
  const auditorRoleLabels: Partial<Record<RaceRole, string>> = {};
  const auditorRoleExtras: Partial<Record<RaceRole, ReactNode>> = {};
  activeAuditorSlots.forEach((slotRole, idx) => {
    const presetId = defaultAuditorPresetIds[idx] ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
    const preset = effectiveAuditPresets.find((p) => p.id === presetId);
    const sameEngine = !preset?.defaultEngine || preset.defaultEngine === fallbackAuditorCfg.engine;
    roleValues[slotRole] = {
      engine: preset?.defaultEngine ?? fallbackAuditorCfg.engine,
      modelId: preset?.defaultModelId ?? (sameEngine ? (fallbackAuditorCfg.modelId ?? '') : ''),
      effort:
        preset?.defaultEffort ??
        (sameEngine && preset?.defaultModelId === undefined ? (fallbackAuditorCfg.effort ?? '') : ''),
    };
    auditorRoleLabels[slotRole] =
      activeAuditorSlots.length === 1 ? t('raceRoleAuditor') : t('raceAuditorSlotTitle', { n: idx + 1 });
    auditorRoleExtras[slotRole] = (
      <AuditRolePicker
        value={presetId}
        presets={effectiveAuditPresets}
        disabledPresetIds={defaultAuditorPresetIds}
        ariaLabel={auditorRoleLabels[slotRole]}
        onChange={(nextPresetId) => {
          const next = [...defaultAuditorPresetIds];
          if (next.some((id, i) => i !== idx && id === nextPresetId)) return;
          next[idx] = nextPresetId;
          commit({ race: { ...race, defaultAuditorPresetIds: next } });
        }}
      />
    );
  });

  const handleAuditorCountChange = (nextCount: 1 | 2 | 3): void => {
    if (nextCount === defaultAuditorPresetIds.length) return;
    const next = [...defaultAuditorPresetIds];
    if (nextCount < next.length) {
      next.length = nextCount;
    } else {
      while (next.length < nextCount) {
        const picked = pickNextAuditorPresetId(next, effectiveAuditPresets, false);
        if (next.includes(picked)) break;
        next.push(picked);
      }
    }
    commit({ race: { ...race, defaultAuditorPresetIds: next } });
  };

  /** 设置面：普通角色写 `race.roles[role]`；审计槽位直接把引擎/模型/思考档绑定到所选预设。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
    if (AUDITOR_ROLES.includes(role as AuditorRole)) {
      const idx = AUDITOR_ROLES.indexOf(role as AuditorRole);
      const presetId = defaultAuditorPresetIds[idx];
      const preset = effectiveAuditPresets.find((item) => item.id === presetId);
      if (!preset) return;
      const cur: RaceRoleDefaultSetting = roleValues[role]
        ? { engine: roleValues[role]!.engine, modelId: roleValues[role]!.modelId, effort: roleValues[role]!.effort }
        : fallbackAuditorCfg;
      const nextEngine = p.engine ?? cur.engine;
      const resolved = resolveRaceSettingsTarget(nextEngine, { modelId: p.modelId !== undefined ? p.modelId : cur.modelId });
      const patched = applyFollowDefaultRolePatch(role, cur, p, {
        defaultModelId: resolved.defaultModelId,
        defaultEffort: resolved.defaultEffort,
      });
      const existingRaw = (rawAuditPresets ?? []).find((x) => x.id === presetId);
      const updatedPreset: RaceAuditRolePreset = toPersistedAuditRolePreset(
        {
          id: preset.id,
          isNew: false,
          builtin: preset.builtin,
          name: existingRaw?.name ?? preset.name,
          description: existingRaw?.description ?? preset.description,
          focusPrompt: existingRaw?.focusPrompt ?? preset.focusPrompt,
          defaultEngine: patched.engine,
          defaultModelId: patched.modelId ?? '',
          defaultEffort: patched.effort ?? '',
        },
        lang,
      );
      commit({ race: { ...race, auditRolePresets: [updatedPreset] } });
      return;
    }
    const cur: RaceRoleDefaultSetting = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    const nextEngine = p.engine ?? cur.engine;
    const resolved = resolveRaceSettingsTarget(nextEngine, { modelId: p.modelId !== undefined ? p.modelId : cur.modelId });
    commit({
      race: {
        ...race,
        roles: {
          ...race.roles,
          [role]: applyFollowDefaultRolePatch(role, cur, p, {
            defaultModelId: resolved.defaultModelId,
            defaultEffort: resolved.defaultEffort,
          }),
        },
      },
    });
  };

  const renderRoleRows = (roles: readonly RaceRole[], values: Partial<Record<RaceRole, RaceRoleRowValue>>): JSX.Element => (
    <RaceRoleRows
      roles={roles}
      values={values}
      modelOptions={modelOptions}
      effectiveModelOptions={effectiveModelOptions}
      resolveTarget={resolveRaceSettingsTarget}
      engineOrder={engineOrder}
      availability={raceAvailability}
      roleLabels={auditorRoleLabels}
      roleExtra={auditorRoleExtras}
      onChange={onRowChange}
    />
  );

  return (
    <div className="space-y-6">
      <RaceSection
        title={t('raceRoleDefaults')}
        extra={
          <div className="flex shrink-0 items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-ink-faint">{t('raceAuditorDefaultCountLabel')}</span>
              <div
                role="radiogroup"
                aria-label={t('raceAuditorDefaultCountLabel')}
                className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-bg-panel p-0.5"
              >
                {([1, 2, 3] as const).map((n) => {
                  const active = activeAuditorSlots.length === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-race-auditor-default-count={n}
                      onClick={() => handleAuditorCountChange(n)}
                      className={`min-w-[24px] rounded-md px-2 py-0.5 text-[11px] transition ${
                        active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      {t('raceAuditorCountOption', { n })}
                    </button>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setManagerOpen(true)}
              data-race-manage-audit-presets=""
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <span>{t('raceAuditorManagePresets')}</span>
              <ChevronRight size={12} />
            </button>
          </div>
        }
      >
        <RaceRoleColumns />
        {renderRoleRows([...NON_AUDITOR_ROLES, ...activeAuditorSlots], roleValues)}
        <SettingGroup className="mt-2">
          <SettingRow label={t('raceEnableCDefault')}>
            <Toggle
              checked={race.enableRacerC}
              ariaLabel={t('raceEnableCDefault')}
              onChange={(enableRacerC) => commit({ race: { ...race, enableRacerC } })}
            />
          </SettingRow>
          <SettingRow label={t('raceRepairBudgetDefaultLabel')} hint={t('raceRepairBudgetDefaultHint')}>
            <div
              role="radiogroup"
              aria-label={t('raceRepairBudgetDefaultLabel')}
              className="inline-flex items-center gap-0.5 rounded-xl border border-line bg-bg-panel p-0.5"
            >
              {RACE_MAX_REPAIR_OPTIONS.map((rounds) => {
                const active =
                  sanitizeRaceMaxRepairRounds(race.defaultMaxRepairRounds, DEFAULT_MAX_REPAIR_ROUNDS) === rounds;
                return (
                  <button
                    key={rounds}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-race-repair-default={rounds}
                    onClick={() => commit({ race: { ...race, defaultMaxRepairRounds: rounds } })}
                    className={`rounded-lg px-2.5 py-1 text-[12px] transition ${
                      active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t('raceRepairRoundOption', { n: rounds })}
                  </button>
                );
              })}
            </div>
          </SettingRow>
        </SettingGroup>
      </RaceSection>

      <RaceSection title={t('racePreJudgeLabel')}>
        <SettingGroup>
          <div data-settings-row className="px-4 py-3">
            <div className="text-ui font-medium">{t('racePreJudgeDefaultMode')}</div>
            <div className="seg-track relative mt-2 flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
              {preJudgePill && (
                <div
                  className="seg-pill pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-200 ease-spring"
                  style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
                />
              )}
              {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
                <Tip key={mode} content={t(`racePreJudgeTooltip_${mode}`)}>
                  <button
                    ref={(el) => {
                      preJudgeTabRefs.current[mode] = el;
                    }}
                    data-active={currentMode === mode}
                    onClick={() => commit({ race: { ...race, defaultPreJudgeMode: mode } })}
                    className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12.5px] transition ${
                      currentMode === mode ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    <span className="grid">
                      <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">
                        {t(`racePreJudgeMode_${mode}`)}
                      </span>
                      <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                    </span>
                  </button>
                </Tip>
              ))}
            </div>
            {(currentMode === 'suggest' || currentMode === 'auto') && (
              <div className="mt-2">
                {renderRoleRows(['preJudge'], {
                  preJudge: race.roles.preJudge ?? { engine: defaultFallbackEngine, modelId: '', effort: '' },
                })}
              </div>
            )}
            {currentMode === 'designate' &&
              (() => {
                const letters = ['A', 'B', ...(race.enableRacerC ? ['C'] : [])];
                const strategies: RaceAdoptStrategy[] = [
                  ...letters.map((l) => `adopt${l}` as RaceAdoptStrategy),
                  ...letters.map((l) => `prefer${l}` as RaceAdoptStrategy),
                ];
                const selected = race.defaultDesignateStrategy;
                return (
                  <div className="mt-2">
                    <div className="mb-1.5 text-[12px] font-medium text-ink-soft">{t('raceDesignateStrategyLabel')}</div>
                    <div className={`grid gap-2 ${race.enableRacerC ? 'grid-cols-3' : 'grid-cols-2'}`}>
                      {strategies.map((st) => (
                        <button
                          key={st}
                          onClick={() => commit({ race: { ...race, defaultDesignateStrategy: st } })}
                          className={`rounded-xl border px-3 py-2 text-[12px] transition ${
                            selected === st
                              ? 'border-accent bg-accent-soft font-semibold text-accent'
                              : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                          }`}
                        >
                          {adoptStrategyLabel(t, st)}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })()}
          </div>
        </SettingGroup>
      </RaceSection>

      <AuditRoleManagerDialog
        open={managerOpen}
        onClose={() => setManagerOpen(false)}
        rawPresets={rawAuditPresets}
        lang={lang}
        availability={raceAvailability}
        onCommit={(patch) => {
          commit({
            race: {
              ...race,
              ...(patch.auditRolePresets ? { auditRolePresets: patch.auditRolePresets } : {}),
              ...(patch.deleteAuditRolePresetIds?.length
                ? { deleteAuditRolePresetIds: patch.deleteAuditRolePresetIds }
                : {}),
            } as unknown as AppSettings['race'],
          });
        }}
      />
    </div>
  );
}
