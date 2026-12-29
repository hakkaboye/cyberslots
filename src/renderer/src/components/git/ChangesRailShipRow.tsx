/**
 * ChangesRailShipRow — 变更 Rail 展开区固定底行（位于 max-h-44 滚动容器之外）。
 * 约束：必须用 <RailRow as="div">（禁 as="li"），保护 RailAlignment.test 与 EditCard.align.test。
 */

import { AlertTriangle, GitCommitHorizontal, RefreshCw, Upload } from 'lucide-react';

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
import { RAIL_TRAIL_ACTIONS } from '../railLayout';
import { RailLeadSpacer, RailRow } from '../railRow';

export function ChangesRailShipRow({
  sessionId,
  entries,
  collapsed = false,
}: {
  sessionId: string;
  entries: ReadonlyArray<SessionChangeEntry>;
  collapsed?: boolean;
}): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const dirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  const changesTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const dialogOpen = useChatStore((s) => s.gitCommitDialog?.sessionId === sessionId);

  const canShip = Boolean(
    meta &&
      meta.chatMode === 'work' &&
      !meta.archived &&
      !meta.sidechat &&
      !isHiddenDerivedSession(meta),
  );
  const worktreeKey = serializeGitWorktreeKey(meta?.worktree);

  const snap = useSessionGitStatus(sessionId, {
    enabled: Boolean(canShip && !collapsed),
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
    changes: entries,
    canShip,
    isWorktree: Boolean(meta?.worktree),
    dialogOpenForSession: dialogOpen,
    pushError: null,
    compact: true,
  });

  if (!footer.visible) {
    // 收起态延迟探测期间保留惰性容器骨架，满足 DOM `inert` 契约且零无效 git:session-status IPC。
    if (canShip && collapsed) {
      return (
        <div
          data-testid="changes-rail-ship-row"
          className="pb-1 pt-0.5"
          {...({ inert: '' } as React.HTMLAttributes<HTMLDivElement>)}
        />
      );
    }
    return null;
  }

  const label = (() => {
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
        return t('gitBranchBehindOnly', { behind: footer.pushBehindTotal });
      case 'push-ready':
        return t('gitBranchAheadOnly', { ahead: footer.pushAheadTotal });
      case 'push-no-upstream':
        return t('gitShipNoUpstreamShort');
      case 'detached':
        return t('gitBranchDetached');
      default:
        return t('gitShipCompactCount', { n: footer.workspaceDirtyCount });
    }
  })();

  const primaryAction =
    footer.kind === 'probe-failed'
      ? { action: 'retry' as const, label: t('gitBranchRetry') }
      : footer.kind === 'dirty'
        ? { action: 'commit' as const, label: t('gitShipCommitEllipsis') }
        : footer.kind === 'push-ready'
          ? {
              action: 'push' as const,
              label: footer.canAutoPush
                ? t('gitShipPushCount', { n: footer.pushAheadTotal })
                : t('gitShipPushEllipsis'),
            }
          : footer.kind === 'push-no-upstream'
            ? { action: 'push' as const, label: t('gitShipPushUpstream') }
            : footer.kind === 'push-mismatch'
              ? { action: 'push' as const, label: t('gitShipPushEllipsis') }
              : null;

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
      data-testid="changes-rail-ship-row"
      className="pb-1 pt-0.5"
      {...(collapsed ? ({ inert: '' } as React.HTMLAttributes<HTMLDivElement>) : {})}
    >
      <RailRow as="div" className="text-[11px]">
        <RailLeadSpacer />
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-ink-soft">
          {(footer.hasPartialProbeFailure || snap.hasError || footer.kind === 'probe-failed' || footer.kind === 'op-in-progress') && (
            <AlertTriangle size={11} className="shrink-0 text-warn" />
          )}
          <span className="truncate tabular-nums">{label}</span>
        </span>
        {(primaryAction || (snap.hasError && footer.kind !== 'probe-failed')) && (
          <span className={RAIL_TRAIL_ACTIONS}>
            {snap.hasError && footer.kind !== 'probe-failed' && (
              <button
                type="button"
                disabled={footer.actionsDisabled}
                aria-label={t('gitBranchRetry')}
                onClick={() => onAction('retry')}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-warn transition hover:bg-bg-hover disabled:opacity-50"
              >
                <RefreshCw size={10} />
              </button>
            )}
            {primaryAction && (
              <button
                type="button"
                disabled={footer.actionsDisabled}
                onClick={() => onAction(primaryAction.action)}
                className="flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-accent/15 px-1.5 text-[10.5px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-50"
              >
                {primaryAction.action === 'retry' ? (
                  <RefreshCw size={10} className="shrink-0" />
                ) : primaryAction.action === 'commit' ? (
                  <GitCommitHorizontal size={10} className="shrink-0" />
                ) : (
                  <Upload size={10} className="shrink-0" />
                )}
                <span>{primaryAction.label}</span>
              </button>
            )}
          </span>
        )}
      </RailRow>
    </div>
  );
}
