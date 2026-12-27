import { describe, expect, it } from 'vitest';

import {
  canAutoPushAfterCommit,
  canAutoPushRepo,
  classifyGitShipError,
  commitSubjectOf,
  deriveChangesFooterState,
  formatGitErrorOutput,
  getCommitAndPushDisableReason,
  GIT_STDERR_DETAIL_MAX_BYTES,
  isSafeShortBranchInput,
  isUrlLikeRemote,
  pickPrimaryGitRepo,
  sortGitFiles,
  stripAnsiCodes,
  usableChatTitleForCommit,
  type GitRepoStatus,
  type SessionGitStatus,
} from './gitShip';

const baseRepo = (over: Partial<GitRepoStatus> = {}): GitRepoStatus => ({
  checkoutKey: 'ck-a',
  repoLockKey: 'lk-a',
  checkoutTop: '/repo/a',
  repoRoot: '/repo/a',
  isLinkedWorktree: false,
  branch: 'feat/x',
  detached: false,
  unborn: false,
  hasLocalCommit: true,
  headSha: '1111111111111111111111111111111111111111',
  hasUpstream: true,
  upstreamRemote: 'origin',
  upstreamBranch: 'feat/x',
  pushRemote: 'origin',
  pushBranch: 'feat/x',
  pushAhead: 0,
  pushBehind: 0,
  remotes: ['origin'],
  dirtyCount: 0,
  ...over,
});

describe('gitShip 纯逻辑', () => {
  it('sortGitFiles 按 A → M → D → 其它，同动作按路径升序', () => {
    const out = sortGitFiles([
      { netAction: 'D', path: 'z.ts' },
      { netAction: 'M', path: 'b.ts' },
      { netAction: 'A', path: 'c.ts' },
      { netAction: 'T', path: 'a.ts' },
      { netAction: 'A', path: 'a.ts' },
      { netAction: 'D', path: 'a.ts' },
      { netAction: 'M', path: 'a.ts' },
    ]);
    expect(out.map((x) => `${x.netAction}:${x.path}`)).toEqual([
      'A:a.ts',
      'A:c.ts',
      'M:a.ts',
      'M:b.ts',
      'D:a.ts',
      'D:z.ts',
      'T:a.ts',
    ]);
  });

  it('isSafeShortBranchInput 拦截 refs/、@、HEAD 与非法 ref 字符', () => {
    expect(isSafeShortBranchInput('feat/login')).toBe(true);
    expect(isSafeShortBranchInput('refs/heads/main')).toBe(false);
    expect(isSafeShortBranchInput('refs/tags/v1')).toBe(false);
    expect(isSafeShortBranchInput('@')).toBe(false);
    expect(isSafeShortBranchInput('HEAD')).toBe(false);
    expect(isSafeShortBranchInput('a..b')).toBe(false);
    expect(isSafeShortBranchInput('bad branch')).toBe(false);
    expect(isSafeShortBranchInput('-flag')).toBe(false);
  });

  it('isUrlLikeRemote 识别 URL / SCP / 本地路径形态远端', () => {
    expect(isUrlLikeRemote('origin')).toBe(false);
    expect(isUrlLikeRemote('upstream')).toBe(false);
    expect(isUrlLikeRemote('https://github.com/org/repo.git')).toBe(true);
    expect(isUrlLikeRemote('git@github.com:org/repo.git')).toBe(true);
    expect(isUrlLikeRemote('/tmp/bare.git')).toBe(true);
    expect(isUrlLikeRemote('./bare.git')).toBe(true);
  });

  it('canAutoPushRepo / canAutoPushAfterCommit / getCommitAndPushDisableReason 判定精准', () => {
    expect(canAutoPushRepo(baseRepo({ pushAhead: 1 }))).toBe(true);
    expect(canAutoPushRepo(baseRepo({ pushAhead: 0 }))).toBe(false);
    expect(canAutoPushAfterCommit(baseRepo({ pushAhead: 0 }))).toBe(true);

    expect(canAutoPushAfterCommit(baseRepo({ detached: true }))).toBe(false);
    expect(getCommitAndPushDisableReason(baseRepo({ detached: true }), false)).toBe('detached');
    expect(getCommitAndPushDisableReason(baseRepo({ unborn: true, hasLocalCommit: false }), false)).toBe('unborn');
    expect(getCommitAndPushDisableReason(baseRepo({ remotes: [], pushRemote: undefined }), false)).toBe('no-remote');
    expect(getCommitAndPushDisableReason(baseRepo({ pushBehind: 2 }), false)).toBe('behind');
    expect(getCommitAndPushDisableReason(baseRepo({ pushMismatch: true, pushRemote: undefined }), false)).toBe('mismatch');
  });

  it('deriveChangesFooterState 覆盖 changes 为空仍显推送、混杂 probeFailed 与 dialogOpen 禁用', () => {
    const pushOnlyStatus: SessionGitStatus = {
      repos: [baseRepo({ pushAhead: 2, dirtyCount: 0 })],
      nonGitRoots: [],
      probeFailures: [],
      isWorktree: false,
    };
    const pushFooter = deriveChangesFooterState({
      status: pushOnlyStatus,
      changes: [],
      canShip: true,
      isWorktree: false,
      dialogOpenForSession: true,
      pushError: null,
      compact: false,
    });
    expect(pushFooter.visible).toBe(true);
    expect(pushFooter.kind).toBe('push-ready');
    expect(pushFooter.pushAheadTotal).toBe(2);
    expect(pushFooter.actionsDisabled).toBe(true);

    const mixedStatus: SessionGitStatus = {
      repos: [baseRepo({ dirtyCount: 3 })],
      nonGitRoots: [],
      probeFailures: [{ root: '/broken', code: 'PROBE_FAILED', detail: 'bad' }],
      isWorktree: false,
    };
    const mixedFooter = deriveChangesFooterState({
      status: mixedStatus,
      changes: [],
      canShip: true,
      isWorktree: false,
      dialogOpenForSession: false,
      pushError: null,
      compact: false,
    });
    expect(mixedFooter.visible).toBe(true);
    expect(mixedFooter.kind).toBe('dirty');
    expect(mixedFooter.hasPartialProbeFailure).toBe(true);

    const failedOnly = deriveChangesFooterState({
      status: { repos: [], nonGitRoots: [], probeFailures: [{ root: '/broken', code: 'MISSING', detail: 'gone' }], isWorktree: false },
      changes: [],
      canShip: true,
      isWorktree: false,
      dialogOpenForSession: false,
      pushError: null,
      compact: false,
    });
    expect(failedOnly.visible).toBe(true);
    expect(failedOnly.kind).toBe('probe-failed');
  });

  it('pickPrimaryGitRepo 优先命中 activeCheckoutKey', () => {
    const s: SessionGitStatus = {
      repos: [baseRepo({ checkoutKey: 'a' }), baseRepo({ checkoutKey: 'b', branch: 'main' })],
      nonGitRoots: [],
      probeFailures: [],
      activeCheckoutKey: 'b',
      isWorktree: false,
    };
    expect(pickPrimaryGitRepo(s)?.branch).toBe('main');
  });

  it('formatGitErrorOutput 剥离 ANSI、脱敏 URL 凭据并按 UTF-8 安全截尾 32KB', () => {
    expect(stripAnsiCodes('\u001b[31mERROR\u001b[0m')).toBe('ERROR');
    const huge = `remote: https://alice:supersecret@example.com/r.git\n${'中'.repeat(15_000)}\nlast line`;
    const fmt = formatGitErrorOutput(`\u001b[31m${huge}\u001b[0m`);
    expect(fmt.truncated).toBe(true);
    expect(fmt.detail.includes('\uFFFD')).toBe(false);
    expect(new TextEncoder().encode(fmt.detail).length).toBeLessThanOrEqual(GIT_STDERR_DETAIL_MAX_BYTES);
    expect(fmt.stderrTail).toContain('last line');

    const cred = formatGitErrorOutput('fatal: https://bob:mySecretPass@github.com/org/repo.git failed');
    expect(cred.detail).toContain('https://***@github.com/org/repo.git');
    expect(cred.detail).not.toContain('mySecretPass');
  });

  it('classifyGitShipError / usableChatTitleForCommit / commitSubjectOf', () => {
    expect(classifyGitShipError('anything', true)).toBe('TIMEOUT');
    expect(classifyGitShipError('pre-commit hook failed')).toBe('HOOK_FAILED');
    expect(classifyGitShipError('gpg failed to sign the data')).toBe('SIGNING_FAILED');
    expect(classifyGitShipError('Permission denied (publickey)')).toBe('AUTH_FAILED');
    expect(classifyGitShipError('Host key verification failed')).toBe('HOST_KEY_FAILED');
    expect(classifyGitShipError('! [rejected] main -> main (non-fast-forward)')).toBe('NON_FAST_FORWARD');
    expect(classifyGitShipError('GH006: Protected branch update failed')).toBe('PROTECTED_BRANCH');
    expect(classifyGitShipError('fatal: Unable to create .git/index.lock')).toBe('LOCK_CONTENDED');
    // 裸 401/403（如行号/SHA）不再误判 AUTH_FAILED，HTTP 401/403 仍命中
    expect(classifyGitShipError('src/a.ts:401:5 type error')).toBe('UNKNOWN');
    expect(classifyGitShipError('commit abc403def failed')).toBe('UNKNOWN');
    expect(classifyGitShipError('remote: HTTP 403 forbidden')).toBe('AUTH_FAILED');

    expect(usableChatTitleForCommit('新会话')).toBe('');
    expect(usableChatTitleForCommit('New chat')).toBe('');
    expect(usableChatTitleForCommit('  fix auth  ')).toBe('fix auth');
    expect(commitSubjectOf('\n  feat: add ship  \n\nbody')).toBe('feat: add ship');
  });
});
