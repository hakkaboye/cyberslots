// @vitest-environment jsdom
/**
 * 契约 843 冻帧回归锚点：覆盖底层 `startWebFreezeCapture`（成功/null/reject/同步 throw）
 * 以及真实生产链路 `useDockedWebView` + `DockedWebViewController` + `WebFreezeOverlay`。
 */
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebViewState, WebViewStateNormal } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { dockedWebViewController } from './dockedWebViewController';
import { useDockedWebView } from './useDockedWebView';
import { startWebFreezeCapture } from './useWebFreezeFrame';
import { WebFreezeOverlay } from './WebFreezeOverlay';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function readyView(sessionId: string, overrides: Partial<WebViewStateNormal> = {}): WebViewState {
  return {
    sessionId,
    status: 'ready',
    url: 'http://127.0.0.1:5173/',
    title: 'dev',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: false,
    popped: false,
    ownership: 'local',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [{ id: 't1', title: 'dev', url: 'http://127.0.0.1:5173/', frozen: false, keepAlive: true, owner: 'user', sessionId }],
    activeTabId: 't1',
    tabLimit: 8,
    ...overrides,
  };
}

const roots: Root[] = [];
const rafMap = new Map<number, FrameRequestCallback>();
let nextRafId = 1;
let prevCyberslots: unknown;

function flushOneRaf(time = 0): void {
  const entries = [...rafMap.entries()];
  rafMap.clear();
  for (const [, cb] of entries) cb(time);
}

function Harness({
  sessionId,
  resetKey,
  enabled = true,
  blocking = false,
  showFallbackHint = true,
}: {
  sessionId: string;
  resetKey: string;
  enabled?: boolean;
  blocking?: boolean;
  showFallbackHint?: boolean;
}): JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null);
  const { freezeSrc, capturing } = useDockedWebView({
    sessionId,
    boxRef,
    resetKey,
    enabled,
    blocking,
  });
  return (
    <div
      ref={(el) => {
        (boxRef as { current: HTMLDivElement | null }).current = el;
        if (el) {
          el.getBoundingClientRect = () =>
            ({ left: 500, top: 60, right: 920, bottom: 760, x: 500, y: 60, width: 420, height: 700, toJSON: () => ({}) }) as DOMRect;
        }
      }}
      data-web-dock-placeholder
    >
      <WebFreezeOverlay freezeSrc={freezeSrc} capturing={capturing} showFallbackHint={showFallbackHint} />
    </div>
  );
}

async function mount(ui: React.ReactElement): Promise<Root> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return root;
}

beforeEach(() => {
  prevCyberslots = window.cyberslots;
  dockedWebViewController.resetForTest();
  rafMap.clear();
  nextRafId = 1;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafMap.delete(id);
  });
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useChatStore.setState({
    activeSessionId: 's1',
    homeView: 'dashboard',
    shellView: null,
    webViews: { s1: readyView('s1') },
    rightPanels: { s1: { open: true, activeTab: 'web' } },
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  dockedWebViewController.resetForTest();
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useChatStore.setState({ activeSessionId: null, homeView: 'dashboard', shellView: null, webViews: {}, rightPanels: {} });
  document.body.innerHTML = '';
  if (prevCyberslots === undefined) delete (window as { cyberslots?: unknown }).cyberslots;
  else window.cyberslots = prevCyberslots as typeof window.cyberslots;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('startWebFreezeCapture helper', () => {
  it('delivers resolved data URL, null, async reject, and synchronous throw safely to onSettled', async () => {
    const ok = vi.fn();
    startWebFreezeCapture('s1', async () => 'data:image/jpeg;base64,Zm9v', ok);
    const nil = vi.fn();
    startWebFreezeCapture('s1', async () => null, nil);
    const rej = vi.fn();
    startWebFreezeCapture('s1', async () => { throw new Error('boom'); }, rej);
    const syncThrow = vi.fn();
    startWebFreezeCapture('s1', () => { throw new Error('sync boom'); }, syncThrow);

    await Promise.resolve();
    await Promise.resolve();

    expect(ok).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledWith('data:image/jpeg;base64,Zm9v');
    expect(nil).toHaveBeenCalledTimes(1);
    expect(nil).toHaveBeenCalledWith(null);
    expect(rej).toHaveBeenCalledTimes(1);
    expect(rej).toHaveBeenCalledWith(null);
    expect(syncThrow).toHaveBeenCalledTimes(1);
    expect(syncThrow).toHaveBeenCalledWith(null);
  });

  it('calls onSettled at most once even if onSettled itself throws synchronously', async () => {
    const throwing = vi.fn(() => {
      throw new Error('subscriber throw');
    });
    const unhandled: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      startWebFreezeCapture('s1', async () => 'data:image/jpeg;base64,Zm9v', throwing);
      await new Promise((r) => setTimeout(r, 10));
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(throwing).toHaveBeenCalledWith('data:image/jpeg;base64,Zm9v');
      expect(unhandled).toHaveLength(1);
      expect(unhandled[0]).toBeInstanceOf(Error);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('useDockedWebView + DockedWebViewController + WebFreezeOverlay (契约 843 生产链路)', () => {
  it('renders dimmed freeze image on success, hides bounds after settle, and clears immediately when restored', async () => {
    let resolveFreeze!: (v: string | null) => void;
    const webFreezeFrame = vi.fn(() => new Promise<string | null>((r) => { resolveFreeze = r; }));
    const webSetBounds = vi.fn(async () => undefined);
    window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

    await mount(<Harness sessionId="s1" resetKey="s1|1|t1" />);
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenLastCalledWith('s1', { x: 504, y: 60, width: 416, height: 700 });

    let release!: () => void;
    await act(async () => {
      release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.a' });
    });
    // While capturing: no premature flash of hidden hint text
    expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();

    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,Zm9v');
      await Promise.resolve();
      await Promise.resolve();
    });
    const frame = document.querySelector<HTMLElement>('[data-web-freeze-frame]');
    expect(frame).not.toBeNull();
    expect(frame!.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,Zm9v');
    expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();
    expect(webSetBounds).toHaveBeenCalledWith('s1', null);

    // Restoring visibility drops the freeze frame from DOM/memory immediately
    await act(async () => {
      release();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
  });

  it('falls back to airspaceHiddenHint and still sends hide bounds on null, async reject, and sync throw', async () => {
    for (const impl of [
      async () => null,
      async () => { throw new Error('capture failed'); },
      () => { throw new Error('sync throw'); },
    ]) {
      const webFreezeFrame = vi.fn(impl);
      const webSetBounds = vi.fn(async () => undefined);
      window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

      const root = await mount(<Harness sessionId="s1" resetKey="s1|1|t1" />);
      flushOneRaf(10);
      webSetBounds.mockClear();

      let release!: () => void;
      await act(async () => {
        release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.err' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(webFreezeFrame).toHaveBeenCalledTimes(1);
      expect(webSetBounds).toHaveBeenCalledWith('s1', null);
      expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
      const hint = document.querySelector('[data-airspace-hidden-hint]');
      expect(hint).not.toBeNull();
      expect(hint!.textContent).toContain(translate('airspaceHiddenHint'));

      await act(async () => {
        release();
        root.unmount();
      });
      roots.pop();
      dockedWebViewController.resetForTest();
      document.body.innerHTML = '';
    }
  });

  it('drops stale screenshot and sends immediate hide bounds if resetKey changes mid-flight, or drops on restore', async () => {
    let resolveFreeze!: (v: string | null) => void;
    const webFreezeFrame = vi.fn(() => new Promise<string | null>((r) => { resolveFreeze = r; }));
    const webSetBounds = vi.fn(async () => undefined);
    window.cyberslots = { webFreezeFrame, webSetBounds } as unknown as typeof window.cyberslots;

    const root = await mount(<Harness sessionId="s1" resetKey="s1|1|t1" />);
    flushOneRaf(10);
    webSetBounds.mockClear();

    let release!: () => void;
    await act(async () => {
      release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.tab' });
    });
    expect(webSetBounds).not.toHaveBeenCalled();

    // Switch tab while freeze capture is still in-flight -> must immediately hide bounds & ignore late screenshot
    await act(async () => {
      root.render(<Harness sessionId="s1" resetKey="s1|1|t2" />);
    });
    expect(webSetBounds).toHaveBeenCalledWith('s1', null);

    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,c3RhbGU=');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
    expect(document.querySelector('[data-airspace-hidden-hint]')).not.toBeNull();

    // Restore visibility, wait rAF, then verify mid-flight restore cancels stale capture without hiding
    await act(async () => { release(); });
    flushOneRaf(30);
    let resolveFreeze2!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveFreeze2 = r; }));
    webSetBounds.mockClear();

    let release2!: () => void;
    await act(async () => {
      release2 = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.fast' });
    });
    await act(async () => { release2(); });
    await act(async () => {
      resolveFreeze2('data:image/jpeg;base64,bGF0ZQ==');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
    expect(webSetBounds).not.toHaveBeenCalledWith('s1', null);
  });
});
