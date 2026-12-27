/**
 * gitShip — 会话级轻量 Git 收口（Session Change Ship）的纯逻辑与共享类型单一真源。
 *
 * 纪律：遵守 check-reuse R2 —— 仅允许相对路径 import，严禁 React / Electron /
 * Node 内置模块 / 第三方包 / `@shared/*` 自别名。
 */

import { summarizeChanges, type ChangeEntryLike, type ChangeGitState } from './changesVisibility';
import { maskSensitiveInlineText } from './sensitiveText';

export const GIT_STDERR_DETAIL_MAX_BYTES = 32 * 1024;
export const GIT_STDERR_TAIL_MAX_LINES = 5;
export const GIT_STDERR_TAIL_MAX_CHARS = 500;
export const GIT_OTHER_DIRTY_CAP = 500;

export type GitShipErrorCode =
  | 'HOOK_FAILED'
  | 'SIGNING_FAILED'
  | 'AUTH_FAILED'
  | 'HOST_KEY_FAILED'
  | 'NON_FAST_FORWARD'
  | 'PROTECTED_BRANCH'
  | 'NO_COMMITS'
  | 'NO_REMOTE'
  | 'PUSH_TARGET_MISMATCH'
  | 'URL_REMOTE_UPSTREAM'
  | 'PLAN_STALE'
  | 'BRANCH_CHANGED'
  | 'REPO_OP_IN_PROGRESS'
  | 'LOCK_CONTENDED'
  | 'PUSH_IN_PROGRESS'
  | 'TIMEOUT'
  | 'PROBE_FAILED'
  | 'UNKNOWN';

export type GitShipBlockedReason =
  | 'conflict'
  | 'nested-repo'
  | 'rm-cached'
  | 'staged-deleted'
  | 'gitlink-dirty';

export type GitShipNetAction = 'A' | 'M' | 'D' | 'U' | 'T';

export type GitRepoOpKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect';

export interface GitShipClaimant {
  sessionId: string;
  /** 源自活跃会话 meta.title；已删会话省略（UI 回退短 ID）。 */
  title?: string;
  reason: 'ledger' | 'accepted' | 'pending' | 'scanning' | 'inFlight';
}

export interface GitProbeFailure {
  checkoutKey?: string;
  root: string;
  code: 'PROBE_FAILED' | 'MISSING';
  detail: string;
}

export interface GitRepoStatus {
  checkoutKey: string;
  repoLockKey: string;
  checkoutTop: string;
  repoRoot: string;
  isLinkedWorktree: boolean;
  branch: string;
  detached: boolean;
  unborn: boolean;
  hasLocalCommit: boolean;
  headSha?: string;
  opInProgress?: GitRepoOpKind;
  hasUpstream: boolean;
  /** 真实跟踪上游（与 pushRemote/pushBranch 严格分离）。 */
  upstreamRemote?: string;
  upstreamBranch?: string;
  /** 解析出的推送目标（与 §5.4 解析器同源；无合法目标或 pushMismatch 时 undefined）。 */
  pushRemote?: string;
  pushBranch?: string;
  /** true = 存在不一致目标/异名上游/三角流/显式 refspec/push.default=nothing，禁静默误推。 */
  pushMismatch?: boolean;
  pushAhead?: number;
  pushBehind?: number;
  mergeAhead?: number;
  mergeBehind?: number;
  remotes: string[];
  lastCommit?: { hash: string; subject: string };
  dirtyCount: number;
  probeFailed?: boolean;
}

export interface SessionGitStatus {
  repos: GitRepoStatus[];
  nonGitRoots: string[];
  probeFailures: GitProbeFailure[];
  activeCheckoutKey?: string;
  isWorktree: boolean;
}

export interface GitCommitPlanEntry {
  /** 相对 checkoutTop 的 posix 路径。 */
  path: string;
  absPath: string;
  /** 净动作：MD 归 'D'；--no-renames 不产生 'R'。 */
  netAction: GitShipNetAction;
  adds?: number;
  dels?: number;
  /** 结构化 TOCTOU 签名（absent / symlink:... / gitlink:... / file:... / stat:...）。 */
  signature: string;
  gitState?: ChangeGitState;
  externalModified?: boolean;
  claimants?: GitShipClaimant[];
}

export interface GitCommitPlanBlockedItem {
  path: string;
  reason: GitShipBlockedReason;
}

export interface GitCommitPlanRepo {
  status: GitRepoStatus;
  exclusive: GitCommitPlanEntry[];
  sharedOrExternal: GitCommitPlanEntry[];
  worktreeFiles: GitCommitPlanEntry[];
  otherDirty: GitCommitPlanEntry[];
  otherDirtyTotal: number;
  otherDirtyTruncated: boolean;
  blocked: GitCommitPlanBlockedItem[];
}

export interface SessionGitCommitPlan {
  repos: GitCommitPlanRepo[];
  nonGitFileCounts: Record<string, number>;
  shadowUnseenCount: number;
  probeFailures: GitProbeFailure[];
  isWorktree: boolean;
}

export interface GitCommitRequest {
  sessionId: string;
  repos: Array<{
    checkoutKey: string;
    expectedBranch: string;
    /** unborn 传 ''。 */
    expectedHead: string;
    message: string;
    entries: Array<{ path: string; signature: string }>;
  }>;
}

export interface GitCommitRepoResult {
  checkoutKey: string;
  repoLockKey: string;
  branch: string;
  status: 'done' | 'noop' | 'error';
  hash?: string;
  /** post-commit 钩子或 gc --auto 超时，但新 HEAD 提交实际已生成。 */
  postCommitTimeout?: boolean;
  /** 提交已成功，但同步真实 .git/index 失败，需提示用户留意暂存区状态。 */
  indexSyncFailed?: boolean;
  indexSyncError?: string;
  code?: GitShipErrorCode;
  stderrTail?: string;
  detail?: string;
  truncated?: boolean;
}

export interface GitCommitResult {
  results: GitCommitRepoResult[];
}

export interface GitPushRequest {
  sessionId: string;
  repos: Array<{
    checkoutKey: string;
    expectedBranch: string;
    expectedHead: string;
    /** 成对配合 remoteBranch 传入（必须为具名 remote）。 */
    remote?: string;
    /** 短分支名（不含 refs/heads/）。 */
    remoteBranch?: string;
    /** 默认 true；false 时不调 git branch --set-upstream-to。 */
    setUpstream?: boolean;
  }>;
}

export interface GitPushRepoResult {
  checkoutKey: string;
  repoLockKey: string;
  branch: string;
  remote?: string;
  remoteBranch?: string;
  status: 'done' | 'noop' | 'error';
  /** 无上游推送成功后的 bind 状态：false 时绝不标 error 诱导 retryPush。 */
  upstreamSet?: boolean;
  upstreamSetError?: string;
  code?: GitShipErrorCode;
  stderrTail?: string;
  detail?: string;
  truncated?: boolean;
}

export interface GitPushResult {
  results: GitPushRepoResult[];
}

export interface GitPushErrorState {
  ts: number;
  results: GitPushRepoResult[];
}

export interface GitCommitDialogState {
  sessionId: string;
  mode?: 'commit' | 'push';
  returnToMerge?: boolean;
}

const NET_ACTION_RANK: Record<GitShipNetAction, number> = {
  A: 0,
  M: 1,
  D: 2,
  U: 3,
  T: 4,
};

/** 组内排序：A → M → D → 其它，同动作按相对路径字典序升序。 */
export function sortGitFiles<T extends { netAction: GitShipNetAction; path: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const rankDiff = (NET_ACTION_RANK[a.netAction] ?? 9) - (NET_ACTION_RANK[b.netAction] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

/** 校验用户输入的短分支名前置硬闸（Git 2.43 的 check-ref-format --branch 会放行 refs/tags/、refs/heads/、@）。 */
export function isSafeShortBranchInput(branch: string): boolean {
  const rb = branch.trim();
  if (!rb || rb === '@' || rb === 'HEAD' || rb === '-') return false;
  if (rb.toLowerCase().startsWith('refs/') || rb.startsWith('/') || rb.endsWith('/') || rb.startsWith('-')) return false;
  if (rb.includes('..') || rb.includes('@{') || rb.includes('\\') || rb.includes('\0')) return false;
  if (/[\s~^:?*[]/.test(rb)) return false;
  return true;
}

/** 判断字符串是否为 URL 形态远端（而非具名 remote）。 */
export function isUrlLikeRemote(value: string): boolean {
  return (
    value === '.' ||
    value === '..' ||
    /^[a-z][a-z0-9+.-]{0,31}:\/\//i.test(value) ||
    /^(?:[^@\s:/]+@)?[^:\s/]+:.+/.test(value) ||
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('.\\') ||
    value.startsWith('..\\') ||
    value.startsWith('\\\\')
  );
}

/** 已有本地提交的「直推准入过滤器」：与 §5.4 解析器同源（stale pushRemote 或无合法目标时 pushRemote===undefined）。 */
export function canAutoPushRepo(r: GitRepoStatus): boolean {
  return (
    !r.unborn &&
    !r.detached &&
    !r.opInProgress &&
    !r.pushMismatch &&
    r.remotes.length > 0 &&
    Boolean(r.pushRemote) &&
    !(r.pushBehind !== undefined && r.pushBehind > 0) &&
    ((r.pushAhead !== undefined && r.pushAhead > 0) || (!r.hasUpstream && r.hasLocalCommit))
  );
}

/** 待提交检出的「提交并推送」准入过滤器（此时新提交尚未产生，pushAhead 可为 0）。 */
export function canAutoPushAfterCommit(r: GitRepoStatus): boolean {
  return (
    !r.detached &&
    !r.unborn &&
    !r.opInProgress &&
    !r.pushMismatch &&
    r.remotes.length > 0 &&
    Boolean(r.pushRemote) &&
    !(r.pushBehind !== undefined && r.pushBehind > 0)
  );
}

/** 判断检出是否存在「待推送」意图（排除 detached / unborn / opInProgress）。 */
export function repoNeedsPushAttention(r: GitRepoStatus): boolean {
  if (r.unborn || r.detached || r.opInProgress) return false;
  if (r.pushMismatch) return true;
  if (r.pushAhead !== undefined && r.pushAhead > 0) return true;
  if (!r.hasUpstream && r.hasLocalCommit && r.remotes.length > 0) return true;
  return false;
}

/** 判断给定仓库状态在推送弹窗中是否需要显式编辑远端/目标分支。 */
export function needsExplicitPushTarget(r: GitRepoStatus): boolean {
  return Boolean(
    r.pushMismatch ||
    !r.hasUpstream ||
    (r.remotes.length > 0 && !r.pushRemote),
  );
}

export type PushDisableReason = 'detached' | 'unborn' | 'op-in-progress' | 'no-remote' | 'behind' | 'mismatch';
export type PushSkipReason = PushDisableReason | 'no-ahead';

/** 给出「提交并推送 ↑」被禁用时的精确原因。 */
export function getCommitAndPushDisableReason(
  r: GitRepoStatus,
  alreadyCommitted: boolean,
): PushDisableReason | null {
  if (alreadyCommitted ? canAutoPushRepo(r) : canAutoPushAfterCommit(r)) return null;
  if (r.detached) return 'detached';
  if (r.unborn) return 'unborn';
  if (r.opInProgress) return 'op-in-progress';
  if (r.remotes.length === 0) return 'no-remote';
  if (r.pushBehind !== undefined && r.pushBehind > 0) return 'behind';
  if (r.pushMismatch || !r.pushRemote) return 'mismatch';
  return 'mismatch';
}

export interface ChangesFooterInput {
  status: SessionGitStatus | null;
  changes: ReadonlyArray<ChangeEntryLike & { status?: string; sessions?: number; externalModified?: boolean }>;
  canShip: boolean;
  isWorktree: boolean;
  dialogOpenForSession: boolean;
  pushError: GitPushErrorState | null;
  compact: boolean;
}

export type ChangesFooterKind =
  | 'hidden'
  | 'probe-failed'
  | 'op-in-progress'
  | 'dirty'
  | 'push-mismatch'
  | 'push-behind'
  | 'push-ready'
  | 'push-no-upstream'
  | 'detached';

export interface ChangesFooterViewState {
  visible: boolean;
  kind: ChangesFooterKind;
  branchLabel: string;
  repoCount: number;
  opInProgress?: GitRepoOpKind;
  /** 是否有部分检出探测失败（混杂健康 dirty + probeFailed 时挂告警图标但仍允许操作健康仓）。 */
  hasPartialProbeFailure: boolean;
  /** 计数单源：严格来自 summarizeChanges(changes).uncommittedCount。 */
  uncommittedCount: number;
  /** 台账态待确认数（sessions > 1 || externalModified）。 */
  confirmCount: number;
  /** 仓级脏文件总数（当 uncommittedCount === 0 时作兜底展示）。 */
  workspaceDirtyCount: number;
  pushAheadTotal: number;
  pushBehindTotal: number;
  /** 所有待推检出是否均可自动直推（否则点击打开 mode:'push' 弹窗）。 */
  canAutoPush: boolean;
  /** 仅存在无上游待推检出（显示 (-u)）。 */
  needsSetUpstream: boolean;
  /** 顶部小箭头推送按钮的数值（态 A/B 下若 pushAhead > 0 显示）。 */
  inlinePushCount: number;
  /** 弹窗正在打开时禁用写按钮，防止 expectedHead 竞争。 */
  actionsDisabled: boolean;
  /** 供推送按钮直接派发的待推检出列表。 */
  pushTargets: GitRepoStatus[];
}

export function pickPrimaryGitRepo(status: SessionGitStatus | null): GitRepoStatus | null {
  if (!status || status.repos.length === 0) return null;
  if (status.activeCheckoutKey) {
    const active = status.repos.find((r) => r.checkoutKey === status.activeCheckoutKey);
    if (active) return active;
  }
  return status.repos[0] ?? null;
}

/** 底条与 Rail 展开底行共用的唯一状态派生函数（零双缓存漂移）。 */
export function deriveChangesFooterState(input: ChangesFooterInput): ChangesFooterViewState {
  const empty: ChangesFooterViewState = {
    visible: false,
    kind: 'hidden',
    branchLabel: '',
    repoCount: 0,
    hasPartialProbeFailure: false,
    uncommittedCount: 0,
    confirmCount: 0,
    workspaceDirtyCount: 0,
    pushAheadTotal: 0,
    pushBehindTotal: 0,
    canAutoPush: false,
    needsSetUpstream: false,
    inlinePushCount: 0,
    actionsDisabled: input.dialogOpenForSession,
    pushTargets: [],
  };

  if (!input.canShip || !input.status) return empty;
  const { repos, probeFailures } = input.status;
  if (repos.length === 0 && probeFailures.length === 0) return empty;

  const primary = pickPrimaryGitRepo(input.status);
  const branchLabel = primary
    ? primary.detached
      ? primary.headSha
        ? `detached@${primary.headSha.slice(0, 7)}`
        : 'detached'
      : primary.branch || 'HEAD'
    : '';
  const hasPartialProbeFailure = repos.length > 0 && probeFailures.length > 0;

  if (repos.length === 0 && probeFailures.length > 0) {
    return {
      ...empty,
      visible: true,
      kind: 'probe-failed',
      branchLabel: '',
      repoCount: 0,
    };
  }

  const summary = summarizeChanges(input.changes);
  const uncommittedCount = summary.uncommittedCount;
  const confirmCount = summary.uncommitted.filter(
    (e) => (e.sessions !== undefined && e.sessions > 1) || e.externalModified === true,
  ).length;
  const workspaceDirtyCount = repos.reduce((acc, r) => acc + r.dirtyCount, 0);

  const opRepo = repos.find((r) => r.opInProgress);
  const pushBehindTotal = repos.reduce((acc, r) => acc + (r.pushBehind ?? 0), 0);
  const pushAheadTotal = repos.reduce((acc, r) => acc + (r.pushAhead ?? 0), 0);
  const pushTargets = repos.filter(repoNeedsPushAttention);
  const hasMismatch = pushTargets.some(
    (r) => r.pushMismatch || (!r.hasUpstream && r.hasLocalCommit && !r.pushRemote),
  );
  const canAutoPush = pushTargets.length > 0 && pushTargets.every(canAutoPushRepo);
  const needsSetUpstream =
    pushTargets.length > 0 && pushTargets.some((r) => !r.hasUpstream && r.hasLocalCommit);
  const inlinePushCount = pushAheadTotal > 0 ? pushAheadTotal : 0;

  const base: ChangesFooterViewState = {
    visible: true,
    kind: 'hidden',
    branchLabel,
    repoCount: repos.length,
    hasPartialProbeFailure,
    uncommittedCount,
    confirmCount,
    workspaceDirtyCount,
    pushAheadTotal,
    pushBehindTotal,
    canAutoPush,
    needsSetUpstream,
    inlinePushCount,
    actionsDisabled: input.dialogOpenForSession,
    pushTargets,
  };

  if (opRepo?.opInProgress) {
    return { ...base, kind: 'op-in-progress', opInProgress: opRepo.opInProgress };
  }
  if (workspaceDirtyCount > 0) {
    return { ...base, kind: 'dirty' };
  }
  if (hasMismatch) {
    return { ...base, kind: 'push-mismatch' };
  }
  if (pushBehindTotal > 0 && pushTargets.length === 0) {
    return { ...base, kind: 'push-behind' };
  }
  if (pushAheadTotal > 0) {
    if (!canAutoPush && pushTargets.some((r) => r.pushBehind && r.pushBehind > 0)) {
      return { ...base, kind: 'push-behind' };
    }
    return { ...base, kind: 'push-ready' };
  }
  if (pushTargets.some((r) => !r.hasUpstream && r.hasLocalCommit && !r.detached)) {
    return { ...base, kind: canAutoPush ? 'push-no-upstream' : 'push-mismatch' };
  }
  if (repos.some((r) => r.detached)) {
    return { ...base, kind: 'detached' };
  }
  if (hasPartialProbeFailure) {
    return { ...base, kind: 'probe-failed' };
  }
  return empty;
}

/** 剥离 ANSI 转义序列，避免钩子报错在界面出现乱码。 */
export function stripAnsiCodes(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

/** 对 stderr / stdout 合并输出做敏感值脱敏、ANSI 剥离，并返回尾部摘要与 32KB 上限全文。 */
export function formatGitErrorOutput(raw: string): {
  stderrTail: string;
  detail: string;
  truncated: boolean;
} {
  const clean = maskSensitiveInlineText(stripAnsiCodes(raw || '').replace(/\r\n/g, '\n')).trim();
  if (!clean) {
    return { stderrTail: '', detail: '', truncated: false };
  }

  let detail = clean;
  let truncated = false;
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  if (encoder) {
    const bytes = encoder.encode(clean);
    if (bytes.length > GIT_STDERR_DETAIL_MAX_BYTES) {
      truncated = true;
      const tailBytes = bytes.slice(bytes.length - GIT_STDERR_DETAIL_MAX_BYTES);
      // 跳过 UTF-8 续字节（10xxxxxx），避免截出替换字符。
      let start = 0;
      while (start < tailBytes.length && (tailBytes[start]! & 0xc0) === 0x80) start += 1;
      detail = new TextDecoder('utf-8', { fatal: false }).decode(tailBytes.slice(start));
    }
  } else if (clean.length > GIT_STDERR_DETAIL_MAX_BYTES) {
    truncated = true;
    detail = clean.slice(clean.length - GIT_STDERR_DETAIL_MAX_BYTES);
  }

  const lines = clean.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  let stderrTail = lines.slice(-GIT_STDERR_TAIL_MAX_LINES).join('\n');
  if (stderrTail.length > GIT_STDERR_TAIL_MAX_CHARS) {
    let start = stderrTail.length - GIT_STDERR_TAIL_MAX_CHARS + 1;
    // 跳过 UTF-16 低代理项，避免劈开 emoji 产生孤立代理字符。
    const code = stderrTail.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff && start + 1 < stderrTail.length) start += 1;
    stderrTail = `…${stderrTail.slice(start)}`;
  }
  return { stderrTail, detail, truncated };
}

/** 根据 git 报错文本与超时标志映射稳定错误码（主进程不固化 L() 语言，渲染层翻译）。 */
export function classifyGitShipError(stderr: string, timedOut = false): GitShipErrorCode {
  if (timedOut) return 'TIMEOUT';
  const s = stderr || '';
  if (/gpg failed to sign|failed to sign the data|signing failed|ssh-keygen.*sign/i.test(s)) return 'SIGNING_FAILED';
  if (/host key verification failed|remote host identification has changed/i.test(s)) return 'HOST_KEY_FAILED';
  if (
    /authentication failed|invalid username or password|could not read (?:username|password)|permission denied \([^)]*publickey|permission to .+ denied|access denied|repository .* not found|\b(?:http(?:\/\d(?:\.\d)?)?\s+|returned error(?:\s+code)?[:\s]+|status[:=]\s*|error[:=]\s*)(?:401|403)\b|\b(?:401\s+unauthorized|403\s+forbidden)\b/i.test(
      s,
    )
  ) {
    return 'AUTH_FAILED';
  }
  if (/non-fast-forward|fetch first|updates were rejected because the (?:remote contains work|tip of your current branch is behind)/i.test(s)) {
    return 'NON_FAST_FORWARD';
  }
  if (/protected branch|pre-receive hook declined|GH006|cannot force-push|push declined due to/i.test(s)) {
    return 'PROTECTED_BRANCH';
  }
  if (/index\.lock|config\.lock|unable to create .*\.lock/i.test(s)) return 'LOCK_CONTENDED';
  if (/pre-commit|commit-msg|prepare-commit-msg|pre-push|husky|lint-staged|hook.*failed|hook exited/i.test(s)) {
    return 'HOOK_FAILED';
  }
  return 'UNKNOWN';
}

/** 若标题为默认空会话哨兵，不带入提交信息。 */
export function usableChatTitleForCommit(title: string | undefined): string {
  const t = title?.trim() ?? '';
  if (!t || t === '新会话' || t === 'New chat') return '';
  return t;
}

/** 从 commit message 中提取展示用首行标题（用于 Toast / 回执）。 */
export function commitSubjectOf(message: string): string {
  const first = message.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}
