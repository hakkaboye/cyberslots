import type { AntigravityConfigSnapshot } from './antigravity';
import type { AcpAggregateConfigSnapshot } from './customAcp';
import type { ProbeFreshnessState } from './engineAuth';
import type {
  ClaudeConfigSnapshot,
  CodexConfigSnapshot,
  DshConfigSnapshot,
  KimiConfigSnapshot,
  OmpConfigSnapshot,
  OpencodeConfigSnapshot,
  PiConfigSnapshot,
} from './types';

export interface EngineConfigsSnapshot {
  kimi: KimiConfigSnapshot;
  codex: CodexConfigSnapshot;
  opencode: OpencodeConfigSnapshot;
  omp: OmpConfigSnapshot;
  antigravity: AntigravityConfigSnapshot & { probeState?: ProbeFreshnessState };
  claude: ClaudeConfigSnapshot;
  dsh: DshConfigSnapshot;
  pi: PiConfigSnapshot;
  /** 叠加于 readEngineConfigs 的自定义 ACP 聚合摘要（不占内置 EngineProbeStore 槽位）。 */
  acp?: AcpAggregateConfigSnapshot;
}
