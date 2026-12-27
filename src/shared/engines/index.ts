/**
 * 引擎声明式元数据总注册表（双端 + 主进程共享唯一真源）。
 */

import type { EngineId } from '../types';
import { ACP_MANIFEST } from './acp.manifest';
export { ACP_MANIFEST };
import { ANTIGRAVITY_MANIFEST } from './antigravity.manifest';
import { CLAUDE_MANIFEST } from './claude.manifest';
import { CODEX_MANIFEST } from './codex.manifest';
import { DSH_MANIFEST } from './dsh.manifest';
import { KIMI_MANIFEST } from './kimi.manifest';

export {
  kimiKapCatalogAvailable,
  kimiProviderAuthed,
  kimiProviderAuthKind,
  kimiSnapshotAuthed,
  type KimiProviderAuthKind,
} from './kimi.manifest';
import type {
  EffortControlVariant,
  EffortSelectionStrategy,
  EngineManifest,
  PlanReviewNoteStrategy,
  SubagentModelCatalogKind,
  SystemPromptInjectionKind,
} from './manifest';
import { OMP_MANIFEST } from './omp.manifest';
import { OPENCODE_MANIFEST } from './opencode.manifest';
import { PI_MANIFEST } from './pi.manifest';

export type {
  EffortControlVariant,
  EffortSelectionStrategy,
  EngineKind,
  EngineManifest,
  EngineModelCatalogSource,
  EngineOnboardingReading,
  EngineOnboardingSpec,
  EngineReadOnlySpec,
  NativeSlashTrailingSeedMode,
  OnboardingEngineStatus,
  PlanReviewNoteStrategy,
  SlashEnginePolicy,
  SubagentModelCatalogKind,
  SubagentModelSyntaxKind,
  SystemPromptInjectionKind,
} from './manifest';

export const ENGINE_MANIFESTS = {
  kimi: KIMI_MANIFEST,
  codex: CODEX_MANIFEST,
  opencode: OPENCODE_MANIFEST,
  omp: OMP_MANIFEST,
  antigravity: ANTIGRAVITY_MANIFEST,
  claude: CLAUDE_MANIFEST,
  dsh: DSH_MANIFEST,
  pi: PI_MANIFEST,
  acp: ACP_MANIFEST,
} as const satisfies Record<EngineId, EngineManifest>;

export const ENGINE_IDS: readonly EngineId[] = Object.keys(ENGINE_MANIFESTS) as EngineId[];

/** 内置 8 引擎（排除 `kind === 'custom-acp'` 的通用自定义 ACP 引擎族）。 */
export type BuiltInEngineId = {
  [K in EngineId]: (typeof ENGINE_MANIFESTS)[K]['kind'] extends 'builtin' ? K : never;
}[EngineId];

/** 零字面量判别：该引擎是否为自定义 ACP 引擎族（单源读取 manifest.kind）。 */
export function isCustomAcpEngine(engine: EngineId | string | undefined): engine is 'acp' {
  return engineManifest(engine)?.kind === 'custom-acp';
}

/** 零字面量派生内置 8 引擎列表（供 EngineProbeStore / 远端白名单 / 引导 / 版本更新等内置面共用）。 */
export const BUILT_IN_ENGINE_IDS: readonly BuiltInEngineId[] = ENGINE_IDS.filter(
  (id): id is BuiltInEngineId => ENGINE_MANIFESTS[id].kind === 'builtin',
);

export function mapEngineManifests<T>(pick: (m: EngineManifest) => T): Record<EngineId, T> {
  const out = {} as Record<EngineId, T>;
  for (const id of ENGINE_IDS) out[id] = pick(ENGINE_MANIFESTS[id]);
  return out;
}

export function mapPartialEngineManifests<T>(pick: (m: EngineManifest) => T | undefined): Partial<Record<EngineId, T>> {
  const out: Partial<Record<EngineId, T>> = {};
  for (const id of ENGINE_IDS) {
    const val = pick(ENGINE_MANIFESTS[id]);
    if (val !== undefined) out[id] = val;
  }
  return out;
}

export function engineManifest(engine: EngineId | string | undefined): EngineManifest | undefined {
  if (!engine || !Object.hasOwn(ENGINE_MANIFESTS, engine)) return undefined;
  return ENGINE_MANIFESTS[engine as EngineId];
}

export function engineUsesOmpCatalog(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.usesOmpCatalog === true;
}

export function engineUsesOpencodeCatalog(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.usesOpencodeCatalog === true;
}

export function enginePlanReviewNoteStrategy(engine: EngineId | string | undefined): PlanReviewNoteStrategy {
  return engineManifest(engine)?.planReviewNoteStrategy ?? 'none';
}

export function engineSystemPromptInjection(engine: EngineId | string | undefined): SystemPromptInjectionKind {
  return engineManifest(engine)?.systemPromptInjection ?? 'append';
}

export function engineSubagentModelCatalog(engine: EngineId | string | undefined): SubagentModelCatalogKind | undefined {
  return engineManifest(engine)?.subagentModelCatalog;
}

export function engineEffortStrategy(engine: EngineId | string | undefined): EffortSelectionStrategy | undefined {
  return engineManifest(engine)?.effortStrategy;
}

export function engineEffortControl(engine: EngineId | string | undefined): EffortControlVariant {
  return engineManifest(engine)?.effortControl ?? 'pill-follow-default';
}

export function engineAcpEffortCatalog(engine: EngineId | string | undefined): 'antigravity' | undefined {
  return engineManifest(engine)?.acpEffortCatalog;
}

export function engineSupportsOverflowCompact(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.overflowCompactSupported === true;
}

export type CatalogHydrationMode = 'remote-catalog' | 'shared-runtime' | 'cli-probe' | 'static';

export function catalogHydrationMode(engine: EngineId | string | undefined): CatalogHydrationMode {
  const m = engineManifest(engine);
  if (!m) return 'static';
  if (m.sharesOmpRuntimeCatalog) return 'shared-runtime';
  if (m.usesPiProbeCatalog || m.usesAntigravityProbeCatalog || m.usesCatalogProvider) return 'cli-probe';
  if (m.hydratesRemoteCatalog) return 'remote-catalog';
  return 'static';
}

export type AccountPoolKind = 'antigravity' | 'none';

export function accountPoolKind(engine: EngineId | string | undefined): AccountPoolKind {
  return engineManifest(engine)?.antigravityAccountPool === true ? 'antigravity' : 'none';
}

export type LocalArtifactScheme = 'kap-attachment' | 'pdf-inline' | 'file-path';

export function localArtifactScheme(engine: EngineId | string | undefined): LocalArtifactScheme {
  const ch = engineManifest(engine)?.documentChannel;
  if (ch === 'kimiKap') return 'kap-attachment';
  if (ch === 'opencodePdf') return 'pdf-inline';
  return 'file-path';
}
