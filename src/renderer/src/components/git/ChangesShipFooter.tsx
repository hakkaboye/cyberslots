/**
 * ChangesShipFooter — 变更 Tab 底部的轻提交/推送栏（WorkspacePanel 外挂 sibling）。
 * 即使 changes.length === 0（如仅剩未推送提交或探测失败）仍保持挂载。
 */

import { AlertTriangle, GitCommitHorizontal, RefreshCw, Upload, X } from 'lucide-react';

import { deriveChangesFooterState } from '@shared/gitShip';
import type { SessionChangeEntry } from '@shared/ipc';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import {
  refreshSessionGitStatus,
  serializeGitWorktreeKey,
  useSessionGitStatus,
} from '../../hooks/useSessionGitStatus';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';

export function ChangesShipFooter({
  sessionId,
  changes,
  archived,
}: {
  sessionId: string;
  changes: ReadonlyArray<SessionChangeEntry>;
  archived: boolean;
}): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const dirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  const changesTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const dialogOpen = useChatStore((s) => s.gitCommitDialog?.sessionId === sessionId);
  const pushError = useChatStore((s) => s.gitPushError[sessionId] ?? null);

  const canShip = Boolean(
    meta &&
      meta.chatMode === 'work' &&
      !archived &&
      !meta.archived &&
      !meta.sidechat &&
      !isHiddenDerivedSession(meta),
  );
  const worktreeKey = serializeGitWorktreeKey(meta?.worktree);

  const snap = useSessionGitStatus(sessionId, {
    enabled: Boolean(meta && meta.chatMode === 'work' && !meta.archived),
    status: meta?.status,
    dirtyNonce,
    changesRefreshTick: changesTick,
    worktreeKey,
  });
  const gitStatus = snap.hasData ? (snap.data ?? null) : null;
  const effectiveStatus =
    gitStatus
      ? snap.hasError && canShip
        ? {
            ...gitStatus,
            probeFailures: [
              ...gitStatus.probeFailures,
              { root: '', code: 'PROBE_FAILED' as const, detail: String(snap.error ?? '') },
            ],
          }
        : gitStatus
      : snap.hasError && canShip
        ? { repos: [], nonGitRoots: [], probeFailures: [{ root: '', code: 'PROBE_FAILED' as const, detail: String(snap.error ?? '') }], isWorktree: Boolean(meta?.worktree) }
        : null;

  const footer = deriveChangesFooterState({
    status: effectiveStatus,
    changes,
    canShip,
    isWorktree: Boolean(meta?.worktree),
    dialogOpenForSession: dialogOpen,
    pushError,
    compact: false,
  });

  if (!footer.visible && !(canShip && pushError)) return null;

  const summaryText = (() => {
    switch (footer.kind) {
      case 'probe-failed':
        return t('gitBranchProbeFailedShort');
      case 'op-in-progress':
        return t('gitBranchOpInProgress', { op: footer.opInProgress ?? 'git' });
      case 'dirty':
        return footer.uncommittedCount > 0
          ? t('gitShipUncommittedCount', { n: footer.uncommittedCount })
          : t('gitShipWorkspaceDirtyCount', { n: footer.workspaceDirtyCount });
      case 'push-mismatch':
        return t('gitShipNeedConfirmPush');
      case 'push-behind':
        return t('gitShipBehindSummary', { n: footer.pushBehindTotal });
      case 'push-ready':
        return t('gitShipAheadSummary', { n: footer.pushAheadTotal });
      case 'push-no-upstream':
        return t('gitShipNoUpstreamShort');
      case 'detached':
        return t('gitBranchDetached');
      default:
        return '';
    }
  })();

  const primaryBtn = (() => {
    switch (footer.kind) {
      case 'probe-failed':
        return { action: 'retry' as const, label: t('gitBranchRetry') };
      case 'dirty':
        return { action: 'commit' as const, label: t('gitShipCommitEllipsis') };
      case 'push-ready':
        return {
          action: 'push' as const,
          label: footer.canAutoPush
            ? t('gitShipPushCount', { n: footer.pushAheadTotal })
            : t('gitShipPushEllipsis'),
        };
      case 'push-no-upstream':
        return { action: 'push' as const, label: t('gitShipPushUpstream') };
      case 'push-mismatch':
        return { action: 'push' as const, label: t('gitShipPushEllipsis') };
      default:
        return null;
    }
  })();

  const showInlinePush =
    footer.kind === 'dirty' &&
    footer.inlinePushCount > 0 &&
    !footer.opInProgress;

  const onAction = (action: 'retry' | 'commit' | 'push'): void => {
    if (footer.actionsDisabled) return;
    if (action === 'retry') {
      void refreshSessionGitStatus(sessionId);
      return;
    }
    useChatStore.getState().openGitCommitDialog({ sessionId, mode: action });
  };

  return (
    <div
      data-testid="changes-ship-footer"
      className="shrink-0 border-t border-line/45 bg-bg-panel/40 px-3 py-2"
    >
      {pushError && (
        <div className="mb-1.5 flex items-center gap-1.5 rounded-lg bg-err/10 px-2 py-1 text-[11px] text-err">
          <AlertTriangle size={12} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {pushError.results.find((r) => r.status === 'error')?.stderrTail || t('gitShipPushFailedTitle')}
          </span>
          <button
            type="button"
            disabled={footer.actionsDisabled}
            onClick={() => useChatStore.getState().openGitCommitDialog({ sessionId, mode: 'push' })}
            className="shrink-0 whitespace-nowrap font-medium hover:underline disabled:opacity-50"
          >
            {t('gitShipRetryPush')}
          </button>
          <button
            type="button"
            aria-label={t('gitShipDismiss')}
            onClick={() => useChatStore.getState().clearGitPushError(sessionId)}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-err/15"
          >
            <X size={10} />
          </button>
        </div>
      )}
      {footer.visible && (
      <div className="flex min-w-0 items-center gap-2">
        {(footer.hasPartialProbeFailure && footer.kind !== 'probe-failed') || snap.hasError || footer.kind === 'op-in-progress' ? (
          <AlertTriangle size={12} className="shrink-0 text-warn" />
        ) : null}
        {snap.hasError && footer.kind !== 'probe-failed' && (
          <button
            type="button"
            disabled={footer.actionsDisabled}
            aria-label={t('gitBranchRetry')}
            onClick={() => onAction('retry')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-warn transition hover:bg-bg-hover disabled:opacity-50"
          >
            <RefreshCw size={11} />
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-soft tabular-nums">
          {summaryText}
        </span>
        {primaryBtn && (
          <button
            type="button"
            disabled={footer.actionsDisabled}
            onClick={() => onAction(primaryBtn.action)}
            className="flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-accent/15 px-2 text-[11px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-50"
          >
            {primaryBtn.action === 'retry' ? (
              <RefreshCw size={11} className="shrink-0" />
            ) : primaryBtn.action === 'commit' ? (
              <GitCommitHorizontal size={11} className="shrink-0" />
            ) : (
              <Upload size={11} className="shrink-0" />
            )}
            <span>{primaryBtn.label}</span>
          </button>
        )}
        {showInlinePush && (
          <button
            type="button"
            disabled={footer.actionsDisabled}
            onClick={() => onAction('push')}
            aria-label={t('gitShipPushCount', { n: footer.inlinePushCount })}
            className="flex h-6 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 font-mono text-[10.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50 tabular-nums"
          >
            <Upload size={10} className="shrink-0" />
            <span>{footer.inlinePushCount}</span>
          </button>
        )}
      </div>
      )}
    </div>
  );
}
