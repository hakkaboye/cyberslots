/**
 * GitRepoCard — GitCommitDialog 内的单检出卡片（支持 commit / push 双模式）。
 * 遵守 UI 公理 D1/D2：卡片内控件与徽标采用无边框轻底衬，禁套实线小方盒。
 */

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, GitBranch } from 'lucide-react';

import { baseName } from '@shared/format';
import {
  needsExplicitPushTarget,
  type GitCommitPlanBlockedItem,
  type GitCommitPlanEntry,
  type GitCommitPlanRepo,
  type GitRepoStatus,
  type GitShipErrorCode,
} from '@shared/gitShip';
import { validatePushDraft, type GitShipRepoOutcome } from '@shared-ui/hooks/useGitShipController';
import { useT } from '../../i18n';
import { showToast } from '../../store/toastStore';
import { ChangeEntryChips } from '../ChangesBar';
import { FileLabel } from '../changedFilePath';
import { DiffStat } from '../changeStats';
import { Select } from '../Select';
import { Tip } from '../Tip';

const ACTION_COLOR: Record<GitCommitPlanEntry['netAction'], string> = {
  A: 'text-ok',
  M: 'text-warn',
  D: 'text-err',
  U: 'text-err',
  T: 'text-ink-soft',
};

function errorCodeLabel(t: ReturnType<typeof useT>, code?: GitShipErrorCode): string {
  switch (code) {
    case 'HOOK_FAILED': return t('gitShipErrHookFailed');
    case 'SIGNING_FAILED': return t('gitShipErrSigningFailed');
    case 'AUTH_FAILED': return t('gitShipErrAuthFailed');
    case 'HOST_KEY_FAILED': return t('gitShipErrHostKeyFailed');
    case 'NON_FAST_FORWARD': return t('gitShipErrNonFastForward');
    case 'PROTECTED_BRANCH': return t('gitShipErrProtectedBranch');
    case 'NO_COMMITS': return t('gitShipErrNoCommits');
    case 'NO_REMOTE': return t('gitShipErrNoRemote');
    case 'PUSH_TARGET_MISMATCH': return t('gitShipErrPushMismatch');
    case 'URL_REMOTE_UPSTREAM': return t('gitShipErrUrlRemoteUpstream');
    case 'PLAN_STALE': return t('gitShipErrPlanStale');
    case 'BRANCH_CHANGED': return t('gitShipErrBranchChanged');
    case 'REPO_OP_IN_PROGRESS': return t('gitShipErrRepoOpInProgress');
    case 'LOCK_CONTENDED': return t('gitShipErrLockContended');
    case 'PUSH_IN_PROGRESS': return t('gitShipErrPushInProgress');
    case 'TIMEOUT': return t('gitShipErrTimeout');
    case 'PROBE_FAILED': return t('gitShipErrProbeFailed');
    default: return t('gitShipErrUnknown');
  }
}

function blockedReasonLabel(t: ReturnType<typeof useT>, reason: GitCommitPlanBlockedItem['reason']): string {
  switch (reason) {
    case 'conflict': return t('gitShipBlockedConflict');
    case 'nested-repo': return t('gitShipBlockedNestedRepo');
    case 'rm-cached': return t('gitShipBlockedRmCached');
    case 'staged-deleted': return t('gitShipBlockedStagedDeleted');
    case 'gitlink-dirty': return t('gitShipBlockedGitlinkDirty');
  }
}

function GitErrorBlock({
  title,
  code,
  stderrTail,
  detail,
  truncated,
  note,
}: {
  title: string;
  code?: GitShipErrorCode;
  stderrTail?: string;
  detail?: string;
  truncated?: boolean;
  note?: string;
}): JSX.Element {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const fullText = detail || stderrTail || '';
  const hasExpand = Boolean(detail && detail !== stderrTail);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const onCopy = async (): Promise<void> => {
    if (!fullText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      showToast({ message: t('gitShipOutputCopied'), kind: 'success' });
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="mt-2 rounded-lg bg-err/10 px-3 py-2 text-[11.5px]">
      <div className="flex items-center gap-1.5 text-err">
        <AlertTriangle size={12} className="shrink-0" />
        <span className="min-w-0 flex-1 font-medium">{title}</span>
        {code && <span className="shrink-0 font-mono text-[10px] opacity-80">{code}</span>}
        {fullText && (
          <button
            type="button"
            aria-label={t('gitShipCopyOutput')}
            onClick={() => void onCopy()}
            className="flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[10.5px] text-err/90 transition hover:bg-err/15"
          >
            {copied ? <Check size={10} /> : <Copy size={10} />}
            <span>{t('gitShipCopyOutput')}</span>
          </button>
        )}
      </div>
      <div className="mt-0.5 text-[11px] text-ink-soft">{errorCodeLabel(t, code)}</div>
      {stderrTail && (
        <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[10.5px] leading-4 text-ink">
          {stderrTail}
        </pre>
      )}
      {hasExpand && (
        <details className="mt-1.5">
          <summary className="cursor-pointer select-none text-[10.5px] font-medium text-err">
            {t('gitShipExpandDetail')}
            {truncated ? ' …' : ''}
          </summary>
          <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg-panel/80 px-2.5 py-2 font-mono text-[10.5px] leading-4 text-ink-soft">
            {detail}
          </pre>
        </details>
      )}
      {note && <div className="mt-1.5 text-[10.5px] text-ink-faint">{note}</div>}
    </div>
  );
}

function FileCheckRow({
  entry,
  checkoutTop,
  checked,
  disabled,
  onToggle,
}: {
  entry: GitCommitPlanEntry;
  checkoutTop: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}): JSX.Element {
  const t = useT();
  const claimants = entry.claimants ?? [];
  const claimantTitles = claimants
    .map((c) => c.title || c.sessionId.slice(0, 6))
    .join(', ');

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className="flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left text-[12px] leading-[18px] transition hover:bg-bg-hover/70 disabled:opacity-50"
    >
      <span
        className={`flex h-3.5 w-3.5 shrink-0 self-center items-center justify-center rounded transition ${
          checked ? 'bg-accent text-white' : 'bg-bg-active text-transparent'
        }`}
      >
        <Check size={10} />
      </span>
      <span className={`w-3 shrink-0 text-center font-mono text-[10.5px] font-semibold leading-[18px] ${ACTION_COLOR[entry.netAction]}`}>
        {entry.netAction}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <FileLabel
          path={entry.absPath}
          name={baseName(entry.path)}
          root={checkoutTop}
          tip={false}
        />
        <ChangeEntryChips
          borderless
          entry={{
            path: entry.absPath,
            name: baseName(entry.path),
            status: 'modified',
            adds: entry.adds ?? 0,
            dels: entry.dels ?? 0,
            sessions: claimants.length + 1,
            ...(entry.gitState ? { gitState: entry.gitState } : {}),
            ...(entry.externalModified ? { externalModified: true } : {}),
          }}
        />
        {claimants.length > 0 && (
          <Tip content={t('gitShipCoEditTip', { titles: claimantTitles })}>
            <span className="shrink-0 self-center whitespace-nowrap rounded bg-warn/12 px-1 text-[10px] leading-4 text-warn">
              {t('gitShipCoEditBadge', { n: claimants.length })}
            </span>
          </Tip>
        )}
        {entry.gitState === 'staged' && (
          <Tip content={t('gitShipStagedOverwriteTip')}>
            <span className="inline-flex shrink-0 self-center items-center text-warn/80" aria-label={t('gitShipStagedOverwriteTip')}>
              <AlertTriangle size={10} />
            </span>
          </Tip>
        )}
      </span>
      {(entry.adds !== undefined || entry.dels !== undefined) && (
        <DiffStat adds={entry.adds ?? 0} dels={entry.dels ?? 0} className="self-center" />
      )}
    </button>
  );
}

export function GitCommitRepoCard({
  repo,
  isWorktree,
  selectedPaths,
  disabled,
  messageMode,
  repoMessage,
  outcome,
  onToggleFile,
  onSetRepoSelection,
  onChangeRepoMessage,
}: {
  repo: GitCommitPlanRepo;
  isWorktree: boolean;
  selectedPaths: Set<string>;
  disabled: boolean;
  messageMode: 'unified' | 'per-repo';
  repoMessage: string;
  outcome?: GitShipRepoOutcome;
  onToggleFile: (relPath: string) => void;
  onSetRepoSelection: (paths: readonly string[]) => void;
  onChangeRepoMessage: (msg: string) => void;
}): JSX.Element {
  const t = useT();
  const status = repo.status;
  const wtMode = isWorktree && status.isLinkedWorktree;
  const doneCommitted = outcome?.commitStatus === 'done';

  const renderSection = (
    title: string,
    items: GitCommitPlanEntry[],
    opts?: { warn?: string; truncatedNote?: string },
  ): JSX.Element | null => {
    if (items.length === 0) return null;
    const allPaths = items.map((i) => i.path);
    const allChecked = allPaths.every((p) => selectedPaths.has(p));
    const toggleAll = (): void => {
      const next = new Set(selectedPaths);
      if (allChecked) {
        for (const p of allPaths) next.delete(p);
      } else {
        for (const p of allPaths) next.add(p);
      }
      onSetRepoSelection([...next]);
    };
    return (
      <div className="mt-2">
        <div className="mb-1 flex items-center gap-2 px-1">
          <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink-soft">
            {title}
            {opts?.truncatedNote ? <span className="ml-1 text-ink-faint">{opts.truncatedNote}</span> : null}
          </span>
          <button
            type="button"
            disabled={disabled || doneCommitted}
            onClick={toggleAll}
            className="shrink-0 text-[10.5px] text-ink-faint transition hover:text-ink disabled:opacity-50"
          >
            {allChecked ? t('gitShipClearSelection') : t('gitShipSelectAll')}
          </button>
        </div>
        {opts?.warn && (
          <p className="mb-1 px-1 text-[10.5px] leading-snug text-warn/90">{opts.warn}</p>
        )}
        <div className="space-y-0.5">
          {items.map((item) => (
            <FileCheckRow
              key={item.path}
              entry={item}
              checkoutTop={status.checkoutTop}
              checked={selectedPaths.has(item.path)}
              disabled={disabled || doneCommitted}
              onToggle={() => onToggleFile(item.path)}
            />
          ))}
        </div>
      </div>
    );
  };

  const hasAnyFile =
    repo.exclusive.length > 0 ||
    repo.sharedOrExternal.length > 0 ||
    repo.worktreeFiles.length > 0 ||
    repo.otherDirty.length > 0;

  return (
    <div className="rounded-xl bg-bg-panel/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <GitBranch size={13} className="shrink-0 text-ink-faint" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
          {baseName(status.checkoutTop)}
          <span className="ml-1.5 font-mono text-[11px] font-normal text-ink-faint">
            {status.detached ? t('gitBranchDetached') : status.branch || 'HEAD'}
          </span>
        </span>
        {status.isLinkedWorktree && (
          <span className="shrink-0 rounded bg-bg-active px-1.5 text-[10px] leading-4 text-ink-soft">
            {t('gitBranchLinkedWt')}
          </span>
        )}
        {outcome?.commitStatus === 'done' && (
          <span
            className={`shrink-0 whitespace-nowrap rounded px-1.5 text-[10px] leading-4 ${
              outcome.pushStatus === 'skipped' || outcome.indexSyncFailed || outcome.postCommitTimeout
                ? 'bg-warn/12 text-warn'
                : 'bg-ok/12 text-ok'
            }`}
          >
            {outcome.pushStatus === 'done'
              ? t('gitShipPushedBadge', {
                  target: `${outcome.pushRemote ?? status.pushRemote ?? ''}/${outcome.pushBranch ?? status.branch}`,
                })
              : outcome.pushStatus === 'skipped'
                ? `${outcome.hash ? `${outcome.hash} · ` : ''}${t('gitShipPushSkippedLabel')}`
                : !status.detached && !status.unborn && status.remotes.length > 0 && outcome.pushStatus !== 'noop'
                  ? t('gitShipCommittedPendingPushBadge', { hash: outcome.hash ?? '' })
                  : outcome.hash ?? ''}
          </span>
        )}
      </div>

      {status.opInProgress && (
        <div className="mt-1.5 text-[11px] text-warn">
          {t('gitBranchOpInProgress', { op: status.opInProgress })}
        </div>
      )}

      {!hasAnyFile && repo.blocked.length === 0 && (
        <div className="mt-2 px-1 text-[11.5px] text-ink-faint">{t('gitShipSectionSessionEmpty')}</div>
      )}

      {wtMode
        ? renderSection(
            t('gitShipSectionWorktree', { n: repo.worktreeFiles.length }),
            repo.worktreeFiles,
          )
        : (
          <>
            {repo.exclusive.length === 0 && (repo.sharedOrExternal.length > 0 || repo.otherDirty.length > 0) && (
              <div className="mt-1.5 px-1 text-[11px] text-ink-faint">
                {t('gitShipSectionSessionEmpty')}
              </div>
            )}
            {renderSection(t('gitShipSectionSession', { n: repo.exclusive.length }), repo.exclusive)}
            {renderSection(
              t('gitShipSectionShared', { n: repo.sharedOrExternal.length }),
              repo.sharedOrExternal,
              { warn: t('gitShipSectionSharedWarn') },
            )}
            {renderSection(
              t('gitShipSectionOtherDirty', { n: repo.otherDirty.length }),
              repo.otherDirty,
              repo.otherDirtyTruncated
                ? {
                    truncatedNote: t('gitShipSectionOtherDirtyTruncated', {
                      total: repo.otherDirtyTotal,
                      shown: repo.otherDirty.length,
                    }),
                  }
                : undefined,
            )}
          </>
        )}

      {repo.blocked.length > 0 && (
        <div className="mt-2 px-1">
          <div className="mb-0.5 text-[11px] font-medium text-ink-faint">
            {t('gitShipSectionBlocked', { n: repo.blocked.length })}
          </div>
          <div className="space-y-0.5">
            {repo.blocked.map((b) => (
              <div key={`${b.path}-${b.reason}`} className="flex items-center gap-2 text-[11px] text-ink-faint">
                <span className="min-w-0 flex-1 truncate font-mono">{b.path}</span>
                <span className="shrink-0 whitespace-nowrap text-[10px] text-warn/90">{blockedReasonLabel(t, b.reason)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {messageMode === 'per-repo' && !doneCommitted && (
        <textarea
          rows={2}
          disabled={disabled}
          value={repoMessage}
          onChange={(e) => onChangeRepoMessage(e.target.value)}
          placeholder={t('gitShipMessagePh')}
          className="mt-2 w-full resize-none rounded-lg bg-bg-input/60 px-2.5 py-1.5 text-[12px] leading-snug text-ink outline-none placeholder:text-ink-faint"
        />
      )}

      {outcome?.commitStatus === 'done' && (outcome.indexSyncFailed || outcome.postCommitTimeout) && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-warn/10 px-3 py-2 text-[11px] text-warn">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            {[
              outcome.indexSyncFailed ? (outcome.indexSyncError || t('gitShipErrProbeFailed')) : '',
              outcome.postCommitTimeout ? t('gitShipErrTimeout') : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
      )}

      {outcome?.commitStatus === 'error' && outcome.commitError && (
        <GitErrorBlock
          title={t('gitShipCommitFailedTitle')}
          code={outcome.commitError.code}
          stderrTail={outcome.commitError.stderrTail}
          detail={outcome.commitError.detail}
          truncated={outcome.commitError.truncated}
          note={
            outcome.commitError.code === 'HOOK_FAILED' ||
            outcome.commitError.code === 'TIMEOUT' ||
            outcome.commitError.code === 'UNKNOWN'
              ? t('gitShipHookCleanIndexNote')
              : undefined
          }
        />
      )}

      {outcome?.pushStatus === 'error' && outcome.pushError && (
        <GitErrorBlock
          title={t('gitShipCommitDonePushFailed', { hash: outcome.hash ?? '' })}
          code={outcome.pushError.code}
          stderrTail={outcome.pushError.stderrTail}
          detail={outcome.pushError.detail}
          truncated={outcome.pushError.truncated}
        />
      )}
    </div>
  );
}

export function GitPushRepoCard({
  repo,
  selected,
  disabled,
  draft,
  setUpstream,
  outcome,
  onToggle,
  onChangeDraft,
  onChangeSetUpstream,
}: {
  repo: GitRepoStatus;
  selected: boolean;
  disabled: boolean;
  draft: { remote: string; remoteBranch: string };
  setUpstream: boolean;
  outcome?: GitShipRepoOutcome;
  onToggle: () => void;
  onChangeDraft: (patch: Partial<{ remote: string; remoteBranch: string }>) => void;
  onChangeSetUpstream: (value: boolean) => void;
}): JSX.Element {
  const t = useT();
  const behind = repo.pushBehind ?? 0;
  const noRemotes = repo.remotes.length === 0;
  const blocked =
    repo.detached ||
    repo.unborn ||
    !repo.hasLocalCommit ||
    Boolean(repo.opInProgress) ||
    behind > 0 ||
    noRemotes;
  const needsExplicit = needsExplicitPushTarget(repo);
  const draftInvalid = !blocked && !validatePushDraft(repo, draft);
  const upstreamText =
    repo.upstreamRemote && repo.upstreamBranch ? `${repo.upstreamRemote}/${repo.upstreamBranch}` : '';

  return (
    <div className="rounded-xl bg-bg-panel/60 px-3 py-2.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={selected && !blocked}
        disabled={disabled || blocked}
        onClick={onToggle}
        className="flex w-full items-center gap-2 text-left disabled:opacity-50"
      >
        <span
          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded transition ${
            selected && !blocked ? 'bg-accent text-white' : 'bg-bg-active text-transparent'
          }`}
        >
          <Check size={10} />
        </span>
        <GitBranch size={12} className="shrink-0 text-ink-faint" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
          {baseName(repo.checkoutTop)}
          <span className="ml-1.5 font-mono text-[11px] font-normal text-ink-faint">
            {repo.detached ? t('gitBranchDetached') : repo.branch || 'HEAD'}
          </span>
        </span>
        {repo.pushAhead !== undefined && repo.pushAhead > 0 && (
          <span className="shrink-0 font-mono text-[10.5px] text-accent tabular-nums">
            {t('gitBranchAheadOnly', { ahead: repo.pushAhead })}
          </span>
        )}
        {outcome?.pushStatus === 'done' && (
          <span className="shrink-0 whitespace-nowrap rounded bg-ok/12 px-1.5 text-[10px] leading-4 text-ok">
            {t('gitShipPushedBadge', {
              target: `${outcome.pushRemote ?? draft.remote}/${outcome.pushBranch ?? draft.remoteBranch}`,
            })}
          </span>
        )}
      </button>

      {noRemotes && (
        <div className="mt-1.5 text-[11px] text-ink-faint">{t('gitShipDisableNoRemote')}</div>
      )}
      {behind > 0 && (
        <div className="mt-1.5 text-[11px] text-warn">
          {t('gitShipPushSkippedBehind', { n: behind })}
        </div>
      )}
      {repo.pushMismatch && upstreamText && (
        <div className="mt-1.5 text-[11px] leading-snug text-warn">
          {t('gitShipPushMismatchWarn', { branch: repo.branch, upstream: upstreamText })}
        </div>
      )}
      {!repo.hasUpstream && !blocked && (
        <div className="mt-1.5 text-[11px] text-ink-faint">{t('gitShipPushNoUpstreamSelect')}</div>
      )}
      {draftInvalid && (
        <div className="mt-1 text-[10.5px] text-err">{t('gitShipErrPushMismatch')}</div>
      )}

      {needsExplicit && !blocked && (
        <div className="mt-2 grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-0.5 block text-[10.5px] text-ink-faint">{t('gitShipPushRemoteLabel')}</span>
            <Select
              disabled={disabled}
              value={draft.remote}
              onChange={(value) => onChangeDraft({ remote: value })}
              className="w-full rounded-md bg-bg-input/60 px-2 py-1 font-mono text-[11.5px] text-ink outline-none"
            >
              {repo.remotes.map((rem) => (
                <option key={rem} value={rem}>{rem}</option>
              ))}
            </Select>
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[10.5px] text-ink-faint">{t('gitShipPushBranchLabel')}</span>
            <input
              type="text"
              disabled={disabled}
              value={draft.remoteBranch}
              placeholder={t('gitShipPushBranchPh')}
              onChange={(e) => onChangeDraft({ remoteBranch: e.target.value })}
              className="w-full rounded-md bg-bg-input/60 px-2 py-1 font-mono text-[11.5px] text-ink outline-none placeholder:text-ink-faint"
            />
          </label>
        </div>
      )}

      {!repo.hasUpstream && !blocked && (
        <label className="mt-2 flex cursor-pointer items-center gap-1.5 text-[11px] text-ink-soft">
          <input
            type="checkbox"
            checked={setUpstream}
            disabled={disabled}
            onChange={(e) => onChangeSetUpstream(e.target.checked)}
            className="accent-accent"
          />
          <span>{t('gitShipPushUpstream')}</span>
        </label>
      )}

      {outcome?.pushStatus === 'error' && outcome.pushError && (
        <GitErrorBlock
          title={t('gitShipPushFailedTitle')}
          code={outcome.pushError.code}
          stderrTail={outcome.pushError.stderrTail}
          detail={outcome.pushError.detail}
          truncated={outcome.pushError.truncated}
        />
      )}
    </div>
  );
}
