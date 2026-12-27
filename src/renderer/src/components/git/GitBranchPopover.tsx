/**
 * GitBranchPopover — 普通 Git 工作区只读分支信息与复制浮层（useEscClose）。
 */

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, GitBranch, RefreshCw } from 'lucide-react';

import { baseName } from '@shared/format';
import type { SessionGitStatus } from '@shared/gitShip';
import { useEscClose } from '../../hooks/useEscClose';
import { useT } from '../../i18n';
import { showToast } from '../../store/toastStore';
import PopoverSurface from '../PopoverSurface';

export function GitBranchPopover({
  open,
  anchorRef,
  status,
  onClose,
  onRetry,
}: {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement>;
  status: SessionGitStatus;
  onClose: () => void;
  onRetry: () => void;
}): JSX.Element | null {
  const t = useT();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEscClose(open, onClose);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const copyBranch = async (key: string, branch: string): Promise<void> => {
    if (!branch) return;
    try {
      await navigator.clipboard.writeText(branch);
      setCopiedKey(key);
      showToast({ message: t('gitBranchCopied'), kind: 'success' });
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } catch {
      /* 剪贴板不可用时静默降级 */
    }
  };

  if (!open) return null;

  return (
    <PopoverSurface
      open={open}
      anchorRef={anchorRef}
      align="bottom-start"
      fitViewport
      onDismiss={onClose}
      className="w-[300px] max-w-[90vw] rounded-xl border border-line/70 bg-bg p-2.5 shadow-xl"
    >
      <div className="scroll-quiet max-h-[min(60vh,calc(var(--popover-avail-h,60vh)-24px))] space-y-2 overflow-y-auto overscroll-contain">
        {status.repos.map((repo) => {
          const upstreamText =
            repo.upstreamRemote && repo.upstreamBranch
              ? `${repo.upstreamRemote}/${repo.upstreamBranch}`
              : '';
          const isCopied = copiedKey === repo.checkoutKey;
          return (
            <div key={repo.checkoutKey} className="rounded-lg bg-bg-panel/70 px-2.5 py-2">
              <div className="flex items-center gap-1.5">
                <GitBranch size={12} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium text-ink">
                  {repo.detached ? t('gitBranchDetached') : repo.branch || 'HEAD'}
                </span>
                {repo.branch && !repo.detached && (
                  <button
                    type="button"
                    aria-label={t('gitBranchCopy')}
                    onClick={() => void copyBranch(repo.checkoutKey, repo.branch)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    {isCopied ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
                  </button>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-ink-faint">
                <span className="truncate font-mono">{baseName(repo.checkoutTop)}</span>
                {repo.isLinkedWorktree && (
                  <span className="shrink-0 whitespace-nowrap rounded bg-bg-active px-1 text-[10px] leading-4 text-ink-soft">
                    {t('gitBranchLinkedWt')}
                  </span>
                )}
                {repo.pushAhead !== undefined && repo.pushBehind !== undefined && (repo.pushAhead > 0 || repo.pushBehind > 0) && (
                  <span className="font-mono text-ink-soft tabular-nums">
                    {repo.pushAhead > 0 && repo.pushBehind > 0
                      ? t('gitBranchAheadBehind', { ahead: repo.pushAhead, behind: repo.pushBehind })
                      : repo.pushAhead > 0
                        ? t('gitBranchAheadOnly', { ahead: repo.pushAhead })
                        : t('gitBranchBehindOnly', { behind: repo.pushBehind })}
                  </span>
                )}
              </div>
              {repo.opInProgress && (
                <div className="mt-1 text-[10.5px] text-warn">
                  {t('gitBranchOpInProgress', { op: repo.opInProgress })}
                </div>
              )}
              {repo.pushMismatch && upstreamText && (
                <div className="mt-1 text-[10.5px] text-warn">
                  {t('gitBranchPushMismatch', { branch: repo.branch, upstream: upstreamText })}
                </div>
              )}
              {!repo.hasUpstream && !repo.detached && !repo.unborn && repo.remotes.length > 0 && (
                <div className="mt-1 text-[10.5px] text-ink-faint">
                  {t('gitBranchNoUpstream')}
                </div>
              )}
            </div>
          );
        })}

        {status.probeFailures.length > 0 && (
          <div className="rounded-lg bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
            {status.probeFailures.map((f, i) => (
              <div key={`${f.root}-${i}`} className="flex items-start gap-1.5">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">
                  {t('gitBranchProbeFailed', { detail: f.detail })}
                </span>
              </div>
            ))}
            <button
              type="button"
              onClick={onRetry}
              className="mt-1.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-warn transition hover:bg-warn/15"
            >
              <RefreshCw size={10} />
              {t('gitBranchRetry')}
            </button>
          </div>
        )}

        {status.nonGitRoots.length > 0 && (
          <div className="px-1 text-[10.5px] leading-snug text-ink-faint">
            {t('gitBranchNonGitExcluded', {
              names: status.nonGitRoots.map((r) => baseName(r)).join(', '),
            })}
          </div>
        )}
      </div>
    </PopoverSurface>
  );
}
