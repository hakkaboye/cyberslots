/**
 * useDeferredToolBlobs — 桌面工具卡（EditCard / ShellCard / ToolLine / TaskCard）外置
 * `diffRef` / `textRef` / `patchRef` / `inputRef` / `taskPromptRef` 按需懒加载 Hook
 * （数据层零截断，仅在展开态首次触发 IPC 回取完整正文）。
 */

import { useEffect, useRef, useState } from 'react';

import { isSidecarBlobRef, type UnifiedMessage } from '@shared/types';
import { useStreamSessionId } from '../StreamFoldContext';

type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type DeferredDiff = { path: string; oldText?: string; newText?: string };

export interface DeferredToolBlobsResult {
  readonly hasDeferredDiff: boolean;
  readonly hasDeferredText: boolean;
  readonly hasDeferredCommand: boolean;
  readonly hasDeferredPatch: boolean;
  readonly hasDeferredInput: boolean;
  readonly hasDeferredTaskPrompt: boolean;
  readonly diff: DeferredDiff | undefined;
  readonly text: string | undefined;
  readonly command: string | undefined;
  readonly patch: string | undefined;
  readonly input: string | undefined;
  readonly taskPrompt: string | undefined;
  readonly loading: boolean;
  readonly error: boolean;
}

interface HydratedBlobState {
  identity: string;
  status: 'idle' | 'loading' | 'loaded' | 'error';
  diff?: DeferredDiff;
  text?: string;
  command?: string;
  patch?: string;
  input?: string;
  taskPrompt?: string;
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
  const commandRef = isSidecarBlobRef(c?.commandRef) ? c.commandRef.ref : undefined;
  const patchRef = isSidecarBlobRef(c?.patchRef) ? c.patchRef.ref : undefined;
  const inputRef = isSidecarBlobRef(c?.inputRef) ? c.inputRef.ref : undefined;
  const taskPromptRef = isSidecarBlobRef(c?.taskPromptRef) ? c.taskPromptRef.ref : undefined;

  const hasDeferredDiff = Boolean(
    diffRef && c?.diff?.oldText === undefined && c?.diff?.newText === undefined,
  );
  const hasDeferredText = Boolean(textRef && c?.text === undefined);
  const hasDeferredCommand = Boolean(commandRef);
  const hasDeferredPatch = Boolean(patchRef && c?.patch === undefined);
  const hasDeferredInput = Boolean(inputRef && c?.input === undefined);
  const hasDeferredTaskPrompt = Boolean(taskPromptRef && c?.taskPrompt === undefined);
  const needsFetch = Boolean(
    resolvedSessionId &&
      (hasDeferredDiff || hasDeferredText || hasDeferredCommand || hasDeferredPatch || hasDeferredInput || hasDeferredTaskPrompt),
  );
  const identity = `${resolvedSessionId ?? ''}\0${msg.id}\0${diffRef ?? ''}\0${textRef ?? ''}\0${commandRef ?? ''}\0${patchRef ?? ''}\0${inputRef ?? ''}\0${taskPromptRef ?? ''}`;

  const [state, setState] = useState<HydratedBlobState>({ identity: '', status: 'idle' });
  const loadedIdentityRef = useRef('');

  useEffect(() => {
    if (!open || !needsFetch || !resolvedSessionId) return;
    if (loadedIdentityRef.current === identity) return;
    const bodyGetFn = window.cyberslots?.sessionMessageBodyGet;
    const toolBlobsFn = window.cyberslots?.sessionMessageToolBlobs;
    if (typeof bodyGetFn !== 'function' && typeof toolBlobsFn !== 'function') {
      setState({ identity, status: 'error' });
      return;
    }
    let alive = true;
    setState({ identity, status: 'loading' });
    const req =
      typeof bodyGetFn === 'function'
        ? bodyGetFn(resolvedSessionId, msg.id).then((res) =>
            res
              ? {
                  diff: res.body.diff,
                  text: res.body.text,
                  command: res.body.command,
                  patch: res.body.patch,
                  input: res.body.input,
                  taskPrompt: res.body.taskPrompt,
                }
              : null,
          )
        : toolBlobsFn!(resolvedSessionId, msg.id).then((res) => (res ? { ...res, command: undefined } : null));
    void req
      .then((res) => {
        if (!alive) return;
        if (!res) {
          setState({ identity, status: 'error' });
          return;
        }
        loadedIdentityRef.current = identity;
        setState({
          identity,
          status: 'loaded',
          diff: res.diff,
          text: res.text,
          command: res.command,
          patch: res.patch,
          input: res.input,
          taskPrompt: res.taskPrompt,
        });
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
  const resolvedCommand = matched?.command ?? c?.command;
  const resolvedPatch = c?.patch !== undefined ? c.patch : matched?.patch;
  const resolvedInput = c?.input !== undefined ? c.input : matched?.input;
  const resolvedTaskPrompt = c?.taskPrompt !== undefined ? c.taskPrompt : matched?.taskPrompt;

  return {
    hasDeferredDiff,
    hasDeferredText,
    hasDeferredCommand,
    hasDeferredPatch,
    hasDeferredInput,
    hasDeferredTaskPrompt,
    diff: resolvedDiff,
    text: resolvedText,
    command: resolvedCommand,
    patch: resolvedPatch,
    input: resolvedInput,
    taskPrompt: resolvedTaskPrompt,
    loading: Boolean(open && needsFetch && matched?.status === 'loading'),
    error: Boolean(open && needsFetch && matched?.status === 'error'),
  };
}
