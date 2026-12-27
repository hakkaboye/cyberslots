/**
 * useGitShipController — 轻量 Git 收口（Commit / Push）跨端无头状态机。
 *
 * 纪律（R7-P）：仅依赖 react / lucide-react / @shared/*（禁 window / useT / zustand / 自别名）。
 *  - mode === 'push' 仅调 client.fetchStatus(sid, { fresh: true })，绝不调 fetchPlan；
 *  - 独立维护 unifiedMessage 与 perCheckoutMessage[checkoutKey]；
 *  - 逐检出追踪 { commitStatus, hash, pushStatus }：部分成功后的重试绝不双提交已成功检出；
 *  - 600ms 自动收场计时器绑定 (sessionId, openGen)，关窗或切会话立即作废。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  canAutoPushRepo,
  commitSubjectOf,
  getCommitAndPushDisableReason,
  isSafeShortBranchInput,
  isUrlLikeRemote,
  needsExplicitPushTarget,
  type GitCommitPlanEntry,
  type GitCommitPlanRepo,
  type GitCommitRepoResult,
  type GitCommitRequest,
  type GitCommitResult,
  type GitPushRepoResult,
  type GitPushRequest,
  type GitPushResult,
  type GitRepoStatus,
  type PushSkipReason,
  type SessionGitCommitPlan,
  type SessionGitStatus,
} from '@shared/gitShip';

export type GitShipDialogMode = 'commit' | 'push';
export type GitShipBusyKind = 'commit' | 'push' | 'done' | null;

export interface GitShipClient {
  fetchStatus(sessionId: string, opts?: { fresh?: boolean }): Promise<SessionGitStatus>;
  fetchPlan(sessionId: string): Promise<SessionGitCommitPlan>;
  commit(req: GitCommitRequest): Promise<GitCommitResult>;
  push(req: GitPushRequest): Promise<GitPushResult>;
}

export interface GitShipRepoOutcome {
  commitStatus?: 'done' | 'noop' | 'error';
  hash?: string;
  postCommitTimeout?: boolean;
  indexSyncFailed?: boolean;
  indexSyncError?: string;
  commitError?: GitCommitRepoResult;
  pushStatus?: 'done' | 'noop' | 'error' | 'skipped';
  pushRemote?: string;
  pushBranch?: string;
  upstreamSet?: boolean;
  upstreamSetError?: string;
  pushError?: GitPushRepoResult;
}

/** 校验推送弹窗中的远端/目标分支草稿是否合法。 */
export function validatePushDraft(
  repo: GitRepoStatus,
  draft: { remote: string; remoteBranch: string } | undefined,
): boolean {
  if (!needsExplicitPushTarget(repo)) return repo.remotes.length > 0;
  if (!draft) return false;
  const remote = draft.remote.trim();
  const branch = draft.remoteBranch.trim();
  if (!remote || !branch) return false;
  if (isUrlLikeRemote(remote) || !repo.remotes.includes(remote)) return false;
  return isSafeShortBranchInput(branch);
}

export interface UseGitShipControllerOptions {
  readonly open: boolean;
  readonly sessionId: string | null | undefined;
  readonly mode: GitShipDialogMode;
  readonly returnToMerge?: boolean;
  readonly client: GitShipClient;
  readonly isCurrentSession?: (sessionId: string) => boolean;
  readonly onAfterCommit?: (sessionId: string, res: GitCommitResult) => void;
  readonly onAfterPush?: (sessionId: string, res: GitPushResult) => void;
  readonly onPushSkipped?: (
    sessionId: string,
    skipped: ReadonlyArray<{ checkoutKey: string; reason: PushSkipReason }>,
  ) => void;
  readonly onAutoClose?: (sessionId: string, meta: { returnToMerge?: boolean }) => void;
  readonly onActionError?: (action: 'load' | 'commit' | 'push', sessionId: string, err: unknown) => void;
  readonly onBusyChange?: (busy: boolean) => void;
}

function defaultErrMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultSelectedPathsForRepo(repo: GitCommitPlanRepo, isWorktree: boolean): Set<string> {
  const out = new Set<string>();
  if (isWorktree && repo.status.isLinkedWorktree) {
    for (const f of repo.worktreeFiles) out.add(f.path);
  } else {
    for (const f of repo.exclusive) out.add(f.path);
  }
  return out;
}

function repoAllSelectableEntries(repo: GitCommitPlanRepo, isWorktree: boolean): GitCommitPlanEntry[] {
  if (isWorktree && repo.status.isLinkedWorktree) return repo.worktreeFiles;
  return [...repo.exclusive, ...repo.sharedOrExternal, ...repo.otherDirty];
}

export function useGitShipController(opts: UseGitShipControllerOptions) {
  const {
    open,
    sessionId,
    mode,
    returnToMerge,
    client,
    isCurrentSession,
    onAfterCommit,
    onAfterPush,
    onPushSkipped,
    onAutoClose,
    onActionError,
    onBusyChange,
  } = opts;

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [plan, setPlan] = useState<SessionGitCommitPlan | null>(null);
  const [pushStatus, setPushStatus] = useState<SessionGitStatus | null>(null);
  const [selectedByRepo, setSelectedByRepo] = useState<Record<string, Set<string>>>({});
  const [messageMode, setMessageMode] = useState<'unified' | 'per-repo'>('unified');
  const [unifiedMessage, setUnifiedMessage] = useState('');
  const [perCheckoutMessage, setPerCheckoutMessage] = useState<Record<string, string>>({});
  const [pushSelectedKeys, setPushSelectedKeys] = useState<Set<string>>(new Set());
  const [remoteDraftByRepo, setRemoteDraftByRepo] = useState<Record<string, { remote: string; remoteBranch: string }>>({});
  const [setUpstreamByRepo, setSetUpstreamByRepo] = useState<Record<string, boolean>>({});
  const [outcomes, setOutcomes] = useState<Record<string, GitShipRepoOutcome>>({});
  const [busy, setBusy] = useState<GitShipBusyKind>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const openGenRef = useRef(0);
  const reqTokenRef = useRef(0);
  const autoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cbRef = useRef({
    client,
    isCurrentSession,
    onAfterCommit,
    onAfterPush,
    onPushSkipped,
    onAutoClose,
    onActionError,
    onBusyChange,
    returnToMerge,
  });
  cbRef.current = {
    client,
    isCurrentSession,
    onAfterCommit,
    onAfterPush,
    onPushSkipped,
    onAutoClose,
    onActionError,
    onBusyChange,
    returnToMerge,
  };

  useEffect(() => {
    cbRef.current.onBusyChange?.(busy === 'commit' || busy === 'push');
  }, [busy]);

  // 卸载时强制复位全局 busy 锁，避免异常重挂载或 HMR 导致弹窗永锁。
  useEffect(() => () => {
    cbRef.current.onBusyChange?.(false);
  }, []);

  const clearAutoClose = useCallback((): void => {
    if (autoCloseTimerRef.current !== null) {
      clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearAutoClose(), [clearAutoClose]);

  const isAlive = useCallback((sid: string, token: number, gen: number): boolean => {
    if (openGenRef.current !== gen) return false;
    if (reqTokenRef.current !== token) return false;
    const guard = cbRef.current.isCurrentSession;
    if (guard && !guard(sid)) return false;
    return true;
  }, []);

  const isGenAlive = useCallback((sid: string, gen: number): boolean => {
    if (openGenRef.current !== gen) return false;
    const guard = cbRef.current.isCurrentSession;
    if (guard && !guard(sid)) return false;
    return true;
  }, []);

  const load = useCallback(async (sid: string, gen: number, loadOpts?: { preserveSelection?: boolean }): Promise<void> => {
    const token = ++reqTokenRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      if (mode === 'push') {
        const status = await cbRef.current.client.fetchStatus(sid, { fresh: true });
        if (!isAlive(sid, token, gen)) return;
        setPushStatus(status);
        setPlan(null);
        const sel = new Set<string>();
        const drafts: Record<string, { remote: string; remoteBranch: string }> = {};
        const upFlags: Record<string, boolean> = {};
        for (const r of status.repos) {
          const canPush =
            !r.detached &&
            !r.unborn &&
            r.hasLocalCommit &&
            !r.opInProgress &&
            r.remotes.length > 0 &&
            (r.pushBehind ?? 0) === 0 &&
            (r.pushAhead === undefined || r.pushAhead > 0 || !r.hasUpstream);
          if (canPush) sel.add(r.checkoutKey);
          drafts[r.checkoutKey] = {
            remote: r.pushRemote ?? r.upstreamRemote ?? (r.remotes.includes('origin') ? 'origin' : (r.remotes[0] ?? '')),
            remoteBranch: r.pushBranch ?? r.branch,
          };
          upFlags[r.checkoutKey] = true;
        }
        setPushSelectedKeys(sel);
        setRemoteDraftByRepo(drafts);
        setSetUpstreamByRepo(upFlags);
      } else {
        const nextPlan = await cbRef.current.client.fetchPlan(sid);
        if (!isAlive(sid, token, gen)) return;
        setPlan(nextPlan);
        setPushStatus(null);
        setSelectedByRepo((prev) => {
          const nextSel: Record<string, Set<string>> = {};
          for (const r of nextPlan.repos) {
            const key = r.status.checkoutKey;
            const prevSet = loadOpts?.preserveSelection ? prev[key] : undefined;
            if (prevSet) {
              const allowed = new Set(repoAllSelectableEntries(r, nextPlan.isWorktree).map((e) => e.path));
              nextSel[key] = new Set([...prevSet].filter((p) => allowed.has(p)));
            } else {
              nextSel[key] = defaultSelectedPathsForRepo(r, nextPlan.isWorktree);
            }
          }
          return nextSel;
        });
      }
    } catch (err) {
      if (!isAlive(sid, token, gen)) return;
      cbRef.current.onActionError?.('load', sid, err);
      setLoadError(defaultErrMsg(err));
    } finally {
      if (openGenRef.current === gen && reqTokenRef.current === token) setLoading(false);
    }
  }, [mode, isAlive]);

  useEffect(() => {
    clearAutoClose();
    if (!open || !sessionId) {
      openGenRef.current += 1;
      setBusy(null);
      return;
    }
    const gen = ++openGenRef.current;
    setPlan(null);
    setPushStatus(null);
    setSelectedByRepo({});
    setMessageMode('unified');
    setUnifiedMessage('');
    setPerCheckoutMessage({});
    setPushSelectedKeys(new Set());
    setRemoteDraftByRepo({});
    setSetUpstreamByRepo({});
    setOutcomes({});
    setActionError(null);
    setBusy(null);
    void load(sessionId, gen);
  }, [open, sessionId, mode, clearAutoClose, load]);

  const reload = useCallback((): void => {
    if (!open || !sessionId || busy === 'commit' || busy === 'push') return;
    clearAutoClose();
    setActionError(null);
    setOutcomes({});
    setBusy(null);
    void load(sessionId, openGenRef.current);
  }, [open, sessionId, busy, clearAutoClose, load]);

  const toggleFile = useCallback((checkoutKey: string, relPath: string): void => {
    setSelectedByRepo((prev) => {
      const nextSet = new Set(prev[checkoutKey] ?? []);
      if (nextSet.has(relPath)) nextSet.delete(relPath);
      else nextSet.add(relPath);
      return { ...prev, [checkoutKey]: nextSet };
    });
  }, []);

  const setRepoSelection = useCallback((checkoutKey: string, paths: readonly string[]): void => {
    setSelectedByRepo((prev) => ({ ...prev, [checkoutKey]: new Set(paths) }));
  }, []);

  const togglePushRepo = useCallback((checkoutKey: string): void => {
    setPushSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(checkoutKey)) next.delete(checkoutKey);
      else next.add(checkoutKey);
      return next;
    });
  }, []);

  const setRepoMessage = useCallback((checkoutKey: string, msg: string): void => {
    setPerCheckoutMessage((prev) => ({ ...prev, [checkoutKey]: msg }));
  }, []);

  const setRepoRemoteDraft = useCallback((checkoutKey: string, patch: Partial<{ remote: string; remoteBranch: string }>): void => {
    setRemoteDraftByRepo((prev) => ({
      ...prev,
      [checkoutKey]: {
        remote: patch.remote ?? prev[checkoutKey]?.remote ?? '',
        remoteBranch: patch.remoteBranch ?? prev[checkoutKey]?.remoteBranch ?? '',
      },
    }));
  }, []);

  const setRepoSetUpstream = useCallback((checkoutKey: string, value: boolean): void => {
    setSetUpstreamByRepo((prev) => ({ ...prev, [checkoutKey]: value }));
  }, []);

  const messageForRepo = useCallback(
    (checkoutKey: string): string =>
      messageMode === 'unified' ? unifiedMessage : (perCheckoutMessage[checkoutKey] ?? ''),
    [messageMode, unifiedMessage, perCheckoutMessage],
  );

  const selectedReposForCommit = useMemo(() => {
    if (!plan) return [] as Array<{ repo: GitCommitPlanRepo; entries: GitCommitPlanEntry[] }>;
    const out: Array<{ repo: GitCommitPlanRepo; entries: GitCommitPlanEntry[] }> = [];
    for (const repo of plan.repos) {
      const key = repo.status.checkoutKey;
      // 已成功提交的检出在部分失败重试中绝不重复提交！
      if (outcomes[key]?.commitStatus === 'done') continue;
      const sel = selectedByRepo[key];
      if (!sel || sel.size === 0) continue;
      const entries = repoAllSelectableEntries(repo, plan.isWorktree).filter((e) => sel.has(e.path));
      if (entries.length > 0) out.push({ repo, entries });
    }
    return out;
  }, [plan, selectedByRepo, outcomes]);

  const totalSelectedFiles = useMemo(
    () => selectedReposForCommit.reduce((sum, item) => sum + item.entries.length, 0),
    [selectedReposForCommit],
  );

  const canSubmitCommit = useMemo(() => {
    if (busy || loading || !plan || selectedReposForCommit.length === 0) return false;
    return selectedReposForCommit.every((item) => {
      if (item.repo.status.opInProgress) return false;
      return commitSubjectOf(messageForRepo(item.repo.status.checkoutKey)).length > 0;
    });
  }, [busy, loading, plan, selectedReposForCommit, messageForRepo]);

  const pushTargetRepos = useMemo((): GitRepoStatus[] => {
    if (mode !== 'push' || !pushStatus) return [];
    return pushStatus.repos.filter((r) => pushSelectedKeys.has(r.checkoutKey));
  }, [mode, pushStatus, pushSelectedKeys]);

  const scheduleAutoClose = useCallback((sid: string, gen: number): void => {
    clearAutoClose();
    autoCloseTimerRef.current = setTimeout(() => {
      autoCloseTimerRef.current = null;
      if (openGenRef.current !== gen) return;
      const guard = cbRef.current.isCurrentSession;
      if (guard && !guard(sid)) return;
      cbRef.current.onAutoClose?.(sid, { returnToMerge: cbRef.current.returnToMerge });
    }, 600);
  }, [clearAutoClose]);

  const runCommit = useCallback(async (withPush: boolean): Promise<void> => {
    if (!sessionId || !plan || busy || loading || selectedReposForCommit.length === 0) return;
    const gen = openGenRef.current;
    const req: GitCommitRequest = {
      sessionId,
      repos: selectedReposForCommit.map(({ repo, entries }) => ({
        checkoutKey: repo.status.checkoutKey,
        expectedBranch: repo.status.branch,
        expectedHead: repo.status.unborn ? '' : (repo.status.headSha ?? ''),
        message: messageForRepo(repo.status.checkoutKey),
        entries: entries.map((e) => ({ path: e.path, signature: e.signature })),
      })),
    };

    setBusy('commit');
    setActionError(null);
    let commitRes: GitCommitResult;
    try {
      commitRes = await cbRef.current.client.commit(req);
    } catch (err) {
      if (!isGenAlive(sessionId, gen)) return;
      cbRef.current.onActionError?.('commit', sessionId, err);
      setActionError(defaultErrMsg(err));
      setBusy(null);
      return;
    }
    if (!isGenAlive(sessionId, gen)) return;

    const nextOutcomes: Record<string, GitShipRepoOutcome> = { ...outcomes };
    const committedKeys: string[] = [];
    let anyCommitError = false;
    let shouldAutoReload = false;
    for (const r of commitRes.results) {
      if (r.status === 'done') {
        committedKeys.push(r.checkoutKey);
        nextOutcomes[r.checkoutKey] = {
          ...nextOutcomes[r.checkoutKey],
          commitStatus: 'done',
          hash: r.hash,
          postCommitTimeout: r.postCommitTimeout,
          indexSyncFailed: r.indexSyncFailed,
          indexSyncError: r.indexSyncError,
          commitError: undefined,
        };
      } else if (r.status === 'noop') {
        nextOutcomes[r.checkoutKey] = {
          ...nextOutcomes[r.checkoutKey],
          commitStatus: 'noop',
          commitError: undefined,
        };
      } else {
        anyCommitError = true;
        if (r.code === 'PLAN_STALE' || r.code === 'BRANCH_CHANGED') shouldAutoReload = true;
        nextOutcomes[r.checkoutKey] = {
          ...nextOutcomes[r.checkoutKey],
          commitStatus: 'error',
          commitError: r,
        };
      }
    }
    setOutcomes(nextOutcomes);

    if (!withPush || anyCommitError || committedKeys.length === 0) {
      const anyWarning = commitRes.results.some((r) => r.postCommitTimeout || r.indexSyncFailed);
      if (!anyCommitError && committedKeys.length > 0 && !withPush && !anyWarning) {
        setBusy('done');
        cbRef.current.onAfterCommit?.(sessionId, commitRes);
        scheduleAutoClose(sessionId, gen);
      } else {
        setBusy(null);
        cbRef.current.onAfterCommit?.(sessionId, commitRes);
        if (shouldAutoReload) void load(sessionId, gen, { preserveSelection: true });
      }
      return;
    }

    cbRef.current.onAfterCommit?.(sessionId, commitRes);

    // 提交后推送：先重查最新 status 拿到真实 headSha，仅对 canAutoPushRepo 允许的检出推送；
    // 若任一已提交检出被跳过，绝不静默 600ms 关窗，留窗提示用户。
    setBusy('push');
    try {
      const fresh = await cbRef.current.client.fetchStatus(sessionId, { fresh: true });
      if (!isGenAlive(sessionId, gen)) return;
      const freshByKey = new Map(fresh.repos.map((r) => [r.checkoutKey, r]));
      const pushItems = fresh.repos.filter(
        (r) => committedKeys.includes(r.checkoutKey) && canAutoPushRepo(r),
      );
      const pushItemKeys = new Set(pushItems.map((r) => r.checkoutKey));
      const skipped: Array<{ checkoutKey: string; reason: PushSkipReason }> = [];
      for (const k of committedKeys) {
        if (pushItemKeys.has(k)) continue;
        const fr = freshByKey.get(k);
        const reason: PushSkipReason = fr
          ? (getCommitAndPushDisableReason(fr, true) ?? 'no-ahead')
          : 'no-remote';
        skipped.push({ checkoutKey: k, reason });
      }
      if (skipped.length > 0) {
        for (const sk of skipped) {
          nextOutcomes[sk.checkoutKey] = { ...nextOutcomes[sk.checkoutKey], pushStatus: 'skipped' };
        }
        setOutcomes({ ...nextOutcomes });
        cbRef.current.onPushSkipped?.(sessionId, skipped);
      }
      if (pushItems.length === 0) {
        setBusy(null);
        return;
      }
      const pushRes = await cbRef.current.client.push({
        sessionId,
        repos: pushItems.map((r) => ({
          checkoutKey: r.checkoutKey,
          expectedBranch: r.branch,
          expectedHead: r.headSha ?? '',
        })),
      });
      if (!isGenAlive(sessionId, gen)) return;
      const afterPush: Record<string, GitShipRepoOutcome> = { ...nextOutcomes };
      let anyPushError = false;
      for (const pr of pushRes.results) {
        if (pr.status === 'done') {
          afterPush[pr.checkoutKey] = {
            ...afterPush[pr.checkoutKey],
            pushStatus: 'done',
            pushRemote: pr.remote,
            pushBranch: pr.remoteBranch,
            upstreamSet: pr.upstreamSet,
            upstreamSetError: pr.upstreamSetError,
            pushError: undefined,
          };
        } else if (pr.status === 'noop') {
          afterPush[pr.checkoutKey] = { ...afterPush[pr.checkoutKey], pushStatus: 'noop' };
        } else {
          anyPushError = true;
          afterPush[pr.checkoutKey] = { ...afterPush[pr.checkoutKey], pushStatus: 'error', pushError: pr };
        }
      }
      setOutcomes(afterPush);
      cbRef.current.onAfterPush?.(sessionId, pushRes);
      const anyWarning = commitRes.results.some((r) => r.postCommitTimeout || r.indexSyncFailed);
      if (!anyPushError && skipped.length === 0 && !anyWarning) {
        setBusy('done');
        scheduleAutoClose(sessionId, gen);
      } else {
        setBusy(null);
      }
    } catch (err) {
      if (!isGenAlive(sessionId, gen)) return;
      cbRef.current.onActionError?.('push', sessionId, err);
      setActionError(defaultErrMsg(err));
      setBusy(null);
    }
  }, [sessionId, plan, busy, loading, selectedReposForCommit, messageForRepo, outcomes, scheduleAutoClose, isGenAlive, load]);

  const runPushOnly = useCallback(async (onlyKeys?: readonly string[]): Promise<void> => {
    if (!sessionId || busy || loading) return;
    const gen = openGenRef.current;
    const sourceRepos = pushStatus?.repos ?? plan?.repos.map((r) => r.status) ?? [];
    const targetKeys = onlyKeys ? new Set(onlyKeys) : pushSelectedKeys;
    const targets = sourceRepos.filter((r) => targetKeys.has(r.checkoutKey));
    if (targets.length === 0) return;

    if (targets.some((r) => !validatePushDraft(r, remoteDraftByRepo[r.checkoutKey]))) {
      setActionError('PUSH_TARGET_MISMATCH');
      return;
    }

    setBusy('push');
    setActionError(null);
    try {
      const pushRes = await cbRef.current.client.push({
        sessionId,
        repos: targets.map((r) => {
          const draft = remoteDraftByRepo[r.checkoutKey];
          const sendExplicit = needsExplicitPushTarget(r);
          return {
            checkoutKey: r.checkoutKey,
            expectedBranch: r.branch,
            expectedHead: r.headSha ?? '',
            ...(sendExplicit && draft?.remote?.trim() && draft?.remoteBranch?.trim()
              ? { remote: draft.remote.trim(), remoteBranch: draft.remoteBranch.trim() }
              : {}),
            setUpstream: setUpstreamByRepo[r.checkoutKey] ?? true,
          };
        }),
      });
      if (!isGenAlive(sessionId, gen)) return;
      const nextOutcomes: Record<string, GitShipRepoOutcome> = { ...outcomes };
      let anyError = false;
      for (const pr of pushRes.results) {
        if (pr.status === 'done') {
          nextOutcomes[pr.checkoutKey] = {
            ...nextOutcomes[pr.checkoutKey],
            pushStatus: 'done',
            pushRemote: pr.remote,
            pushBranch: pr.remoteBranch,
            upstreamSet: pr.upstreamSet,
            upstreamSetError: pr.upstreamSetError,
            pushError: undefined,
          };
        } else if (pr.status === 'noop') {
          nextOutcomes[pr.checkoutKey] = { ...nextOutcomes[pr.checkoutKey], pushStatus: 'noop' };
        } else {
          anyError = true;
          nextOutcomes[pr.checkoutKey] = { ...nextOutcomes[pr.checkoutKey], pushStatus: 'error', pushError: pr };
        }
      }
      setOutcomes(nextOutcomes);
      cbRef.current.onAfterPush?.(sessionId, pushRes);
      if (!anyError) {
        setBusy('done');
        scheduleAutoClose(sessionId, gen);
      } else {
        setBusy(null);
      }
    } catch (err) {
      if (!isGenAlive(sessionId, gen)) return;
      cbRef.current.onActionError?.('push', sessionId, err);
      setActionError(defaultErrMsg(err));
      setBusy(null);
    }
  }, [sessionId, busy, loading, pushStatus, plan, pushSelectedKeys, remoteDraftByRepo, setUpstreamByRepo, outcomes, scheduleAutoClose, isGenAlive]);

  const cancelAutoClose = useCallback((): void => {
    clearAutoClose();
  }, [clearAutoClose]);

  return {
    loading,
    loadError,
    plan,
    pushStatus,
    selectedByRepo,
    messageMode,
    setMessageMode,
    unifiedMessage,
    setUnifiedMessage,
    perCheckoutMessage,
    setRepoMessage,
    pushSelectedKeys,
    remoteDraftByRepo,
    setRepoRemoteDraft,
    setUpstreamByRepo,
    setRepoSetUpstream,
    outcomes,
    busy,
    actionError,
    selectedReposForCommit,
    totalSelectedFiles,
    canSubmitCommit,
    pushTargetRepos,
    toggleFile,
    setRepoSelection,
    togglePushRepo,
    reload,
    runCommit,
    runPushOnly,
    cancelAutoClose,
  };
}
