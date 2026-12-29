/**
 * raceDistill — 通道 A（异步需求提炼器）跨端共享契约（零平台/Node/DOM 依赖）。
 *
 * 供 main/app、main/race、preload、renderer 与 mobile 共同消费，杜绝跨层反向引用。
 */

import type { RaceWorkflowMode } from './raceFlow';
import type { EngineId } from './types';

export type RaceDistillStatus = 'running' | 'done' | 'error' | 'cancelled' | 'contaminated';

export interface RaceDistillStartRequest {
  hostSessionId: string;
  mode: RaceWorkflowMode;
  launchRunId: string;
  /** 序列化或结构化上下文配方（同 `RaceContextRecipe` JSON 形态）。 */
  contextRecipe?: string;
  /** 用户在主框手写的补充需求前缀（不含系统自动生成的草稿块）。 */
  userPrefix?: string;
  /** 上一版提炼草稿（重提炼时传入，供模型保留用户意图）。 */
  previousDraft?: string;
  /** 用户在草稿块内的局部修改（`<user_edits>` 安全包裹）。 */
  userEdits?: string;
  /** 可选指定引擎/模型/思考档（省略则跟随宿主会话并自动降一档思考）。 */
  engine?: EngineId;
  modelId?: string;
  effort?: string;
}

export interface RaceDistillJobSnapshot {
  taskId: string;
  hostSessionId: string;
  mode: RaceWorkflowMode;
  launchRunId: string;
  status: RaceDistillStatus;
  spec?: string;
  specHash?: string;
  pendingConfirmCount?: number;
  /** 本次提炼覆盖的历史对话轮数（用于回执展示）。 */
  sourceTurnCount?: number;
  /** 本次提炼关联的随行参考图片数（与 `[图 N]` 编号一致，图片本体不发给提炼器）。 */
  inheritedImageCount?: number;
  warnings?: string[];
  error?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * `race.distill` 领域推送与远程事件载荷。
 * 顶层强制携带 `hostSessionId` + `taskId`，与 `REMOTE_EVENT_CONTRACTS['race.distill']`
 * 的 `keyFields: ['hostSessionId', 'taskId']` 及 `dedupeKeyForRemoteEvent` 精确对齐。
 */
export interface RaceDistillEvent {
  hostSessionId: string;
  taskId: string;
  launchRunId: string;
  mode: RaceWorkflowMode;
  status: RaceDistillStatus;
  snapshot: RaceDistillJobSnapshot;
  ts: number;
}
