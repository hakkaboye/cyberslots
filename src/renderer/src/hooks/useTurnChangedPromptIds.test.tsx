/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { useTurnChangedPromptIds } from './useTurnChangedPromptIds';

let host: HTMLDivElement;
let root: Root;
let latest: ReadonlySet<string> = new Set();

function Probe({ sessionId, enabled }: { sessionId: string; enabled: boolean }): null {
  latest = useTurnChangedPromptIds(sessionId, enabled);
  return null;
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  latest = new Set();
  useChatStore.setState({ changesRefreshTick: {} } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as { cyberslots?: unknown }).cyberslots;
});

describe('useTurnChangedPromptIds', () => {
  it('makes no IPC calls when disabled', async () => {
    const spy = vi.fn(async () => ({ messageIds: ['u1'] }));
    (window as unknown as { cyberslots: unknown }).cyberslots = { sessionTurnChangesSummary: spy };

    await act(async () => root.render(<Probe sessionId="s1" enabled={false} />));
    await flushPromises();
    expect(spy).not.toHaveBeenCalled();
    expect(latest.size).toBe(0);
  });

  it('loads summary, refreshes on changesRefreshTick, keeps ref on equal content, and resets on session switch', async () => {
    let callIdx = 0;
    let resolveS2!: (v: { messageIds: string[] }) => void;
    const s2Promise = new Promise<{ messageIds: string[] }>((res) => {
      resolveS2 = res;
    });
    const responses: Array<Promise<{ messageIds: string[] }> | { messageIds: string[] }> = [
      { messageIds: ['u1', '  '] },
      { messageIds: ['u1'] },
      { messageIds: ['u1', 'u2'] },
      s2Promise,
    ];
    const spy = vi.fn(() => Promise.resolve(responses[callIdx++] ?? { messageIds: [] }));
    (window as unknown as { cyberslots: unknown }).cyberslots = { sessionTurnChangesSummary: spy };

    await act(async () => root.render(<Probe sessionId="s1" enabled />));
    await flushPromises();
    expect(spy).toHaveBeenCalledWith('s1');
    expect([...latest]).toEqual(['u1']);
    const firstRef = latest;

    await act(async () => {
      useChatStore.setState({ changesRefreshTick: { s1: 1 } } as never);
    });
    await flushPromises();
    expect(latest).toBe(firstRef);

    await act(async () => {
      useChatStore.setState({ changesRefreshTick: { s1: 2 } } as never);
    });
    await flushPromises();
    expect([...latest]).toEqual(['u1', 'u2']);

    await act(async () => root.render(<Probe sessionId="s2" enabled />));
    // Immediately cleared before s2 resolves so s1 IDs never leak
    expect(latest.size).toBe(0);
    await act(async () => {
      resolveS2({ messageIds: ['u9'] });
    });
    await flushPromises();
    expect([...latest]).toEqual(['u9']);
  });

  it('preserves same-session ids on transient rejection and handles malformed payloads', async () => {
    let shouldFail = false;
    const spy = vi.fn(async () => {
      if (shouldFail) throw new Error('boom');
      return { messageIds: ['u1'] };
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = { sessionTurnChangesSummary: spy };

    await act(async () => root.render(<Probe sessionId="s1" enabled />));
    await flushPromises();
    expect([...latest]).toEqual(['u1']);

    shouldFail = true;
    await act(async () => {
      useChatStore.setState({ changesRefreshTick: { s1: 1 } } as never);
    });
    await flushPromises();
    expect([...latest]).toEqual(['u1']);

    await act(async () => root.render(<Probe sessionId="s2" enabled />));
    await flushPromises();
    expect(latest.size).toBe(0);
  });
});
