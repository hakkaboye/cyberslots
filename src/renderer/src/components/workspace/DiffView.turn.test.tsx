/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DiffView from './DiffView';
import { useChatStore } from '../../store/chatStore';
import {
  getCachedTurnDiffData,
  getOrCreateDiffViewMemory,
  getOrCreateTurnDiffViewMemory,
  peekTurnDiffViewMemory,
  resetAllRightPanelMemoryForTest,
  setCachedDiffData,
  setCachedTurnDiffData,
} from '../../store/rightPanelMemoryStore';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetAllRightPanelMemoryForTest();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({
    settings: { language: 'zh' },
    diffComments: {
      s1: [
        { id: 'c1', path: '/repo/a.ts', line: 1, text: 'cumulative comment', createdAt: 1000 },
      ],
    },
  } as never);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

describe('DiffView turn mode isolation', () => {
  it('isolates cache/memory from cumulative diff, hides comments/revert/full-file/gitState, and shows snapshot badge', async () => {
    const turnDiffSpy = vi.fn(async () => ({
      path: '/repo/a.ts',
      before: 'turn-old\n',
      after: 'turn-new\n',
      truncated: true,
    }));
    const changesDiffSpy = vi.fn(async () => ({
      path: '/repo/a.ts',
      before: 'cum-old\n',
      after: 'cum-new\n',
    }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionTurnFileDiff: turnDiffSpy,
      sessionChangesDiff: changesDiffSpy,
    };

    setCachedDiffData('s1', '/repo/a.ts', { path: '/repo/a.ts', before: 'cum-old\n', after: 'cum-new\n' }, { root: '/repo', sessionId: 's1' });
    const cumMem = getOrCreateDiffViewMemory('s1', '/repo/a.ts', { root: '/repo', sessionId: 's1' });
    if (cumMem) cumMem.commentDraft = { line: 1, draft: 'secret draft' };

    setCachedTurnDiffData('s1', 'm2', '/repo/a.ts', { path: '/repo/a.ts', before: 'other-old\n', after: 'other-new\n' }, { root: '/repo', sessionId: 's1' });
    const turnMem = getOrCreateTurnDiffViewMemory('s1', 'm1', '/repo/a.ts', { root: '/repo', sessionId: 's1' });
    if (turnMem) turnMem.expandedGaps = [0];

    await act(async () => {
      root.render(
        <DiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m1"
          nonce={1}
          canRevert
          gitState="committed"
          root="/repo"
          onClose={() => {}}
          onRevert={() => {}}
        />,
      );
    });
    await flush();

    expect(turnDiffSpy).toHaveBeenCalledWith('s1', 'm1', '/repo/a.ts');
    expect(changesDiffSpy).not.toHaveBeenCalled();
    const text = host.textContent ?? '';
    expect(text).toContain('本轮快照');
    expect(text).toContain('内容较长，已截断显示');
    expect(text).toContain('turn-new');
    expect(text).not.toContain('cum-new');
    expect(text).not.toContain('cumulative comment');
    expect(text).not.toContain('secret draft');
    expect(text).not.toContain('已提交');
  });

  it('renders honest missing message without diff stats and does not cache missing payloads', async () => {
    const turnDiffSpy = vi.fn(async () => ({
      path: '/repo/a.ts',
      before: null,
      after: null,
      missing: 'object-missing' as const,
    }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionTurnFileDiff: turnDiffSpy,
      sessionChangesDiff: vi.fn(),
    };

    await act(async () => {
      root.render(
        <DiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m-miss"
          nonce={1}
          root="/repo"
          onClose={() => {}}
          onRevert={() => {}}
        />,
      );
    });
    await flush();

    const text = host.textContent ?? '';
    expect(text).toContain('历史快照对象已不可用');
    expect(text).not.toContain('+0');
    expect(text).not.toContain('−0');
    expect(getCachedTurnDiffData('s1', 'm-miss', '/repo/a.ts', { root: '/repo', sessionId: 's1' })).toBeUndefined();
    expect(peekTurnDiffViewMemory('s1', 'm-miss', '/repo/a.ts', { root: '/repo', sessionId: 's1' })).toBeNull();
  });

  it('switches cleanly between turn A and turn B without leaking content and falls back on unknown missing values', async () => {
    const turnDiffSpy = vi
      .fn()
      .mockResolvedValueOnce({ path: '/repo/a.ts', before: null, after: null, netNoop: true })
      .mockResolvedValueOnce({ path: '/repo/a.ts', before: null, after: null, missing: 'future-unknown-code' });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionTurnFileDiff: turnDiffSpy,
      sessionChangesDiff: vi.fn(),
    };

    await act(async () => {
      root.render(
        <DiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m-a"
          nonce={1}
          root="/repo"
          onClose={() => {}}
          onRevert={() => {}}
        />,
      );
    });
    await flush();
    expect(host.textContent).toContain('净变更为空');

    await act(async () => {
      root.render(
        <DiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m-b"
          nonce={1}
          root="/repo"
          onClose={() => {}}
          onRevert={() => {}}
        />,
      );
    });
    await flush();
    expect(host.textContent).toContain('快照服务当前不可用');
    expect(host.textContent).not.toContain('净变更为空');
  });
});
