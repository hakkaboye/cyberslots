/**
 * useDeferredToolBlobs — 桌面工具卡（EditCard / ShellCard / ToolLine）外置 `diffRef` / `textRef`
 * 按需懒加载 Hook（数据层零截断，仅在展开态首次触发 IPC 回取完整正文）。
 */

import { useEffect, useRef, useState } from 'react';

import { isSidecarBlobRef, type UnifiedMessage } from '@shared/types';
import { useStreamSessionId } from '../StreamFoldContext';

type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type DeferredDiff = { path: string; oldText?: string; newText?: string };

export interface DeferredToolBlobsResult {
  readonly hasDeferredDiff: boolean;
  readonly hasDeferredText: boolean;
  readonly diff: DeferredDiff | undefined;
  readonly text: string | undefined;
  readonly loading: boolean;
  readonly error: boolean;
}

export function useDeferredToolBlobs(
  sessionId: string | undefined,
  msg: ToolCallMsg,
  open: boolean,
): DeferredToolBlobsResult {
  const ctxSessionId = useStreamSessionId();
  const resolvedSessionId = sessionId || ctxSessionId || undefined;
  const c = msg.content;
  const diffRef = isSidecarBlobRef(c?.diffRef) ? c.diffRef.ref : undefined;
  const textRef = isSidecarBlobRef(c?.textRef) ? c.textRef.ref : undefined;

  const hasDeferredDiff = Boolean(
    diffRef && c?.diff?.oldText === undefined && c?.diff?.newText === undefined,
  );
  const hasDeferredText = Boolean(textRef && c?.text === undefined);
  const needsFetch = Boolean(resolvedSessionId && (hasDeferredDiff || hasDeferredText));
  const identity = `${resolvedSessionId ?? ''}\0${msg.id}\0${diffRef ?? ''}\0${textRef ?? ''}`;

  const [state, setState] = useState<{
    identity: string;
    status: 'idle' | 'loading' | 'loaded' | 'error';
    diff?: DeferredDiff;
    text?: string;
  }>({ identity: '', status: 'idle' });
  const loadedIdentityRef = useRef('');

  useEffect(() => {
    if (!open || !needsFetch || !resolvedSessionId) return;
    if (loadedIdentityRef.current === identity) return;
    const fetchFn = window.cyberslots?.sessionMessageToolBlobs;
    if (typeof fetchFn !== 'function') {
      setState({ identity, status: 'error' });
      return;
    }
    let alive = true;
    setState({ identity, status: 'loading' });
    void fetchFn(resolvedSessionId, msg.id)
      .then((res) => {
        if (!alive) return;
        loadedIdentityRef.current = identity;
        if (!res) {
          setState({ identity, status: 'error' });
          return;
        }
        setState({ identity, status: 'loaded', diff: res.diff, text: res.text });
      })
      .catch(() => {
        if (!alive) return;
        setState({ identity, status: 'error' });
      });
    return () => {
      alive = false;
    };
  }, [open, needsFetch, resolvedSessionId, msg.id, identity]);

  const matched = state.identity === identity ? state : undefined;
  const resolvedDiff =
    c?.diff && (c.diff.oldText !== undefined || c.diff.newText !== undefined)
      ? c.diff
      : (matched?.diff ?? c?.diff);
  const resolvedText = c?.text !== undefined ? c.text : matched?.text;

  return {
    hasDeferredDiff,
    hasDeferredText,
    diff: resolvedDiff,
    text: resolvedText,
    loading: Boolean(open && needsFetch && matched?.status === 'loading'),
    error: Boolean(open && needsFetch && matched?.status === 'error'),
  };
}
