import type { EngineManifest } from './manifest';

/**
 * 通用自定义 ACP 引擎清单（`kind: 'custom-acp'`，T2 核心面）。
 *
 * 所有能力声明均为对任意合规 ACP v1 CLI 恒成立的诚实基线：
 * - `permissionModes` 仅声明 `default` / `yolo`（宿主侧对上报 `request_permission` 裁决）；
 * - `permissionSwitchEffect` 为 `'live-allow-once'`（字面量供 AST 审计解析）；
 * - `modelSwitchEffect` 为 `'next-turn'`（字面量供 AST 审计解析；Phase 1 禁用模型切换）；
 * - `mcpToolSupport` 为 `'unsupported'`（Phase 1 零 MCP 注入，`McpEngineId` 维持 8 成员）。
 */
export const ACP_MANIFEST = {
  id: 'acp',
  kind: 'custom-acp',
  label: '自定义 ACP',
  shortLabel: 'ACP',
  tier: 2,
  hintKey: 'engineHintAcp',
  pseudoWsKey: 'enginePseudoWsAcp',
  permissionEffectKey: 'settingEffectPermAcp',
  trustConsequenceKey: 'trustConsequenceAcp',
  mcpToolSupport: 'unsupported',
  planModeSupport: true,
  supportsAgentPreset: false,
  planStreamsAsText: false,
  planReviewCarriesNote: false,
  planReviewNoteStrategy: 'none',
  systemPromptInjection: 'context-seed',
  permissionModes: ['default', 'yolo'],
  permissionSwitchEffect: 'live-allow-once',
  modelSwitchEffect: 'next-turn',
  effortSwitchEffect: 'next-turn',
  modelCatalogSource: 'acp-custom',
  effortStrategy: 'acp-runtime-or-catalog',
  effortControl: 'pill-follow-default',
  defaultEfforts: [],
  stripsModelPrefix: false,
  canonicalizesModelId: false,
  subagentModelSyntax: 'default',
  readOnlySpec: {
    enforcement: 'approval-veto',
    guarantee: 'best-effort',
    requiresTurnGuard: true,
    failClosed: true,
  },
  raceReadOnlyMode: { permissionMode: 'default', planMode: false },
  fiveImageLimit: false,
  toolTerminalSemantics: 'fold-merged',
  turnSettleQuietMs: 2000,
  usageRepairedOnWrite: false,
  unstartedGoalSupported: false,
  goalBlockedIsTerminal: false,
  magicKeywords: false,
  hidesApproxTokens: true,
  glyphScale: 1.0,
  defaultCliChannel: 'native',
  handoverSinglePromptLimit: 32_000,
  overflowCompactSupported: false,
  cwdBoundResume: true,
  worktreeForkNativeCwdSafe: false,
  hydratesRemoteCatalog: false,
  hydratesThinkingFallback: false,
  slashPolicy: { commandSeparator: '/' },
  cliPlanReading: (snap) => ({ installed: snap.acp?.installed ?? false }),
  availableInSnapshot: (snap) => snap.acp?.installed ?? false,
  onboarding: {
    configHint: 'Settings → Custom ACP',
    readStatus: (snap) => ({ status: snap.acp?.installed ? 'ready' : 'missing' }),
  },
} as const satisfies EngineManifest<'acp'>;
