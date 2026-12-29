/**
 * sessionPolicy — 会话生命周期策略的单一真源（纯函数）。
 *
 * 把「赛马角色 / sidechat 分支如何改变会话生命周期语义」收敛到一处：
 * SessionManager 只问策略，不再散落内联 `meta.raceId` 判断。本模块只描述
 * **生命周期语义**（是否隐藏 / 无人值守 / 可重试 / 可挂起 / 可归档 / 可迁移 /
 * 计入用量归并 / 挂接家族），不承载赛马业务本身 —— 结果卡交付、家族挂接写入、
 * 用量归并计算仍由各自模块负责，这里只给出「是否参与」的布尔位。
 *
 * 语义（不得静默改判，改动属行为变更需产品裁决）：
 *  - 赛马角色会话（raceId 有值）：侧栏/列表隐藏、无人值守自动放行权限与计划
 *    审批、用量归并不计入自身（角色会话的消耗归并到宿主）、家族挂接宿主；
 *    同时禁止回合自动重试、空闲挂起、归档与迁移到隔离 worktree —— 它们由
 *    赛马编排器驱动，生命周期必须随赛马收官自然结束。
 *  - sidechat 分支：可见（只活在右侧面板）且可重试/归档/迁移，但**不可空闲
 *    挂起**（阅后即焚的临时分支，进程不应被配置变更或空闲 sweep 杀掉），并且
 *    固定为只读侧聊分支（访问控制位全部锁定为只读；运行期不可通过权限档 / 父会话
 *    auto/yolo/unattended / IPC / RPC / 热配置放宽）。
 *  - 其余普通会话：全部放行（行为与此前完全一致）。
 */

export type DerivedSessionKind = 'raceRole' | 'xagent' | 'specDistill';

export type SessionToolAccess = 'full' | 'read-only' | 'none';
export type SessionReadOnlyPromptProfile = 'sidechat' | 'none';

export interface SessionPolicyInput {
  raceId?: string;
  sidechat?: boolean;
  derivedKind?: DerivedSessionKind;
}

export type SessionAccessMode = 'read-only' | 'read-write';

export interface SessionPolicy {
  /** 访问模式：sidechat 分支与 specDistill 均固定只读，其余普通会话/赛马/xagent 保持可写。 */
  accessMode: SessionAccessMode;
  /** 工具面能力档：普通/赛马/xagent='full'；sidechat='read-only'；specDistill='none'（全禁工具）。 */
  toolAccess: SessionToolAccess;
  /** 只读系统指令注入画像：仅 sidechat 注入 READONLY_SYSTEM_INSTRUCTION，specDistill 不注入。 */
  readOnlyPromptProfile: SessionReadOnlyPromptProfile;
  /** 是否在路由层前置静默屏蔽审批/提问交互并交本地订阅器销毁重试（specDistill 专属）。 */
  autoRejectInteractions: boolean;
  /** 纯内存临时会话：跳过 sessions.json / messages journal+snapshot 落盘与 LRU 淘汰（specDistill 专属）。 */
  ephemeral: boolean;
  /** 静默会话：跳过桌面通知（sidechat / xagent / specDistill）。 */
  silent: boolean;
  /** 是否允许切换权限档 / Plan 开关（只读分支不可变）。 */
  modeMutable: boolean;
  /** 是否允许注入内置 MCP 宿主工具（browser/computer/agents/sessions）。 */
  allowBuiltinMcp: boolean;
  /** 是否允许挂载用户外部 MCP 服务器。 */
  allowExternalMcp: boolean;
  /** 是否允许计划实施 / 批注重审 / 写控制面操作（goal/swarm/tower/worktree/commit）。 */
  allowWriteControlOps: boolean;
  /** 是否允许文件级回退/接受（纯消息回退不受限）。 */
  allowFileRollback: boolean;
  /** 列表/侧栏隐藏（赛马角色或跨引擎派生会话）。 */
  hidden: boolean;
  /** 自动放行权限/计划审批。 */
  unattended: boolean;
  /** 允许回合自动重试。 */
  retryable: boolean;
  /** 允许空闲挂起适配器。 */
  suspendable: boolean;
  /** 允许归档。 */
  archivable: boolean;
  /** 允许迁移到隔离 worktree。 */
  worktreeMigratable: boolean;
  /** 用量归并不计入自身（派生会话消耗归并到宿主）。 */
  usageRollupExcluded: boolean;
  /** 家族挂接宿主。 */
  familyLinked: boolean;
  /** 变更台账自动上卷到父会话（赛马角色与 XAgent 派生会话；排除普通/fork/切引擎/sidechat）。 */
  changesRollupToParent: boolean;
}

/** 按会话标记推导生命周期策略（唯一入口）。 */
export function sessionPolicyFor(input: SessionPolicyInput): SessionPolicy {
  // `raceId` 有值 = 赛马角色会话；空串按「没有」处理（与旧内联判断同口径）。
  const raceRole = !!input.raceId || input.derivedKind === 'raceRole';
  const xagent = !raceRole && input.derivedKind === 'xagent';
  const specDistill = !raceRole && !xagent && input.derivedKind === 'specDistill';
  const derived = raceRole || xagent || specDistill;
  const sidechat = input.sidechat === true;
  const readOnly = sidechat || specDistill;
  const toolAccess: SessionToolAccess = specDistill ? 'none' : sidechat ? 'read-only' : 'full';
  const readOnlyPromptProfile: SessionReadOnlyPromptProfile = sidechat ? 'sidechat' : 'none';
  return {
    accessMode: readOnly ? 'read-only' : 'read-write',
    toolAccess,
    readOnlyPromptProfile,
    autoRejectInteractions: specDistill,
    ephemeral: specDistill,
    silent: sidechat || xagent || specDistill,
    modeMutable: !readOnly,
    allowBuiltinMcp: !readOnly,
    allowExternalMcp: !readOnly,
    allowWriteControlOps: !readOnly,
    allowFileRollback: !readOnly,
    hidden: derived,
    // xagent 子代理继承宿主权限档，通过 ApprovalRelay 把审批转发给宿主（非无人值守）。
    // sidechat / specDistill 只读会话永不自动放行（只读优先级高于 auto/yolo/unattended）。
    unattended: raceRole && !readOnly,
    retryable: !derived,
    // sidechat / 派生会话均不参与空闲挂起；其余普通会话放行。
    suspendable: !derived && !sidechat,
    archivable: !derived,
    worktreeMigratable: !derived,
    usageRollupExcluded: derived,
    // specDistill 无家族树节点（parentId 恒 undefined），不挂接家族。
    familyLinked: raceRole || xagent,
    changesRollupToParent: (raceRole || xagent) && !readOnly,
  };
}

/** R1 唯一真源：隐藏派生会话判定（raceRole / xagent / specDistill）。 */
export function isHiddenDerivedSession(input: SessionPolicyInput): boolean {
  return sessionPolicyFor(input).hidden;
}

/** R1 唯一真源：静默会话判定（跳过桌面通知：sidechat / xagent / specDistill）。 */
export function isSilentDerivedSession(input: SessionPolicyInput): boolean {
  return sessionPolicyFor(input).silent;
}
