/**
 * GitBranchChip — 顶栏统一分支胶囊（普通 Git 工作区 + Worktree 会话合并）。
 *
 * - 宽屏（>= 720）：显示图标 + 短分支名（max-w-[128px]）；
 * - 窄宽（640..719）：max-w-[96px]；
 * - 更窄（< 640）：收为纯图标；
 * - worktree 会话：点击直接打开 WorktreeMergePanel（保留既有冲突/待合流高亮口径）；
 * - 普通 Git 工作区：点击打开只读 GitBranchPopover（可复制分支名）。
 */

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, GitBranch, GitMerge } from 'lucide-react';

import { pickPrimaryGitRepo } from '@shared/gitShip';
import type { SessionWorktree } from '@shared/types';
import { deriveWorktreeMergeRail, hasDirtyWorktreeEntries } from '@shared/worktreeMergeRail';
import {
  refreshSessionGitStatus,
  serializeGitWorktreeKey,
  useSessionGitStatus,
} from '../../hooks/useSessionGitStatus';
import { useWorktreeMergePrecheck } from '../../hooks/useWorktreeMergePrecheck';
import { useT } from '../../i18n';
import { rlog } from '../../log/logger';
import { useChatStore } from '../../store/chatStore';
import { Tip } from '../Tip';
import { GitBranchPopover } from './GitBranchPopover';

export default function GitBranchChip({
  sessionId,
  worktree,
  hideText = false,
  narrow = false,
}: {
  sessionId: string;
  worktree?: SessionWorktree;
  hideText?: boolean;
  narrow?: boolean;
}): JSX.Element | null {
  const t = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [wtBranch, setWtBranch] = useState(worktree?.branch ?? '');

  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const dirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  const changesTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const worktreeKey = serializeGitWorktreeKey(worktree);

  useEffect(() => {
    setPopoverOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (!worktree) return;
    setWtBranch(worktree.branch);
    let alive = true;
    const fn = window.cyberslots?.worktreeCurrentBranch;
    if (typeof fn !== 'function') return;
    fn(sessionId)
      .then((b) => {
        if (alive && b) setWtBranch(b);
      })
      .catch((err) => rlog.error('chat', 'worktreeCurrentBranch ipc failed', { sessionId }, err));
    return () => {
      alive = false;
    };
  }, [sessionId, worktree]);

  const gitSnap = useSessionGitStatus(sessionId, {
    enabled: true,
    status,
    dirtyNonce,
    changesRefreshTick: changesTick,
    worktreeKey,
  });
  const gitStatus = gitSnap.hasData ? (gitSnap.data ?? null) : null;
  const statusQueryError = gitSnap.hasError;
  const primaryRepo = pickPrimaryGitRepo(gitStatus);

  const precheckSnapshot = useWorktreeMergePrecheck(sessionId, {
    enabled: Boolean(worktree),
    status,
    dirtyNonce,
    worktree,
  });
  const precheck = worktree && !precheckSnapshot.hasError ? precheckSnapshot.data : null;
  const rail = worktree ? deriveWorktreeMergeRail(precheck?.entries) : null;
  const merging = rail?.mergeInProgress ?? false;
  const ahead = rail?.totalAhead ?? 0;
  const dirty = worktree ? hasDirtyWorktreeEntries(precheck?.entries) : false;

  const hasRepos = Boolean(gitStatus && gitStatus.repos.length > 0);
  const hasFailures = Boolean(statusQueryError || (gitStatus && gitStatus.probeFailures.length > 0));

  if (!worktree && !hasRepos && !hasFailures) return null;

  const branchLabel = primaryRepo?.detached
    ? t('gitBranchDetached')
    : primaryRepo?.branch || wtBranch || (hasFailures ? t('gitBranchProbeFailedShort') : '');
  const repoCount = gitStatus?.repos.length ?? 0;

  let tone: 'conflict' | 'pending' | 'warn' | null = null;
  if (worktree) {
    tone = merging ? 'conflict' : ahead > 0 || dirty ? 'pending' : null;
  } else if (primaryRepo?.opInProgress) {
    tone = 'conflict';
  } else if (hasFailures && !hasRepos) {
    tone = 'warn';
  }

  const toneClass =
    tone === 'conflict' || tone === 'warn'
      ? 'bg-warn/10 text-warn hover:text-warn'
      : tone === 'pending'
        ? 'bg-accent/10 text-accent hover:text-accent'
        : 'bg-bg-panel text-ink-soft hover:text-ink';

  const maxBranchClass = narrow ? 'max-w-[96px]' : 'max-w-[128px]';
  const ariaText = branchLabel || t('gitBranchProbeFailedShort');

  const tipContent = worktree ? (
    <div className="space-y-1.5">
      <div className="break-all font-mono text-ink">{branchLabel}</div>
      {tone === 'conflict' ? (
        <div className="flex items-center gap-1 text-warn">
          <GitMerge size={11} className="shrink-0" />
          {t('worktreeBarConflict')}
        </div>
      ) : ahead > 0 || dirty ? (
        <div className="flex items-center gap-1 text-accent">
          <GitMerge size={11} className="shrink-0" />
          {ahead > 0 ? t('worktreeBarPending', { n: ahead }) : t('worktreeMergeDirtyBadge')}
          {ahead > 0 && dirty ? ` · ${t('worktreeMergeDirtyBadge')}` : ''}
        </div>
      ) : null}
      <div className="flex items-center gap-1 text-accent">
        <GitMerge size={11} className="shrink-0" />
        {t('worktreeChipMergeTip')}
      </div>
      {worktree.entries.map((e) => (
        <div key={`${e.path}|${e.sourceRepo}`}>
          <div className="break-all font-mono">{e.path}</div>
          <div className="break-all font-mono text-ink-faint">
            {t('worktreeChipSource')} · {e.sourceRepo}
          </div>
        </div>
      ))}
    </div>
  ) : (
    <div className="space-y-1">
      <div className="font-mono text-ink">{ariaText}</div>
      {repoCount > 1 && (
        <div className="text-ink-faint">{t('gitBranchRepoCount', { n: repoCount })}</div>
      )}
    </div>
  );

  const chipBtn = (
    <button
      ref={anchorRef}
      type="button"
      onClick={() => {
        if (worktree) useChatStore.getState().openWorktreeMerge(sessionId);
        else setPopoverOpen((v) => !v);
      }}
      aria-label={ariaText}
      aria-expanded={!worktree ? popoverOpen : undefined}
      className={`flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-1.5 font-mono text-[11px] leading-none transition hover:bg-bg-hover ${toneClass}`}
    >
      {hasFailures && !hasRepos && !worktree ? (
        <AlertTriangle size={11} className="shrink-0 self-center" />
      ) : (
        <GitBranch size={11} className="shrink-0 self-center" />
      )}
      {!hideText && branchLabel && (
        <span className={`truncate ${maxBranchClass}`}>{branchLabel}</span>
      )}
      {!hideText && !worktree && repoCount > 1 && (
        <span className="shrink-0 text-[10px] text-ink-faint tabular-nums">×{repoCount}</span>
      )}
    </button>
  );

  return (
    <>
      <Tip content={tipContent} disabled={!worktree && popoverOpen}>
        {chipBtn}
      </Tip>
      {!worktree && (gitStatus || statusQueryError) && (
        <GitBranchPopover
          open={popoverOpen}
          anchorRef={anchorRef}
          status={
            gitStatus
              ? statusQueryError
                ? {
                    ...gitStatus,
                    probeFailures: [
                      ...gitStatus.probeFailures,
                      { root: '', code: 'PROBE_FAILED', detail: String(gitSnap.error ?? '') },
                    ],
                  }
                : gitStatus
              : {
                  repos: [],
                  nonGitRoots: [],
                  probeFailures: [{ root: '', code: 'PROBE_FAILED', detail: String(gitSnap.error ?? '') }],
                  isWorktree: false,
                }
          }
          onClose={() => setPopoverOpen(false)}
          onRetry={() => {
            void refreshSessionGitStatus(sessionId);
          }}
        />
      )}
    </>
  );
}
