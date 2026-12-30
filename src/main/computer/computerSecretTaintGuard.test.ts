/**
 * computerSecretTaintGuard & ComputerService 全局黑屏与跨 release 防重放对抗单测（Wave 4 Step 4.1e）：
 * 覆盖：
 * 1. onTainted 同步撤销全部 computer:* 挂起审批卡（broker.rejectAll + permission.resolved）、
 *    清全部内存缓存（screenshot/lastWinShot/lastTreeText/lastVerifySample/shotDedup/scale）、
 *    暂停推流并推送净化 state；
 * 2. getState() 在 tainted 态省略 screenshot；
 * 3. buildPreview 在 this.screenshot 缓存命中下绝不泄旧图且不触发 captureScreenJpeg；
 * 4. verifyScreenChange 在 tainted 态跳过像素对比且不写回校验缓存；
 * 5. 异步抓屏 / 抓窗 / get_tree / list_windows / captureNow / streamTick 挂起期间发生
 *    taint → releaseContext 时，必须丢弃旧结果且绝不回写任何缓存。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({
  getSources: vi.fn(async () => [] as Array<{
    display_id: string;
    thumbnail: {
      isEmpty: () => boolean;
      toJPEG: (q: number) => Buffer;
      toBitmap: () => Buffer;
      resize: (opts: unknown) => unknown;
      getSize: () => { width: number; height: number };
    };
  }>),
  hostCall: vi.fn(async (_method: string, _params?: unknown): Promise<unknown> => 'ok'),
}));

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-computer-taint-test-')) },
  desktopCapturer: { getSources: mockEnv.getSources },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => false,
      toBitmap: () => Buffer.alloc(4 * 4 * 4, 200),
      getSize: () => ({ width: 4, height: 4 }),
    })),
  },
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    }),
  },
  systemPreferences: {
    isTrustedAccessibilityClient: () => true,
    getMediaAccessStatus: () => 'granted',
  },
}));

vi.mock('./ComputerHost', () => ({
  ComputerHost: class {
    running = true;
    setExitHook(): void {}
    async ensure(): Promise<void> {}
    call(method: string, params?: unknown): Promise<unknown> {
      return mockEnv.hostCall(method, params);
    }
    stop(): void {}
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { SecretContextRegistry } from '../infra/secretContextRegistry';
import { ComputerService } from './ComputerService';

function makeThumb(jpegContent: string, w = 800, h = 600) {
  const thumb = {
    isEmpty: () => false,
    toJPEG: () => Buffer.from(jpegContent),
    toBitmap: () => Buffer.alloc(4 * 4 * 4, 128),
    resize: () => thumb,
    getSize: () => ({ width: w, height: h }),
  };
  return thumb;
}

function createHarness() {
  const registry = new SecretContextRegistry();
  const settings = { get: () => ({ computerUse: true, claudeMcpConfig: '' }) };
  const svc = new ComputerService(settings as never, registry);
  (svc as unknown as { status: string }).status = 'running';
  const send = vi.fn();
  const tap = vi.fn();
  svc.attach({ send, isDestroyed: () => false } as never);
  svc.setActionTap(tap);
  return { svc, registry, send, tap };
}

describe('ComputerService Channel E global blackout & cross-release guard', () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockEnv.getSources.mockReset();
    mockEnv.hostCall.mockReset();
  });

  it('onTainted revokes all pending computer:* approvals, clears all caches, and omits screenshot in getState()', async () => {
    const { svc, registry, send, tap } = createHarness();
    const ctxId = 'builtin:iso-agent-n:s1:secret';

    // Populate caches via real screenshot + tree calls
    mockEnv.getSources.mockResolvedValue([
      { display_id: '1', thumbnail: makeThumb('SECRET_PRE_TAINT_JPEG') },
    ]);
    mockEnv.hostCall.mockImplementation(async (method: string) => {
      if (method === 'get_tree') return 'Window: SecretApp';
      return 'ok';
    });

    const shotRes = await svc.execute('s1', 'screenshot', {});
    expect(shotRes.isError).toBeUndefined();
    expect(svc.getState().screenshot).toContain('data:image/jpeg;base64,');

    const treeRes = await svc.execute('s1', 'tree', {});
    expect(treeRes.isError).toBeUndefined();
    expect(treeRes.content[0]?.type === 'text' && treeRes.content[0].text).toContain('SecretApp');

    // Start a pending write approval so broker has an active computer:* request
    const pendingClick = svc.execute('s1', 'click', { x: 100, y: 100 });
    await vi.waitFor(() =>
      expect(
        send.mock.calls.some(
          (c) => (c[1] as { event?: { type?: string } })?.event?.type === 'permission.request',
        ),
      ).toBe(true),
    );

    // Mark tainted -> synchronously rejects approval, clears caches, emits permission.resolved, omits screenshot
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    const clickOutcome = await pendingClick;
    expect(clickOutcome.isError).toBe(true);
    expect(
      tap.mock.calls.some(
        (c) => (c[0] as { event?: { type?: string } })?.event?.type === 'permission.resolved',
      ),
    ).toBe(true);
    expect(svc.getState().screenshot).toBeUndefined();

    // Verify all internal caches are cleared
    const priv = svc as unknown as {
      screenshot?: string;
      lastWinShot?: unknown;
      lastTreeText?: string;
      lastVerifySample?: Uint8Array;
      shotDedup: Map<string, unknown>;
      lastShotScaleBySession: Map<string, unknown>;
      lastManualShotScale?: unknown;
    };
    expect(priv.screenshot).toBeUndefined();
    expect(priv.lastWinShot).toBeUndefined();
    expect(priv.lastTreeText).toBeUndefined();
    expect(priv.lastVerifySample).toBeUndefined();
    expect(priv.shotDedup.size).toBe(0);
    expect(priv.lastShotScaleBySession.size).toBe(0);
    expect(priv.lastManualShotScale).toBeUndefined();

    // While tainted, screenshot/tree/list_windows/captureNow are all fail-closed blocked
    mockEnv.getSources.mockClear();
    mockEnv.hostCall.mockClear();
    expect((await svc.execute('s1', 'screenshot', {})).isError).toBe(true);
    expect((await svc.execute('s1', 'tree', {})).isError).toBe(true);
    expect((await svc.execute('s1', 'list_windows', {})).isError).toBe(true);
    expect(await svc.captureNow()).toBeUndefined();
    expect(mockEnv.getSources).not.toHaveBeenCalled();
    expect(mockEnv.hostCall).not.toHaveBeenCalled();
  });

  it('buildPreview NEVER leaks cached this.screenshot or calls desktopCapturer while tainted', async () => {
    const { svc, registry } = createHarness();
    const ctxId = 'builtin:iso-agent-n:s1:secret';

    // Force-seed screenshot cache as if populated just before a race
    const priv = svc as unknown as {
      screenshot?: string;
      screenshotAt: number;
      screenshotSessionId?: string;
      buildPreview: (def: unknown, args: Record<string, unknown>, summary: string, sid: string) => Promise<{ previewImage?: string }>;
    };
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    priv.screenshot = 'data:image/jpeg;base64,LEAKED_CACHED_SHOT';
    priv.screenshotAt = Date.now();
    priv.screenshotSessionId = 's1';

    const preview = await priv.buildPreview({ name: 'click', tier: 'write' }, { x: 10, y: 20 }, 'click(10,20)', 's1');
    expect(preview.previewImage).toBeUndefined();
    expect(mockEnv.getSources).not.toHaveBeenCalled();
  });

  it('verifyScreenChange skips capture and returns empty string when tainted', async () => {
    const { svc, registry } = createHarness();
    const ctxId = 'builtin:iso-agent-n:s1:secret';
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });

    const priv = svc as unknown as {
      verifyScreenChange: () => Promise<string>;
      lastVerifySample?: Uint8Array;
    };
    const out = await priv.verifyScreenChange();
    expect(out).toBe('');
    expect(priv.lastVerifySample).toBeUndefined();
    expect(mockEnv.getSources).not.toHaveBeenCalled();
  });

  it('discards in-flight screenshot, window screenshot, tree, list_windows, and captureNow across taint->releaseContext without writing cache', async () => {
    const { svc, registry } = createHarness();
    const ctxId = 'builtin:iso-agent-n:s1:secret';

    // 1. Primary screenshot mid-flight taint -> releaseContext
    let resolveSources!: (v: Array<{ display_id: string; thumbnail: ReturnType<typeof makeThumb> }>) => void;
    mockEnv.getSources.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveSources = r;
        }),
    );
    const shotPromise = svc.execute('s1', 'screenshot', {});
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    registry.releaseContext(ctxId);
    resolveSources([{ display_id: '1', thumbnail: makeThumb('LEAKED_PRIMARY') }]);
    const shotRes = await shotPromise;
    expect(shotRes.isError).toBe(true);
    expect(svc.getState().screenshot).toBeUndefined();

    // 2. Window handle screenshot mid-flight taint -> releaseContext
    let resolveWin!: (v: unknown) => void;
    mockEnv.hostCall.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveWin = r;
        }),
    );
    const winPromise = svc.execute('s1', 'screenshot', { handle: 42 });
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    registry.releaseContext(ctxId);
    resolveWin({ image: 'LEAKED_WIN_B64', handle: 42, w: 800, h: 600, imgW: 800, imgH: 600 });
    const winRes = await winPromise;
    expect(winRes.isError).toBe(true);
    expect((svc as unknown as { lastWinShot?: unknown }).lastWinShot).toBeUndefined();
    expect(svc.getState().screenshot).toBeUndefined();

    // 3. tree mid-flight taint -> releaseContext (must NOT populate lastTreeText)
    let resolveTree!: (v: unknown) => void;
    mockEnv.hostCall.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveTree = r;
        }),
    );
    const treePromise = svc.execute('s1', 'tree', {});
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    registry.releaseContext(ctxId);
    resolveTree('SECRET_TREE_CONTENT');
    const treeRes = await treePromise;
    expect(treeRes.isError).toBe(true);
    expect((svc as unknown as { lastTreeText?: string }).lastTreeText).toBeUndefined();

    // 4. list_windows mid-flight taint -> releaseContext
    let resolveWins!: (v: unknown) => void;
    mockEnv.hostCall.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveWins = r;
        }),
    );
    const listPromise = svc.execute('s1', 'list_windows', {});
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    registry.releaseContext(ctxId);
    resolveWins({ windows: [{ handle: 1, pid: 1, title: 'Secret Bank Title', x: 0, y: 0, w: 800, h: 600 }] });
    const listRes = await listPromise;
    expect(listRes.isError).toBe(true);

    // 5. captureNow mid-flight taint -> releaseContext
    let resolveManual!: (v: Array<{ display_id: string; thumbnail: ReturnType<typeof makeThumb> }>) => void;
    mockEnv.getSources.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveManual = r;
        }),
    );
    const capNowPromise = svc.captureNow();
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    registry.releaseContext(ctxId);
    resolveManual([{ display_id: '1', thumbnail: makeThumb('LEAKED_MANUAL') }]);
    expect(await capNowPromise).toBeUndefined();
    expect((svc as unknown as { lastManualShotScale?: unknown }).lastManualShotScale).toBeUndefined();
  });

  it('screen stream pauses on taint and drops in-flight frame across taint->releaseContext', async () => {
    const { svc, registry } = createHarness();
    const ctxId = 'builtin:iso-agent-n:s1:secret';
    const frames: unknown[] = [];
    const states: Array<{ paused: boolean; reason?: string }> = [];

    let resolveThumb!: (v: Array<{ display_id: string; thumbnail: ReturnType<typeof makeThumb> }>) => void;
    mockEnv.getSources.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveThumb = r;
        }),
    );

    const sub = svc.startScreenStream(
      { intervalMs: 60_000, quality: 60, maxDim: 1280 },
      {
        onFrame: (f) => frames.push(f),
        onState: (s) => states.push(s),
      },
    );

    // Mid-flight taint + release before first desktopCapturer resolves
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    expect(states).toContainEqual({ paused: true, reason: 'locked' });
    registry.releaseContext(ctxId);
    resolveThumb([{ display_id: '1', thumbnail: makeThumb('LEAKED_STREAM_FRAME') }]);
    await Promise.resolve();
    await Promise.resolve();

    expect(frames).toHaveLength(0);
    sub.stop();
  });
});
