/**
 * remoteMessageRefresh — 跨端「窗外可变消息定向刷新」单一真源。
 *
 * 桌面主进程（`sessionMessageReads` / `raceMessageReads`）与手机端（`messageWindow` /
 * `tailWindowSync`）共享同一份可变消息判定与限额常量，防止双端对「哪些消息仍在演进、
 * 需要随尾窗定向对账」的口径漂移。
 */

/** 单次尾窗定向刷新最多携带的窗外消息 ID 数（去重保序，防请求膨胀）。 */
export const MAX_TAIL_REFRESH_IDS = 32;
/** 服务端受理 `refreshIds` 原始数组长度硬上限（防恶意超大数组 DoS）。 */
export const MAX_TAIL_REFRESH_IDS_RAW = 256;
/** 单条消息 ID 最大长度（与 `beforeId` 一致）。 */
export const MAX_TAIL_REFRESH_ID_LEN = 128;
/** 单次 `refreshed` 投影载荷估算字节上限（2 MiB，远低于 4 MiB 页目标与 32 MiB 中继硬闸）。 */
export const MAX_TAIL_REFRESH_BYTES = 2 * 1024 * 1024;

export interface MutableMessageShape {
  kind: string;
  status?: string;
  streaming?: boolean;
  planDoc?: boolean;
  planImplemented?: boolean;
  sessionLevel?: boolean;
  entries?: ReadonlyArray<{ status?: string }>;
  answeredOptionId?: string;
  multiSelect?: boolean;
  answeredOptionIds?: readonly string[];
  workflow?: { status?: string };
  content?: { workflow?: { status?: string } };
  retry?: { attempt?: number; exhausted?: boolean; recovered?: boolean; cancelled?: boolean };
  raceResult?: { delivered?: boolean; overridden?: boolean; reopened?: boolean };
}

function isActiveToolOrWorkflowStatus(status: string | undefined): boolean {
  return status === 'pending' || status === 'in_progress' || status === 'proposed';
}

/**
 * 判定一条消息（兼容桌面 `UnifiedMessage` 与手机 `RemoteMessage`）是否仍处于可能原地更新的
 * 未定态：
 *  - `tool_call`：原始 status 为 `pending`/`in_progress`（刻意保留 `bgFallbackSettled: true`
 *    的在途卡，直到真实终态落盘后由 `refreshSettledOnly` 单拍带回 stats/durationMs）或活跃 workflow；
 *  - `text`：仍在流式输出，或尚未实施的 `planDoc`；
 *  - `thinking`：仍在流式输出；
 *  - `permission` / `ask_user`：尚未作答；
 *  - `error`：存在未终止的回合自动重试状态；
 *  - `user`：含尚未交付或已重开的赛马结果卡（`raceResult`）。
 */
export function isMutableMessage(msg: MutableMessageShape): boolean {
  switch (msg.kind) {
    case 'tool_call':
      return (
        isActiveToolOrWorkflowStatus(msg.status) ||
        isActiveToolOrWorkflowStatus(msg.workflow?.status ?? msg.content?.workflow?.status)
      );
    case 'text':
      return msg.streaming === true || (msg.planDoc === true && !msg.planImplemented);
    case 'thinking':
      return msg.streaming === true;
    case 'plan':
      return (
        !msg.sessionLevel &&
        Boolean(msg.entries?.some((e) => e.status === 'pending' || e.status === 'in_progress'))
      );
    case 'permission':
      return msg.answeredOptionId === undefined;
    case 'ask_user':
      return msg.answeredOptionId === undefined && !(msg.multiSelect && msg.answeredOptionIds?.length);
    case 'error':
      return Boolean(msg.retry && !msg.retry.exhausted && !msg.retry.recovered && !msg.retry.cancelled);
    case 'user':
      return Boolean(
        msg.raceResult && ((!msg.raceResult.delivered && !msg.raceResult.overridden) || msg.raceResult.reopened),
      );
    default:
      return false;
  }
}

const ESTIMATE_MAX_NODES = 200_000;
const ESTIMATE_MAX_DEPTH = 12;

function estimateNodeBytes(
  value: unknown,
  depth: number,
  budget: { left: number; truncated: boolean },
): number {
  if (budget.left <= 0 || depth > ESTIMATE_MAX_DEPTH) {
    budget.truncated = true;
    return 0;
  }
  budget.left -= 1;
  if (typeof value === 'string') return value.length * 2;
  if (value == null || typeof value === 'boolean') return 0;
  if (typeof value === 'number') return 8;
  if (Array.isArray(value)) {
    let sum = 0;
    for (let i = 0; i < value.length; i += 1) {
      if (budget.left <= 0) {
        budget.truncated = true;
        break;
      }
      sum += estimateNodeBytes(value[i], depth + 1, budget);
    }
    return sum;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    let sum = 0;
    for (const k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
      if (budget.left <= 0) {
        budget.truncated = true;
        break;
      }
      sum += estimateNodeBytes(rec[k], depth + 1, budget);
    }
    return sum;
  }
  return 0;
}

/** 轻量投影载荷体量估算（累加字符串码元×2，不做 `JSON.stringify`；超节点/深度预算保守返回 Infinity）。 */
export function estimateRemotePayloadBytes(value: unknown): number {
  const budget = { left: ESTIMATE_MAX_NODES, truncated: false };
  const bytes = estimateNodeBytes(value, 0, budget);
  return budget.truncated ? Number.POSITIVE_INFINITY : bytes;
}
