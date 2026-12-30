/**
 * screencastTaintGuard & ScreencastHub Channel E 对抗单测（Wave 4 Step 4.1e）：
 * 覆盖：
 * 1. taint 后新订阅 startScreencast 被拒、且 onBrowserFrame 命中主动 stop；
 * 2. 无活跃订阅调用 snapshot(sessionId) 在 captureNow 挂起期间触发 taint → 返回 { frame: null }（绝不回退 computer）；
 * 3. startScreencast 进行中触发 taint → browserStartSeq 失效立即 stop 新流且不发帧；
 * 4. taint 后客户端发 ACK 不释放旧 sub.deferred；
 * 5. taint 后新订阅与 setConnHidden(false) 绝不回放旧 lastFrame / lastJpeg；
 * 6. 外发帧强制剥离主进程内部 secretContextId；
 * 7. 全局 computer 黑屏：onTainted 停 computerHandle、清 computerLastRaw、推 locked，且 desired='auto' 绝不回退 computer；
 * 8. releaseContext 后全局无存活 tainted 上下文时恢复可用。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cs-test' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../computer/platform', () => ({
  computerUseSessionSupported: () => true,
}));

import type { SettingsStore } from '../config/settings';
import type { BrowserService } from '../browser/BrowserService';
import type { ComputerService, ComputerStreamFrame, ComputerStreamState } from '../computer/ComputerService';
import type { ScreencastFrameOut, ScreencastProfile, ScreencastStateOut } from '../browser/browserScreencast';
import { SecretContextRegistry } from '../infra/secretContextRegistry';
import { InputUnlockManager } from './inputUnlock';
import { ScreencastHub } from './screencastHub';

class BrowserStub {
  activeCtxBySession = new Map<string, string>();
  cbsBySession = new Map<string, { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void }>();
  handlesBySession = new Map<string, { stop: ReturnType<typeof vi.fn<() => Promise<void>>> }>();
  pendingStart?: {
    resolve: (h: { stop: () => Promise<void> }) => void;
    reject: (err: unknown) => void;
  };
  deferStart = false;
  startScreencast = vi.fn(
    (
      sid: string,
      _profile: ScreencastProfile,
      cbs: { onFrame: (f: ScreencastFrameOut) => void; onState: (s: ScreencastStateOut) => void },
    ) => {
      this.cbsBySession.set(sid, cbs);
      if (this.deferStart) {
        return new Promise<{ stop: () => Promise<void> }>((resolve, reject) => {
          this.pendingStart = { resolve, reject };
        });
      }
      const handle = { stop: vi.fn(async () => undefined) };
      this.handlesBySession.set(sid, handle);
      return Promise.resolve(handle);
    },
  );
  captureNow = vi.fn(async (_sid: string): Promise<{ data: string; width: number; height: number } | undefined> => ({
    data: 'SNAP_DATA',
    width: 800,
    height: 600,
  }));
  remoteInput = vi.fn(async () => undefined);
  setRemoteObservers = vi.fn();
  activeSecretContextId(sid: string): string | undefined {
    return this.activeCtxBySession.get(sid);
  }
  isTargetTainted(sid: string): boolean {
    const ctx = this.activeCtxBySession.get(sid);
    return Boolean(ctx && this.registry?.isContextTainted(ctx));
  }
  onStateChange(_cb: unknown): () => void {
    return () => undefined;
  }
  constructor(private readonly registry?: SecretContextRegistry) {}
}

class ComputerStub {
  stopSpy = vi.fn();
  lastCbs?: { onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void };
  startScreenStream = vi.fn(
    (_profile: unknown, cbs: { onFrame: (f: ComputerStreamFrame) => void; onState: (s: ComputerStreamState) => void }) => {
      this.lastCbs = cbs;
      return { stop: this.stopSpy };
    },
  );
  captureNow = vi.fn(async (): Promise<{ data: string; width: number; height: number } | undefined> => ({
    data: 'COMP_SNAP',
    width: 1920,
    height: 1080,
  }));
  remoteInput = vi.fn(async () => undefined);
  setRemoteObservers = vi.fn();
  onStateChange(_cb: unknown): () => void {
    return () => undefined;
  }
}

function makeHarness(registry = new SecretContextRegistry()) {
  const settings = {
    get: () => ({
      browserUse: { enabled: true, mode: 'builtin' },
      computerUse: true,
      remote: { enabled: true, screencastInput: { enabled: true } },
    }),
  } as unknown as SettingsStore;
  const unlock = new InputUnlockManager(settings);
  const browser = new BrowserStub(registry);
  const computer = new ComputerStub();
  const pushed: Array<{ connId: string; method: string; params: unknown }> = [];
  const pushedBin: Array<{ connId: string; frame: Record<string, unknown>; jpeg: Buffer }> = [];
  const hub = new ScreencastHub({
    settings,
    unlock,
    browser: browser as unknown as BrowserService,
    computer: computer as unknown as ComputerService,
    secretRegistry: registry,
    pushTo: (connId, method, params) => pushed.push({ connId, method, params }),
    pushAll: () => undefined,
    pushBinaryTo: (connId, frame, jpeg) => {
      pushedBin.push({ connId, frame: frame as unknown as Record<string, unknown>, jpeg });
      return true;
    },
    isSessionVisible: () => true,
  });
  return { hub, browser, computer, registry, pushed, pushedBin };
}

describe('ScreencastHub Channel E secret taint guard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 2_000_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('strips internal secretContextId from outbound frames and blocks taint + replay + ACK deferred flush', async () => {
    const h = makeHarness();
    const ctxId = 'builtin:iso-agent-n:s1:auth';
    h.browser.activeCtxBySession.set('s1', ctxId);

    h.hub.subscribe('c1', 'dev1', 's1', 'browser', false, true);
    await vi.advanceTimersByTimeAsync(0);
    const cbs = h.browser.cbsBySession.get('s1')!;
    const handle = h.browser.handlesBySession.get('s1')!;

    // Emit 3 frames so the 3rd lands in sub.deferred (MAX_IN_FLIGHT_FRAMES = 2)
    for (let i = 0; i < 3; i++) {
      cbs.onFrame({
        data: `FRAME_${i}`,
        width: 800,
        height: 600,
        secretContextId: ctxId,
      });
    }
    const sentFrames = h.pushed.filter((p) => p.method === 'screencast.frame');
    expect(sentFrames).toHaveLength(2);
    // secretContextId MUST NOT leak onto outbound wire frame
    expect('secretContextId' in (sentFrames[0]!.params as Record<string, unknown>)).toBe(false);

    // Mark tainted -> stops cast, clears lastFrame/sub.deferred, pushes locked
    h.pushed.length = 0;
    h.registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    expect(handle.stop).toHaveBeenCalledTimes(1);
    expect(
      h.pushed.some(
        (p) =>
          p.method === 'screencast.state' &&
          (p.params as { paused?: boolean; reason?: string }).paused === true &&
          (p.params as { reason?: string }).reason === 'locked',
      ),
    ).toBe(true);

    // Client ACK after taint MUST NOT release deferred 3rd frame
    h.pushed.length = 0;
    h.hub.stat('s1', 50, { connId: 'c1', ackFrameId: 2 });
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(0);

    // New subscriber MUST NOT receive stale lastFrame replay nor restart cast while tainted
    h.pushed.length = 0;
    h.browser.startScreencast.mockClear();
    h.hub.subscribe('c2', 'dev2', 's1', 'browser', false, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(0);
    expect(h.browser.startScreencast).not.toHaveBeenCalled();

    // Unhiding c1 MUST NOT replay stale frame
    h.hub.setConnHidden('c1', true);
    h.hub.setConnHidden('c1', false);
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(0);

    h.hub.dispose();
  });

  it('invalidates in-flight startScreencast when taint occurs before promise resolves', async () => {
    const h = makeHarness();
    const ctxId = 'builtin:iso-agent-n:s1:auth';
    h.browser.activeCtxBySession.set('s1', ctxId);
    h.browser.deferStart = true;

    h.hub.subscribe('c1', 'dev1', 's1', 'browser', false, false);
    expect(h.browser.startScreencast).toHaveBeenCalledTimes(1);

    // Taint while startScreencast promise is pending
    h.registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });

    // Resolve old startScreencast -> must immediately stop handle and drop late frames
    const lateStop = vi.fn(async () => undefined);
    h.browser.pendingStart!.resolve({ stop: lateStop });
    await vi.advanceTimersByTimeAsync(0);
    expect(lateStop).toHaveBeenCalledTimes(1);

    h.pushed.length = 0;
    h.browser.cbsBySession.get('s1')!.onFrame({
      data: 'LATE_SECRET_FRAME',
      width: 800,
      height: 600,
      secretContextId: ctxId,
    });
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(0);

    h.hub.dispose();
  });

  it('snapshot(sessionId) with ZERO subscribers returns null on late taint and across taint->release, never falling back to computer', async () => {
    const h = makeHarness();
    const ctxId = 'builtin:iso-agent-n:s1:vault';
    h.browser.activeCtxBySession.set('s1', ctxId);

    // Case 1: already tainted -> returns { frame: null } immediately and does NOT call computer.captureNow
    h.registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    const res1 = await h.hub.snapshot('s1');
    expect(res1).toEqual({ frame: null });
    expect(h.computer.captureNow).not.toHaveBeenCalled();

    // Release context -> start snapshot while clean, then taint + release mid-flight!
    h.registry.releaseContext(ctxId);
    let resolveCap!: (v: { data: string; width: number; height: number }) => void;
    h.browser.captureNow.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveCap = r;
        }),
    );
    const snapPromise = h.hub.snapshot('s1');
    h.registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    h.registry.releaseContext(ctxId); // released before capture resolves!
    resolveCap({ data: 'SECRET_DURING_WINDOW', width: 800, height: 600 });
    expect(await snapPromise).toEqual({ frame: null });
    expect(h.computer.captureNow).not.toHaveBeenCalled();

    h.hub.dispose();
  });

  it('global computer blackout stops computerHandle, blocks auto fallback, and recovers on releaseContext', async () => {
    const h = makeHarness();
    const ctxId = 'builtin:iso-agent-n:s2:login';

    // Start computer stream on session s1
    h.hub.subscribe('c1', 'dev1', 's1', 'computer', false, false);
    expect(h.computer.startScreenStream).toHaveBeenCalledTimes(1);
    h.computer.lastCbs!.onFrame({
      data: 'DESKTOP_1',
      width: 1280,
      height: 720,
      screenWidth: 1920,
      screenHeight: 1080,
    });
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(1);

    // Another session s2 taints -> global computer blackout kills s1 computer stream & blocks new computer/auto
    h.pushed.length = 0;
    h.registry.markTainted(ctxId, { sessionId: 's2', reason: 'secret-fill' });
    expect(h.computer.stopSpy).toHaveBeenCalledTimes(1);
    expect(
      h.pushed.some(
        (p) =>
          p.method === 'screencast.state' &&
          (p.params as { paused?: boolean; reason?: string }).paused === true &&
          (p.params as { reason?: string }).reason === 'locked',
      ),
    ).toBe(true);

    // Snapshot on computer stream (s1) while tainted -> null
    expect(await h.hub.snapshot('s1')).toEqual({ frame: null });
    expect(h.computer.captureNow).not.toHaveBeenCalled();

    // Even when browser is unavailable so snapshot would normally choose computer, tainted blocks it
    const compOnly = makeHarness(h.registry);
    (compOnly.hub as unknown as { deps: { browser?: unknown } }).deps.browser = undefined;
    expect(await compOnly.hub.snapshot('s3')).toEqual({ frame: null });
    expect(compOnly.computer.captureNow).not.toHaveBeenCalled();
    compOnly.hub.dispose();

    // Auto subscription on s3 MUST NOT fall back to computer while tainted
    h.computer.startScreenStream.mockClear();
    const autoRes = h.hub.subscribe('c3', 'dev3', 's3', 'auto', false, false);
    expect(autoRes.activeKind).not.toBe('computer');
    expect(h.computer.startScreenStream).not.toHaveBeenCalled();

    // New computer subscriber on s1 MUST NOT replay stale desktop frame
    h.pushed.length = 0;
    h.hub.subscribe('c4', 'dev4', 's1', 'computer', false, false);
    expect(h.pushed.filter((p) => p.method === 'screencast.frame')).toHaveLength(0);

    // Releasing last tainted context restores computer availability
    h.registry.releaseContext(ctxId);
    expect(h.computer.startScreenStream).toHaveBeenCalled();

    h.hub.dispose();
  });
});
