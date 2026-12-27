/**
 * ChangeDiffView  手机端只读变更 diff 视图（ChangeTracker before/after）。
 * 复用桌面 diffRows 的 LCS 与 hunk 折叠逻辑；只读，不提供接受/回退/批注。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { RemoteSessionChangeDiff, TurnFileDiffMissing, TurnFileDiffResult } from '../../rpc/protocol';
import type { ChangeGitState } from '@shared/changesVisibility';
import { client } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import { translate } from '../../i18n';
import { BrandSpinner } from '../BrandSpinner';
import { DiffStat } from '../changeStats';
import { buildRows, foldRows, type Row } from '@shared/diffRows';

type DiffViewPayload = RemoteSessionChangeDiff & {
  missing?: TurnFileDiffMissing;
  netNoop?: boolean;
};

function turnDiffMissingLabel(missing: TurnFileDiffMissing): string {
  switch (missing) {
    case 'no-snapshot':
      return translate('turnChangesMissingNoSnapshot');
    case 'file-not-in-turn':
      return translate('turnChangesMissingNotInTurn');
    case 'object-missing':
      return translate('turnChangesMissingObject');
    case 'binary-or-oversized':
      return translate('turnChangesMissingBinaryOrOversized');
    case 'outside-root':
      return translate('turnChangesMissingOutsideRoot');
    case 'shadow-unavailable':
      return translate('turnChangesMissingShadowUnavailable');
    default:
      return translate('turnChangesMissingShadowUnavailable');
  }
}

export function ChangeDiffView({
  sessionId,
  path,
  refreshKey,
  gitState,
  turnMessageId,
}: {
  sessionId: string;
  path: string;
  refreshKey: number | string;
  gitState?: ChangeGitState;
  /** 仅单轮快照 diff 传入：调 `session.turnFileDiff` 并屏蔽累计 gitState。 */
  turnMessageId?: string;
}): JSX.Element {
  const isTurnMode = Boolean(turnMessageId);
  const sourceKey = turnMessageId ? `turn:${turnMessageId}` : 'session';
  const effectiveGitState = isTurnMode ? undefined : gitState;
  const [data, setData] = useState<DiffViewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const lastLoadedKeyRef = useRef('');
  const scrolledKeyRef = useRef('');
  const scrollBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const loadKey = `${sessionId}\0${sourceKey}\0${path}`;
    const firstLoad = lastLoadedKeyRef.current !== loadKey;
    lastLoadedKeyRef.current = loadKey;
    if (firstLoad) {
      setLoading(true);
      setData(null);
      setExpanded(new Set());
    }
    setError('');
    const req = turnMessageId
      ? client
          .call<TurnFileDiffResult | null>(
            'session.turnFileDiff',
            { sessionId, messageId: turnMessageId, path },
            30_000,
          )
          .then((d): DiffViewPayload => {
            if (!d || typeof d !== 'object') {
              return { path, before: null, after: null, missing: 'shadow-unavailable' };
            }
            return {
              path: typeof d.path === 'string' ? d.path : path,
              before: typeof d.before === 'string' ? d.before : null,
              after: typeof d.after === 'string' ? d.after : null,
              ...(d.truncated ? { truncated: true } : {}),
              ...(typeof d.missing === 'string' && d.missing ? { missing: d.missing } : {}),
              ...(d.netNoop ? { netNoop: true } : {}),
            };
          })
      : client
          .call<RemoteSessionChangeDiff | null>('session.changesDiff', { sessionId, path }, 30_000)
          .then((d): DiffViewPayload => {
            if (!d || typeof d !== 'object') {
              return { path, before: null, after: null };
            }
            return {
              path: typeof d.path === 'string' ? d.path : path,
              before: typeof d.before === 'string' ? d.before : null,
              after: typeof d.after === 'string' ? d.after : null,
              ...(d.truncated ? { truncated: true } : {}),
            };
          });
    req
      .then((d) => {
        if (!alive) return;
        setData(d);
      })
      .catch((err) => {
        if (!alive) return;
        setError(rpcErrorMessage(err, translate('readDiffFailed')));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, path, refreshKey, sourceKey, turnMessageId]);

  const rows = useMemo(
    () => (data && !data.missing && !data.netNoop ? buildRows(data.before, data.after) : null),
    [data],
  );
  const segments = useMemo(() => (rows ? foldRows(rows) : null), [rows]);
  const adds = rows?.reduce((n, r) => n + (r.t === 'add' ? 1 : 0), 0) ?? 0;
  const dels = rows?.reduce((n, r) => n + (r.t === 'del' ? 1 : 0), 0) ?? 0;
  const firstHunk = segments?.findIndex((s) => s.t === 'hunk') ?? -1;

  // 仅在首次加载当前 (sessionId, sourceKey, path) 时定位首个改动块，避免在途刷新把用户展开状态或阅读滚动位置拉走。
  useEffect(() => {
    if (!data || data.missing || data.netNoop || loading) return;
    const loadKey = `${sessionId}\0${sourceKey}\0${path}`;
    if (scrolledKeyRef.current === loadKey) return;
    scrolledKeyRef.current = loadKey;
    const id = requestAnimationFrame(() => {
      scrollBoxRef.current?.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(id);
  }, [data, loading, sessionId, sourceKey, path]);

  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });

  const renderRows = (list: Row[]): JSX.Element[] =>
    list.map((r, i) => {
      const markFg = r.t === 'add' ? 'var(--code-diff-add-fg)' : r.t === 'del' ? 'var(--code-diff-del-fg)' : undefined;
      const rowBg = r.t === 'add' ? 'var(--code-diff-add-bg)' : r.t === 'del' ? 'var(--code-diff-del-bg)' : undefined;
      return (
        <div key={`${r.oldN ?? 'x'}-${r.newN ?? 'x'}-${i}`} className="pv-diff-row flex" style={rowBg ? { background: rowBg } : undefined}>
          <span className="pv-diff-old shrink-0 select-none pr-2 text-right font-mono text-[11px] leading-5" style={{ color: 'var(--code-gutter)' }}>
            {r.oldN ?? ''}
          </span>
          <span className="pv-diff-new shrink-0 select-none pr-2 text-right font-mono text-[11px] leading-5" style={{ color: 'var(--code-gutter)' }}>
            {r.newN ?? ''}
          </span>
          <span className="pv-diff-mark shrink-0 select-none pr-2 font-mono text-[11px] leading-5" style={{ color: markFg ?? 'transparent' }}>
            {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
          </span>
          <span className="whitespace-pre pr-3 font-mono text-[11.5px] leading-5" style={{ color: 'var(--ink)' }}>
            {r.text || ' '}
          </span>
        </div>
      );
    });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 头部信息（无生硬底线，纯净排版） */}
      <div className="flex shrink-0 items-center gap-2 px-4 py-2.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium text-ink">{path.split(/[\\/]/).pop() ?? path}</span>
        {isTurnMode && (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
          >
            {translate('turnChangesSnapshotBadge')}
          </span>
        )}
        {effectiveGitState === 'committed' && (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium"
            style={{ background: 'color-mix(in srgb, var(--ok) 12%, transparent)', color: 'var(--ok)' }}
          >
            {translate('wsCommittedFile')}
          </span>
        )}
        {effectiveGitState === 'partial' && (
          <span
            className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            {translate('changesPartialChip')}
          </span>
        )}
        {effectiveGitState === 'staged' && (
          <span
            className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            {translate('changesStagedChip')}
          </span>
        )}
        {effectiveGitState === 'ignored' && (
          <span
            className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            {translate('changesIgnoredChip')}
          </span>
        )}
        {!data?.missing && <DiffStat adds={adds} dels={dels} />}
      </div>
      {effectiveGitState === 'partial' && (
        <div className="shrink-0 bg-bg-panel/80 px-4 py-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
          {translate('changesPartialTip')}
        </div>
      )}
      {effectiveGitState === 'ignored' && (
        <div className="shrink-0 bg-bg-panel/80 px-4 py-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
          {translate('changesIgnoredTip')}
        </div>
      )}
      {data?.truncated && !data.missing && (
        <div className="shrink-0 bg-warn/10 px-4 py-1.5 text-[11px] text-warn">
          {isTurnMode ? translate('turnChangesTruncated') : translate('diffTooLarge')}
        </div>
      )}
      <div ref={scrollBoxRef} className="pv-diff-scroll min-h-0 flex-1 overflow-auto" style={{ background: 'var(--bg-panel)', overscrollBehavior: 'contain' }}>
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={14} color="var(--accent)" /> {translate('readingDiff')}
          </div>
        ) : error ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {error}
          </div>
        ) : data?.missing ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {turnDiffMissingLabel(data.missing)}
          </div>
        ) : data?.netNoop ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {translate('turnChangesNetNoop')}
          </div>
        ) : segments && segments.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {translate('noDiff')}
          </div>
        ) : (
          segments?.map((seg, si) =>
            seg.t === 'hunk' ? (
              <div key={si} {...(si === firstHunk ? { 'data-first-hunk': true } : {})}>
                {renderRows(seg.rows)}
              </div>
            ) : (
              <div key={si}>
                <button
                  onClick={() => toggleGap(si)}
                  className="flex w-full items-center gap-1 px-2 py-0.5 text-left text-[11px]"
                  style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
                >
                  <span className={`inline-block transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`}></span>
                  {translate('unchangedLines', { n: seg.rows.length })}
                </button>
                {expanded.has(si) && renderRows(seg.rows)}
              </div>
            ),
          )
        )}
      </div>
    </div>
  );
}
