/**
 * RaceSetup — 发起赛马的配置对话框：任务描述 + 5 个角色（选手A/B、裁判、
 * Builder、审计）各自独立配置引擎/模型/思考档。发令后立即创建并开跑。
 *
 * 模型与思考深度优先加载 `settings.engineDefaults`，缺失时回退目录默认 —— 目录数据源
 * 见共用 hook `useEngineCatalogs`（与重试调参弹窗 RoleTuneDialog 共用）。
 * 工作目录取当前激活会话的 cwd（work 模式）；纯聊天会话则各角色走草稿目录。
 */

import { AlertTriangle, CopyPlus, Flag, Paperclip, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { ImageThumb, Lightbox, draftLightboxSlots } from '../attachments';
import { FileTypeIcon } from '../MessageItem';
import { RaceHorse } from '../RaceHorse';
import { NumberRollerPicker } from '../NumberRollerPicker';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceAdoptStrategy, RaceMaxRepairRounds, RacePreJudgeMode, RaceRole, RaceRoleConfigs } from '@shared/race';
import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  sameCwdActiveRaces,
  sanitizeRaceMaxRepairRounds,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import {
  buildAuditRoleBindingsMap,
  useRaceAuditorSelectionController,
} from '@shared-ui/hooks/useRaceAuditorSelectionController';
import { useRaceLaunchController } from '@shared-ui/hooks/useRaceLaunchController';
import {
  isRaceCwdConflictError,
  isRaceHostConflictError,
} from '@shared/raceM3Ui';
import { CwdWriteConflictStrip } from './RaceM3Controls';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import {
  seedReceiverRoles,
  serializeContextSeed,
  type SeedSourceMessage,
} from '@shared/raceSeed';
import { useRaceSeedController } from '@shared-ui/hooks/useRaceSeedController';
import { useRaceDistillController, type RaceDistillTransport } from '@shared-ui/hooks/useRaceDistillController';
import { buildRaceContextRecipe } from '@shared/raceContext';
import { adoptStrategyLabel, useT } from '../../i18n';
import { useChangedFiles } from '../workspace/useChangedFiles';
import { RaceSourcePlanBar } from './RaceSourcePlanBar';
import { RaceDistillReceipt } from './RaceDistillReceipt';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { useRaceStore } from '../../store/raceStore';
import { useEngineOrder } from '../EngineIcon';
import ContextSeedEditor from './ContextSeedEditor';
import AuditRoleManagerDialog from './AuditRoleManagerDialog';
import AuditRolePicker from './AuditRolePicker';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowValue } from './RaceRoleRows';
import { useAttachmentDraftPipeline } from '../../hooks/useAttachmentDraftPipeline';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { IconButton } from '../IconButton';
import { Tip } from '../Tip';
import OverlaySurface from '../OverlaySurface';
import OnboardingTipBanner from '../onboarding/OnboardingTipBanner';
import { PromptTextInsertButton } from '../composer/PromptTextInsertButton';

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset（仅 builder 行可选；选手/裁判/审计由主进程硬编码 standard）。 */
  agentPreset?: string;
}

/** modelId/effort 先留空，目录或引擎设置到达后由 reconcileConcreteDrafts 补齐。 */
const DEFAULT_ROLES: Record<RaceRole, RoleDraft> = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'kimi', modelId: '', effort: '' },
  racerC: { engine: 'opencode', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
  auditor2: { engine: 'kimi', modelId: '', effort: '' },
  auditor3: { engine: 'dsh', modelId: '', effort: '' },
  // 编排器内部临时角色（AI 初审），复用 judge 配置；不在配置 UI 展示。
  preJudge: { engine: 'codex', modelId: '', effort: '' },
};

/** 摘录（contextSeed）状态机与增删改收归 `@shared-ui/hooks/useRaceSeedController`。 */
const EMPTY_SEED_MESSAGES: readonly SeedSourceMessage[] = [];
const IDLE_HOST_CHANGES = { ready: false, hasChanges: false } as const;

/** 条件挂载的只读变更探针：仅在弹窗打开且存在真实会话 id 时调用 `useChangedFiles`，避免关闭期发空 IPC。 */
function RaceHostChangesProbe({
  sessionId,
  onChange,
}: {
  sessionId: string;
  onChange: (next: { ready: boolean; hasChanges: boolean }) => void;
}): null {
  const result = useChangedFiles(sessionId);
  useEffect(() => {
    onChange({
      ready: !result.loading,
      hasChanges: result.entries.some((e) => e.gitState !== 'committed' && e.confidence !== 'suspected'),
    });
  }, [onChange, result.entries, result.loading]);
  return null;
}

export default function RaceSetup(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.setupOpen);
  const cloneSource = useRaceStore((s) => s.setupCloneSource);
  const setupPrefill = useRaceStore((s) => s.setupPrefill);
  const races = useRaceStore((s) => s.races);
  const closeSetup = useRaceStore((s) => s.closeSetup);
  const startRace = useRaceStore((s) => s.startRace);
  const activeMeta = useChatStore((s) => s.sessions.find((m) => m.id === s.activeSessionId));
  const parentMessages = useChatStore((s) => (s.activeSessionId ? s.ui[s.activeSessionId]?.messages : undefined));
  const raceDefaults = useChatStore((s) => s.settings?.race);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const [prompt, setPrompt] = useState('');
  const [userPromptForSeed, setUserPromptForSeed] = useState('');
  const [distillProbeReady, setDistillProbeReady] = useState(false);
  const [roles, setRoles] = useState<Record<RaceRole, RoleDraft>>(DEFAULT_ROLES);
  const [includeC, setIncludeC] = useState(false);
  const launch = useRaceLaunchController({ includeC });
  const watchedEngines = useMemo(() => Object.values(roles).map((r) => r.engine), [roles]);
  const {
    modelOptions,
    effectiveModelOptions,
    resolveTarget,
    applyConcreteRoleChange,
    reconcileConcreteDrafts,
  } = useEngineRoleSelection({ enabled: open, engines: watchedEngines });
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [sourcePlanExpanded, setSourcePlanExpanded] = useState(false);
  const [hostChanges, setHostChanges] = useState<{ ready: boolean; hasChanges: boolean }>(IDLE_HOST_CHANGES);
  const probeSessionId = open && activeMeta?.id ? activeMeta.id : undefined;
  useEffect(() => {
    if (!probeSessionId) setHostChanges(IDLE_HOST_CHANGES);
  }, [probeSessionId]);
  const {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    checkedTurnIds,
    onToggleSeedItem,
    onEditSeedItem,
    onToggleAllSeedItems,
    onToggleSeedAssistant,
  } = useRaceSeedController({
    open,
    sourceMessages: parentMessages ?? EMPTY_SEED_MESSAGES,
    lang,
    prompt,
    userAuthoredPrompt: userPromptForSeed,
    workflowMode: launch.mode,
  });
  const distillTransport = useMemo<RaceDistillTransport>(
    () => ({
      start: (req) =>
        typeof window.cyberslots?.raceDistillStart === 'function'
          ? window.cyberslots.raceDistillStart(req)
          : Promise.reject(new Error('race_distill_unavailable')),
      cancel: (hostSessionId, taskId) =>
        typeof window.cyberslots?.raceDistillCancel === 'function'
          ? window.cyberslots.raceDistillCancel(hostSessionId, taskId)
          : Promise.resolve({ cancelled: false }),
      get: (hostSessionId) =>
        typeof window.cyberslots?.raceDistillGet === 'function'
          ? window.cyberslots.raceDistillGet(hostSessionId)
          : Promise.resolve(null),
      subscribe: (listener) =>
        typeof window.cyberslots?.onRaceDistillEvent === 'function'
          ? window.cyberslots.onRaceDistillEvent(listener)
          : () => {},
    }),
    [],
  );
  const distill = useRaceDistillController({
    open,
    probeReady: distillProbeReady,
    hostSessionId: activeMeta?.id,
    mode: launch.mode,
    launchRunId: launch.launchRunId,
    hasSourcePlan: launch.hasSourcePlan,
    hasCloneSource: Boolean(cloneSource),
    prompt,
    onPromptChange: setPrompt,
    onProgrammaticPromptWrite: setPrompt,
    getContextRecipe: () => {
      const recipe = buildRaceContextRecipe(seedItems, withContext, seedMode);
      return recipe ? JSON.stringify(recipe) : undefined;
    },
    getWithContext: () => withContext,
    getSeedMode: () => seedMode,
    getCheckedTurnIds: () => checkedTurnIds,
    setContextState: ({ withContext: wc, seedMode: sm }) => {
      setWithContext(wc);
      setSeedMode(sm);
    },
    transport: distillTransport,
  });
  useEffect(() => {
    setUserPromptForSeed(distill.userAuthoredPrefix);
  }, [distill.userAuthoredPrefix]);
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy | undefined>(undefined);
  const [designateComment, setDesignateComment] = useState('');
  const [maxRepairRounds, setMaxRepairRounds] = useState<RaceMaxRepairRounds>(DEFAULT_MAX_REPAIR_ROUNDS);
  const [starting, setStarting] = useState(false);
  const [presetManagerOpen, setPresetManagerOpen] = useState(false);
  const rawAuditPresets = raceDefaults?.auditRolePresets;
  const effectiveAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, lang),
    [rawAuditPresets, lang],
  );
  const auditorFallback = useMemo(() => {
    const base = raceDefaults?.roles?.auditor;
    return {
      engine: base?.engine ?? engineOrder[0] ?? 'codex',
      modelId: base?.modelId ?? '',
      effort: base?.effort,
    };
  }, [raceDefaults?.roles?.auditor, engineOrder]);
  const auditorCtrl = useRaceAuditorSelectionController({
    presets: effectiveAuditPresets,
    fallback: auditorFallback,
    engineOrder,
    availability,
    allowDuplicates: true,
    initialPresetIds: raceDefaults?.rememberedAuditorPresetIds ?? raceDefaults?.defaultAuditorPresetIds ?? [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
  });
  // 任务附件（图片缩略图 + 文件胶囊）：粘贴/拖放/系统选文件三条链路，
  // 与 Composer 同款；发令时随双选手规划回合发给引擎。
  const {
    attachments,
    addFiles,
    onDrop,
    onPaste,
    removeAttachment,
    clear: clearAttachments,
  } = useAttachmentDraftPipeline({
    revokeOnUnmount: true,
    pastedImageLabel: t('pastedImage'),
  });
  const [lightbox, setLightbox] = useState<number | null>(null);
  // useLayerTransition 离场期间不卸载子树：每次重新打开递增 key 重置 ContextSeedEditor 局部展开/编辑态。
  const [seedEditorKey, setSeedEditorKey] = useState(0);
  // 图片附件（画廊顺序与缩略图一致）。
  const imageAtts = attachments.filter((a) => a.isImage);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  // AI 初审滑动胶囊：测量选中按钮位置，用 transform/宽度过渡实现平移而非瞬移（同新会话页引擎切换）。
  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[preJudgeMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [preJudgeMode]);

  // 打开时从「设置 → 赛马」预填各角色默认（空模型/空档位由下方
  // 补默认 effect 接管 → 引擎设置默认 → 目录默认 → 可选最高档），C 开关也跟设置。
  useEffect(() => {
    if (!open) {
      setDistillProbeReady(false);
      return;
    }
    setSeedEditorKey((k) => k + 1);
    const mergedPrefill = setupPrefill
      ? setupPrefill
      : cloneSource
        ? {
            mode: cloneSource.mode,
            sourcePlan: cloneSource.sourcePlan,
            cloneFromBundleRef: cloneSource.cloneFromBundleRef,
            cloneHasTextBasis: cloneSource.cloneHasTextBasis,
            promptDerived: cloneSource.promptDerived,
          }
        : null;
    launch.resetFromPrefill(mergedPrefill);
    setDistillProbeReady(true);
    setSourcePlanExpanded(false);
    const nextIncludeC = cloneSource ? cloneSource.includeC : (raceDefaults?.enableRacerC ?? false);
    const nextPreJudgeMode = cloneSource ? cloneSource.preJudgeMode : (raceDefaults?.defaultPreJudgeMode ?? 'off');
    const rawStrategy = cloneSource ? cloneSource.designateStrategy : raceDefaults?.defaultDesignateStrategy;
    setIncludeC(nextIncludeC);
    setPreJudgeMode(nextPreJudgeMode);
    setDesignateStrategy(rawStrategy);
    setDesignateComment(cloneSource?.designateComment ?? '');
    setMaxRepairRounds(
      cloneSource
        ? sanitizeRaceMaxRepairRounds(cloneSource.maxRepairRounds)
        : sanitizeRaceMaxRepairRounds(raceDefaults?.defaultMaxRepairRounds),
    );
    if (cloneSource) {
      setPrompt('');
      setUserPromptForSeed('');
    }
    // 每场赛马任务不同 —— 重开面板时清空上一场的附件草稿。
    clearAttachments();
    const rs = cloneSource ? cloneSource.roles : (raceDefaults?.roles ?? {});
    setRoles(() => {
      const next = { ...DEFAULT_ROLES };
      for (const r of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
        const d = rs[r];
        if (d) {
          const preset = sanitizeRaceRoleAgentPreset(r, d.engine, d.agentPreset);
          next[r] = {
            engine: d.engine,
            modelId: d.modelId ?? '',
            effort: d.effort ?? '',
            ...(r === 'builder' && engineSupportsAgentPreset(d.engine) ? { agentPreset: preset ?? 'standard' } : {}),
          };
        }
      }
      return next;
    });
    const cloneAuditorRoles = cloneSource
      ? AUDITOR_ROLES.filter((r) => Boolean(cloneSource.roles[r]))
      : [];
    if (cloneSource && cloneAuditorRoles.length > 0) {
      const overrides: Partial<Record<AuditorRole, { engine: EngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      const ids: string[] = [];
      for (const ar of cloneAuditorRoles) {
        const cfg = cloneSource.roles[ar];
        const binding = cloneSource.auditRoleBindings?.[ar];
        const pid = binding?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
        ids.push(pid);
        if (cfg) {
          overrides[ar] = {
            engine: cfg.engine,
            modelId: cfg.modelId ?? '',
            effort: cfg.effort ?? '',
            presetId: pid,
          };
        }
      }
      auditorCtrl.reset(ids, overrides);
    } else {
      const preferredIds = sanitizeAuditorPresetIds(
        raceDefaults?.rememberedAuditorPresetIds ?? raceDefaults?.defaultAuditorPresetIds,
        rawAuditPresets,
        { allowDuplicates: true, minCount: 1, maxCount: 3, fallbackToGeneral: true },
      );
      auditorCtrl.reset(preferredIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cloneSource, setupPrefill]);

  // 同步审计槽位草稿到 roles（保持 modelId/effort 默认物化走同一套 reconcileConcreteDrafts）。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const slot of auditorCtrl.slots) {
        const cur = next[slot.role];
        if (cur.engine !== slot.engine || cur.modelId !== slot.modelId || cur.effort !== slot.effort) {
          next[slot.role] = { engine: slot.engine, modelId: slot.modelId, effort: slot.effort };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, auditorCtrl.slots]);

  // 目录或引擎默认配置到达后补默认：按「引擎设置默认 → 目录默认」物化。
  useEffect(() => {
    if (!open) return;
    const activeRoles = [...RACE_ROLES, ...auditorCtrl.slots.map((s) => s.role), 'preJudge'] as RaceRole[];
    setRoles((prev) => reconcileConcreteDrafts(prev, [...new Set(activeRoles)]));
  }, [open, reconcileConcreteDrafts, auditorCtrl.slots]);

  const { mounted, stage } = useLayerTransition(open, MODAL_DURATION);

  if (!mounted) return null;
  const cwd = activeMeta?.chatMode === 'work' ? activeMeta.cwd : (cloneSource?.cwd ?? '');
  const sameCwdRaces = sameCwdActiveRaces(Object.values(races), cwd);
  // 用户此前没有提问 → 不展示摘录选项（没有可带的东西）。
  const hasUserMessages = !!parentMessages?.some((m) => m.kind === 'user');
  // 仅展示当前工作流模式实际参与的角色（规划系在 build_audit/audit_repair 隐藏，执行/审计在 plan_only 隐藏）。
  const activeAuditorRolesList = launch.showAuditorSection ? auditorCtrl.slots.map((s) => s.role) : [];
  const visibleRoles = [...launch.visibleNonAuditorRoles, ...activeAuditorRolesList];
  const auditorRoleLabels: Partial<Record<RaceRole, string>> = {};
  const auditorRoleExtras: Partial<Record<RaceRole, JSX.Element>> = {};
  auditorCtrl.slots.forEach((slot, idx) => {
    const label = activeAuditorRolesList.length === 1 ? t('raceRoleAuditor') : t('raceAuditorSlotTitle', { n: idx + 1 });
    auditorRoleLabels[slot.role] = label;
    auditorRoleExtras[slot.role] = (
      <AuditRolePicker
        value={slot.presetId}
        presets={effectiveAuditPresets}
        ariaLabel={label}
        onChange={(nextPresetId) => {
          auditorCtrl.setPreset(slot.role, nextPresetId);
        }}
      />
    );
  });
  const validDesignateStrategies = launch.validDesignateStrategies;
  const convergedDesignateStrategy =
    designateStrategy && validDesignateStrategies.includes(designateStrategy) ? designateStrategy : undefined;

  /** 共用行组件的字段变更入口：引擎/模型要连带重算默认模型与思考档。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
    const nextRoleDraft = applyConcreteRoleChange(role, roles[role], p, {
      editablePreset: true,
      preserveLockedPreset: false,
    });
    setRoles((prev) => ({
      ...prev,
      [role]: nextRoleDraft,
    }));
    if (AUDITOR_ROLES.includes(role as AuditorRole)) {
      auditorCtrl.patchConfig(role as AuditorRole, {
        engine: nextRoleDraft.engine,
        modelId: nextRoleDraft.modelId,
        effort: nextRoleDraft.effort,
      });
    }
  };

  const fire = async (forceConcurrentWrite = false): Promise<void> => {
    const text = prompt.trim();
    if (
      !launch.canSubmit({
        prompt: text,
        preJudgeMode,
        designateStrategy: convergedDesignateStrategy,
        checkedContextCount: checkedTurnIds.length,
        hostChanges,
        hasCwd: Boolean(cwd || activeMeta?.id),
        busy: starting,
      })
    ) {
      return;
    }
    setStarting(true);
    try {
      const cfg = Object.fromEntries(
        visibleRoles.map((r) => [
          r,
          {
            engine: roles[r].engine,
            modelId: roles[r].modelId.trim(),
            effort: roles[r].effort || undefined,
            // dsh agent preset（仅 builder 有 UI 可选；选手/裁判/审计留空，
            // 由主进程 resolveRoleMode 硬编码 standard）。逐字段重建 —— 漏了
            // 则桌面发令时 builder 的模式静默丢失。
            ...(roles[r].agentPreset ? { agentPreset: roles[r].agentPreset } : {}),
          },
        ]),
      ) as unknown as RaceRoleConfigs;
      // AI 初审开启时携带 preJudge 角色配置（独立于 judge，避免上下文污染）
      if (launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto')) {
        cfg.preJudge = { engine: roles.preJudge.engine, modelId: roles.preJudge.modelId.trim(), effort: roles.preJudge.effort || undefined };
      }
      // 摘录 = 用户勾选并编辑后的条目（空 → undefined，后端不会拼出空标题）。
      const seed = withContext ? serializeContextSeed(seedItems, lang, seedMode) : '';
      // 与手机同口径：user-only 空窗口省略配方，保留主进程旧兜底；其余选择权威。
      const baseRecipe = (parentMessages?.length ?? 0) > 0 || !withContext || seedMode === 'conversation'
        ? buildRaceContextRecipe(seedItems, withContext, seedMode)
        : undefined;
      // PlanDoc「多模型审辩」进入且保留 sourcePlan 时，从上下文配方剥离该原方案对应回合的助手文本防双注。
      let contextRecipe = baseRecipe;
      if (contextRecipe && launch.critiqueSourceMessageId && launch.hasSourcePlan && parentMessages?.length) {
        const msgIdx = parentMessages.findIndex((m) => m.id === launch.critiqueSourceMessageId);
        if (msgIdx > 0) {
          for (let j = msgIdx - 1; j >= 0; j--) {
            if (parentMessages[j]!.kind === 'user') {
              const turnUserId = parentMessages[j]!.id;
              const prevStrip = contextRecipe.stripAssistantIds ?? [];
              const nextInclude = contextRecipe.includeAssistantIds?.filter((id) => id !== turnUserId);
              const nextDefaultStrip = contextRecipe.defaultStrippedIds?.filter((id) => id !== turnUserId);
              contextRecipe = {
                ...contextRecipe,
                ...(prevStrip.includes(turnUserId) ? {} : { stripAssistantIds: [...prevStrip, turnUserId] }),
                ...(nextInclude && nextInclude.length ? { includeAssistantIds: nextInclude } : { includeAssistantIds: undefined }),
                ...(nextDefaultStrip && nextDefaultStrip.length ? { defaultStrippedIds: nextDefaultStrip } : { defaultStrippedIds: undefined }),
              };
              if (!contextRecipe.includeAssistantIds) delete contextRecipe.includeAssistantIds;
              if (!contextRecipe.defaultStrippedIds) delete contextRecipe.defaultStrippedIds;
              break;
            }
          }
        }
      }
      const paths = attachments.map((a) => a.path);
      const auditRoleBindings = launch.showAuditorSection
        ? buildAuditRoleBindingsMap(
            auditorCtrl.slots.map((slot) => ({
              ...slot,
              engine: roles[slot.role].engine,
              modelId: roles[slot.role].modelId,
              effort: roles[slot.role].effort,
            })),
            rawAuditPresets,
            lang,
          )
        : undefined;
      const baseExtras = launch.buildCreateExtras({ forceConcurrentWrite });
      const createExtras =
        distill.inheritedAttachmentTurnIds !== undefined
          ? { ...baseExtras, inheritedAttachmentTurnIds: [...distill.inheritedAttachmentTurnIds] }
          : baseExtras;
      await startRace(
        text,
        cwd,
        cfg,
        activeMeta?.id,
        seed || undefined,
        launch.showPreJudgeSection ? preJudgeMode : 'off',
        launch.showPreJudgeSection && preJudgeMode === 'designate' ? convergedDesignateStrategy : undefined,
        launch.showPreJudgeSection && preJudgeMode === 'designate' ? designateComment.trim() || undefined : undefined,
        paths.length ? paths : undefined,
        contextRecipe,
        launch.showRepairBudgetSection ? maxRepairRounds : 0,
        auditRoleBindings,
        createExtras,
      );
      launch.setCwdConflictOpen(false);
      setPrompt('');
      setUserPromptForSeed('');
      clearAttachments();
    } catch (err) {
      if (isRaceCwdConflictError(err)) {
        launch.setCwdConflictOpen(true);
        return;
      }
      // 主进程拒绝（选择失效/快照不可用/单宿主并发冲突等）必须可见，不能只剩一次按钮闪烁。
      showToast(
        isRaceHostConflictError(err)
          ? t('raceHostActiveConflictToast')
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setStarting(false);
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失填了一半的发令配置） */
    <OverlaySurface
      mode="window"
      z="z-40"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      onEscape={closeSetup}
      source="race.setup"
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[86vh] w-[720px] flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-3 flex shrink-0 items-center justify-between">
          <span className="flex items-center gap-2 text-sm font-semibold"><RaceHorse size={16} className="shrink-0" />{t('raceSetupTitle')}</span>
          <button onClick={closeSetup} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
        <OnboardingTipBanner
          storageKey="cyberslots:race-tip-dismissed"
          text={t('onboardingTipRace')}
          className="mb-3"
          testId="race-setup-onboarding-tip"
        />

        {/* 4 档工作流模式选择器 */}
        <div className="mb-3">
          <div
            role="radiogroup"
            aria-label={t('raceModeLabel')}
            className="grid grid-cols-4 gap-1 rounded-xl border border-line bg-bg-panel p-1"
          >
            {launch.modes.map((m) => {
              const active = launch.mode === m;
              return (
                <Tip key={m} content={t(`raceModeHint_${m}`)} side="bottom" maxWidth={360}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-race-mode-option={m}
                    onClick={() => launch.setMode(m)}
                    className={`w-full rounded-lg px-2 py-1.5 text-[12px] transition ${
                      active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t(`raceMode_${m}`)}
                  </button>
                </Tip>
              );
            })}
          </div>
        </div>

        <div
          data-race-prompt-card
          onDrop={onDrop}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          className="mb-2 rounded-xl border border-line bg-bg-input transition focus-within:border-accent"
        >
          {/* 附件条：图片缩略图（点击放大，悬停 × 移除）+ 文件胶囊 */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pt-3">
              {attachments.map((a) =>
                a.isImage ? (
                  <ImageThumb key={a.path} att={a} onOpen={() => setLightbox(imageAtts.indexOf(a))} onRemove={() => removeAttachment(a.path)} />
                ) : (
                  <span
                    key={a.path}
                    className="inline-flex max-w-52 items-center gap-1.5 rounded-lg bg-bg-panel/85 px-2 py-1 text-[11.5px] text-ink-soft"
                  >
                    <FileTypeIcon name={a.name} size={12} />
                    <span className="truncate" title={a.path}>{a.name}</span>
                    <IconButton
                      bare
                      label={t('removeAttachment')}
                      onClick={() => removeAttachment(a.path)}
                      className="flex shrink-0 items-center justify-center rounded-full p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <X size={10} />
                    </IconButton>
                  </span>
                ),
              )}
            </div>
          )}
          <textarea
            ref={promptInputRef}
            autoFocus
            value={prompt}
            onChange={(e) => distill.handlePromptChange(e.target.value)}
            onCompositionStart={distill.onCompositionStart}
            onCompositionEnd={(e) => distill.onCompositionEnd(e.currentTarget.value)}
            onPaste={onPaste}
            placeholder={
              launch.mode === 'full'
                ? t('raceSetupPromptPlaceholder')
                : t(`racePromptPlaceholder_${launch.mode}`)
            }
            className="no-scrollbar min-h-24 w-full resize-y bg-transparent px-3 py-2.5 text-[13px] text-ink outline-none placeholder:text-ink-faint"
          />
          <div className="flex items-center gap-1.5 px-2 pb-2">
            <IconButton
              bare
              label={t('addFiles')}
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Paperclip size={14} />
            </IconButton>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files ?? []);
                if (list.length) addFiles(list);
                e.target.value = '';
              }}
            />
            <PromptTextInsertButton
              value={prompt}
              targetRef={promptInputRef}
              onChange={distill.handlePromptChange}
              disabled={starting}
              allowManage={false}
            />
          </div>
          {activeMeta?.id && (
            <div className="px-3 pb-2">
              <RaceDistillReceipt
                status={distill.status}
                showTrigger={!launch.hasSourcePlan && checkedTurnIds.length > 0}
                hasPendingOffer={Boolean(distill.pendingOffer)}
                canUndo={distill.canUndo}
                confirmRedistillPending={distill.confirmRedistillPending}
                pendingConfirmCount={distill.pendingConfirmCount}
                error={distill.error}
                disabled={starting}
                onStart={() => void distill.startDistill()}
                onConfirmRedistill={() => void distill.startDistill({ confirmOverwrite: true })}
                onDismissConfirmRedistill={distill.dismissConfirmRedistill}
                onCancel={() => void distill.cancelDistill()}
                onUndo={distill.undoDistill}
                onApplyOffer={distill.applyOffer}
                onDismissOffer={distill.dismissOffer}
                onJumpPendingConfirm={
                  distill.pendingConfirmRange
                    ? () => {
                        const range = distill.pendingConfirmRange;
                        const el = promptInputRef.current;
                        if (!range || !el) return;
                        el.focus();
                        try {
                          el.setSelectionRange(range.start, range.end);
                          const ratio = range.start / Math.max(1, el.value.length);
                          el.scrollTop = Math.max(0, Math.floor(el.scrollHeight * ratio - el.clientHeight * 0.25));
                        } catch {
                          /* ignore */
                        }
                      }
                    : undefined
                }
              />
            </div>
          )}
          {launch.showSourcePlanInput && (
            <div className="mb-2.5 space-y-1.5 px-3">
              {launch.hasSourcePlan && (
                <RaceSourcePlanBar
                  label={
                    launch.mode === 'build_audit'
                      ? t('raceSourcePlanBuildLabel')
                      : t('raceSourcePlanCritiqueLabel')
                  }
                  summary={`${launch.sourcePlan.trim().slice(0, 48)}${launch.sourcePlan.trim().length > 48 ? '…' : ''}`}
                  expanded={sourcePlanExpanded}
                  body={launch.sourcePlan}
                  onToggleExpand={() => setSourcePlanExpanded((v) => !v)}
                  onRemove={() => launch.setSourcePlan('')}
                />
              )}
              {(!launch.hasSourcePlan || sourcePlanExpanded) && (
                <div>
                  {!launch.hasSourcePlan && (
                    <div className="mb-1 text-[11.5px] font-medium text-ink-soft">
                      {launch.mode === 'build_audit'
                        ? t('raceSourcePlanBuildLabel')
                        : t('raceSourcePlanCritiqueLabel')}
                    </div>
                  )}
                  <textarea
                    data-testid="race-setup-source-plan"
                    value={launch.sourcePlan}
                    onChange={(e) => launch.setSourcePlan(e.target.value)}
                    placeholder={
                      launch.mode === 'build_audit'
                        ? t('raceSourcePlanBuildPlaceholder')
                        : t('raceSourcePlanPlaceholder')
                    }
                    rows={4}
                    className="no-scrollbar w-full resize-y rounded-lg bg-bg-panel/75 px-3 py-2 text-[12.5px] text-ink outline-none transition placeholder:text-ink-faint focus:bg-bg-panel"
                  />
                </div>
              )}
            </div>
          )}
          {cloneSource && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-ink-faint">
              <span>{t('raceClonePrefillHint')}</span>
              {cloneSource.prompt.trim() && prompt !== cloneSource.prompt && (
                <button
                  type="button"
                  onClick={() => {
                    distill.invalidateAnchor();
                    setPrompt(cloneSource.prompt);
                  }}
                  className="inline-flex items-center gap-1 rounded-full bg-bg-panel/85 px-2.5 py-0.5 text-[11px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  <CopyPlus size={11} />
                  <span>{t('raceCloneFillLastPrompt')}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div>
          <RaceRoleColumns />
          <RaceRoleRows
            roles={visibleRoles}
            values={roles}
            modelOptions={modelOptions}
            effectiveModelOptions={effectiveModelOptions}
            resolveTarget={resolveTarget}
            engineOrder={engineOrder}
            availability={availability}
            roleLabels={auditorRoleLabels}
            roleExtra={auditorRoleExtras}
            onChange={onRowChange}
          />
        </div>

        {(launch.showRacerCToggle || launch.showAuditorSection || launch.showRepairBudgetSection) && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          {launch.showRacerCToggle && (
          <label className="flex cursor-pointer select-none items-center gap-2 text-[12px] text-ink-soft">
            <input
              type="checkbox"
              checked={includeC}
              onChange={(e) => {
                setIncludeC(e.target.checked);
              }}
            />
            {t('raceEnableRacerC')}
          </label>
          )}
          {(launch.showAuditorSection || launch.showRepairBudgetSection) && (
          <div data-race-setup-secondary-controls className="ml-auto flex shrink-0 items-center gap-3">
          {launch.showAuditorSection && (
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[11.5px] font-medium text-ink-soft">{t('raceAuditorCountLabel')}</span>
            <div
              role="radiogroup"
              aria-label={t('raceAuditorCountLabel')}
              className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-bg-panel p-0.5"
            >
              {([1, 2, 3] as const).map((n) => {
                const active = auditorCtrl.count === n;
                return (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-race-auditor-count={n}
                    onClick={() => auditorCtrl.setCount(n)}
                    className={`min-w-[24px] rounded-md px-2 py-0.5 text-[11px] transition ${
                      active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t('raceAuditorCountOption', { n })}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => setPresetManagerOpen(true)}
              data-race-setup-manage-presets=""
              className="rounded-lg px-2 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              {t('raceAuditorManagePresets')}
            </button>
          </div>
          )}
          {launch.showRepairBudgetSection && (
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[11.5px] font-medium text-ink-soft">{t('raceRepairBudgetLabel')}</span>
            <NumberRollerPicker
              options={RACE_MAX_REPAIR_OPTIONS}
              value={maxRepairRounds}
              onChange={(rounds) => setMaxRepairRounds(sanitizeRaceMaxRepairRounds(rounds))}
              ariaLabel={t('raceRepairBudgetLabel')}
              formatValue={(rounds) => t('raceRepairRoundOption', { n: rounds })}
              itemWidth={lang === 'en' ? 76 : 48}
            />
          </div>
          )}
          </div>
          )}
        </div>
        )}

        {hasUserMessages && seedItems.length > 0 && (
          <ContextSeedEditor
            key={seedEditorKey}
            items={seedItems}
            enabled={withContext}
            recipients={
              launch.participatesInPlanning
                ? seedReceiverRoles({
                    racerC: includeC,
                    preJudge: launch.showPreJudgeSection && (preJudgeMode === 'suggest' || preJudgeMode === 'auto'),
                  })
                : (['builder', ...activeAuditorRolesList] as RaceRole[])
            }
            lang={lang}
            mode={seedMode}
            onToggleEnabled={setWithContext}
            onModeChange={setSeedMode}
            onToggle={onToggleSeedItem}
            onEdit={onEditSeedItem}
            onToggleAll={onToggleAllSeedItems}
            onToggleAssistant={onToggleSeedAssistant}
          />
        )}

        {sameCwdRaces.length > 0 && (
          <div
            data-testid="race-setup-cwd-notice"
            className="mt-2 flex items-start gap-2 rounded-xl border border-warn/35 bg-warn/10 px-3 py-1.5 text-[11.5px] text-ink-soft"
          >
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" />
            <span>{t('raceCwdActiveNotice', { n: sameCwdRaces.length })}</span>
          </div>
        )}

        {launch.cwdConflictOpen && (
          <CwdWriteConflictStrip
            busy={starting}
            onWait={() => launch.setCwdConflictOpen(false)}
            onProceed={() => void fire(true)}
          />
        )}

        {/* AI 初审 —— 仅规划参与模式展示 */}
        {launch.showPreJudgeSection && (
        <div className="mt-3">
          <div className="mb-2 text-[12px] font-medium text-ink-soft">{t('racePreJudgeLabel')}</div>
          <div className="seg-track relative flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
            {preJudgePill && (
              <div
                className="seg-pill pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-200 ease-spring"
                style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
              />
            )}
            {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                ref={(el) => { preJudgeTabRefs.current[mode] = el; }}
                data-active={preJudgeMode === mode}
                title={t(`racePreJudgeTooltip_${mode}`)}
                onClick={() => {
                  setPreJudgeMode(mode);
                  if (mode === 'designate') {
                    setDesignateStrategy((prev) => {
                      const check = launch.convergeDesignateStrategy(prev);
                      return check.status === 'valid' ? check.strategy : undefined;
                    });
                  }
                }}
                className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12px] transition ${preJudgeMode === mode
                  ? 'font-semibold text-ink'
                  : 'text-ink-soft hover:text-ink'
                  }`}
              >
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                </span>
              </button>
            ))}
          </div>
          {/* preJudge 角色配置行（仅 suggest/auto 显示）—— 与主角色表同一行组件，
              dsh 引擎下固定标准模式的说明收进角色名 Tip（契约 261 含初审）。 */}
          {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
            <div className="mt-2">
              <RaceRoleRows
                roles={['preJudge']}
                values={roles}
                modelOptions={modelOptions}
                effectiveModelOptions={effectiveModelOptions}
                resolveTarget={resolveTarget}
                engineOrder={engineOrder}
                availability={availability}
                onChange={onRowChange}
              />
            </div>
          )}
          {preJudgeMode === 'designate' && (
            <div className="mt-2">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px] font-medium text-ink-soft">
                <span>{t('raceDesignateStrategyLabel')}</span>
                {!convergedDesignateStrategy && (
                  <span className="text-[11px] font-normal text-warn">{t('raceDesignateNeedsReselect')}</span>
                )}
              </div>
              <div className={`mb-2 grid gap-2 ${validDesignateStrategies.length > 4 ? 'grid-cols-3' : 'grid-cols-2'}`}>
                {validDesignateStrategies.map((st) => (
                  <button
                    key={st}
                    onClick={() => setDesignateStrategy(st)}
                    className={`rounded-xl border px-3 py-2 text-[12px] transition ${
                      convergedDesignateStrategy === st
                        ? 'border-accent bg-accent-soft font-semibold text-accent'
                        : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    {adoptStrategyLabel(t, st)}
                  </button>
                ))}
              </div>
              <textarea
                value={designateComment}
                onChange={e => setDesignateComment(e.target.value)}
                placeholder={t('raceDesignateCommentPlaceholder')}
                className="min-h-12 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
              />
            </div>
          )}
        </div>
        )}
        </div>

        <div className="mt-3 flex shrink-0 items-center justify-end">
          <button
            disabled={
              !launch.canSubmit({
                prompt,
                preJudgeMode,
                designateStrategy: convergedDesignateStrategy,
                checkedContextCount: checkedTurnIds.length,
                hostChanges,
                hasCwd: Boolean(cwd || activeMeta?.id),
                busy: starting,
              })
            }
            onClick={() => void fire(false)}
            className="flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-30"
          >
            {starting ? <BrandSpinner size={13} color="#fff" /> : <Flag size={13} />} {starting ? t('raceFiring') : t('raceFire')}
          </button>
        </div>
        <Lightbox
          srcs={draftLightboxSlots(imageAtts)}
          index={lightbox}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
        {probeSessionId && <RaceHostChangesProbe sessionId={probeSessionId} onChange={setHostChanges} />}
        <AuditRoleManagerDialog
          open={presetManagerOpen}
          onClose={() => setPresetManagerOpen(false)}
          rawPresets={rawAuditPresets}
          lang={lang}
          availability={availability}
          onCommit={(patch) => {
            const cur = useChatStore.getState().settings;
            const curRace = cur?.race ?? { enableRacerC: false, roles: {} };
            void useChatStore.getState().saveSettings({
              race: {
                ...curRace,
                ...(patch.auditRolePresets ? { auditRolePresets: patch.auditRolePresets } : {}),
                ...(patch.deleteAuditRolePresetIds?.length
                  ? { deleteAuditRolePresetIds: patch.deleteAuditRolePresetIds }
                  : {}),
              } as unknown as NonNullable<typeof cur>['race'],
            });
          }}
        />
      </div>
    </OverlaySurface>
  );
}
