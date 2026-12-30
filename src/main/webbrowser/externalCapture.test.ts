/**
 * externalCapture 纯函数单测（来源 2 无 CDP 降级形态主进程半边）：
 * 窗口源过滤（排除自身 HWND/无标题）、原生句柄 → 源 id 换算、
 * 全分辨率缩略图请求尺寸（物理像素 = DIP × scaleFactor，多屏取最大边）。
 * electron / fsService / logger 全部 mock，不触发真实枚举与落盘。
 */

import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const extMocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (e: { sender?: unknown }, arg?: unknown) => Promise<unknown>>(),
  getSources: vi.fn(async () => [] as Array<{ id: string; name: string; thumbnail: unknown }>),
  saveTempAttachment: vi.fn((_bytes: Uint8Array, _ext: string): string => '/tmp/unused.png'),
}));
const ipcHandlers = extMocks.ipcHandlers;
const getSourcesMock = extMocks.getSources;
const saveTempAttachmentMock = extMocks.saveTempAttachment;
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  desktopCapturer: { getSources: extMocks.getSources },
  ipcMain: { handle: vi.fn((ch: string, fn: (e: { sender?: unknown }, arg?: unknown) => Promise<unknown>) => extMocks.ipcHandlers.set(ch, fn)) },
  nativeImage: { createFromBuffer: vi.fn() },
  screen: { getAllDisplays: () => [] },
}));

vi.mock('../fs/fsService', () => ({ saveTempAttachment: extMocks.saveTempAttachment }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';
import { SecretContextRegistry } from '../infra/secretContextRegistry';
import {
  captureExternalWindow,
  fullResThumbSize,
  handleToId,
  isAnnotatableWindow,
  listExternalWindows,
  mergeWindowLists,
  registerExternalCaptureIpc,
  setExternalCaptureMainGuard,
  setExternalCaptureSecretRegistry,
} from './externalCapture';

describe('isAnnotatableWindow', () => {
  it('排除自身窗口（源 id 命中 HWND 集合）', () => {
    const own = new Set(['101', '202']);
    expect(isAnnotatableWindow({ id: '101', name: 'CyberSlots' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '303', name: 'Chrome' }, own)).toBe(true);
  });

  it('排除无标题/纯空白标题窗口', () => {
    const own = new Set<string>();
    expect(isAnnotatableWindow({ id: '1', name: '' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '2', name: '   ' }, own)).toBe(false);
    expect(isAnnotatableWindow({ id: '3', name: ' Chrome ' }, own)).toBe(true);
  });
});

describe('handleToId', () => {
  it('8 字节句柄按 64 位无符号读取', () => {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(0x1A0B3Cn);
    expect(handleToId(buf)).toBe(String(0x1A0B3C));
  });

  it('4 字节句柄按 32 位无符号读取（32 位兜底）', () => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(0xFEED, 0);
    expect(handleToId(buf)).toBe(String(0xFEED));
  });
});

describe('fullResThumbSize', () => {
  it('物理像素 = DIP × scaleFactor，多显示器取最大边', () => {
    const size = fullResThumbSize([
      { width: 1920, height: 1080, scaleFactor: 1 },
      { width: 2560, height: 1440, scaleFactor: 1.5 },
    ]);
    expect(size).toEqual({ width: 3840, height: 2160 });
  });

  it('无显示器信息时给 1080p 兜底', () => {
    expect(fullResThumbSize([])).toEqual({ width: 1920, height: 1080 });
  });
});

describe('mergeWindowLists', () => {
  const dcSrc = (id: string, empty = false) => ({
    id,
    thumbnail: {
      isEmpty: () => empty,
      toDataURL: () => `data:image/png;base64,${id}`,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
  });

  it('PS 枚举为权威（含 desktopCapturer 漏掉的窗口），缩略图按 HWND 对齐贴上', () => {
    const rows = mergeWindowLists(
      [
        { hwnd: '1001', title: '赛博老虎机外部页 - Google Chrome', proc: 'chrome', minimized: false },
        { hwnd: '2002', title: 'TODO.txt - 记事本', proc: 'notepad', minimized: true },
      ],
      [dcSrc('2002')], // chrome 故意不在 dc 源里（P14 实测场景）
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: '1001', name: '赛博老虎机外部页 - Google Chrome', app: 'chrome' });
    expect(rows[1]).toMatchObject({ id: '2002', name: 'TODO.txt - 记事本', app: 'notepad', minimized: true, thumbDataUrl: 'data:image/png;base64,2002' });
  });

  it('空缩略图源不贴 thumbDataUrl；proc 空时 app 缺省', () => {
    const rows = mergeWindowLists([{ hwnd: '3', title: 'X', proc: '', minimized: false }], [dcSrc('3', true)]);
    expect(rows[0]).toEqual({ id: '3', name: 'X' });
  });

  it('desktopCapturer 独有源不进列表（PS 枚举是超集；防自身窗口经 dc 漏回）', () => {
    const rows = mergeWindowLists([], [dcSrc('999')]);
    expect(rows).toEqual([]);
  });
});

describe('registerExternalCaptureIpc 主窗发送方守卫', () => {
  it('注入 setExternalCaptureMainGuard 后仅主窗可调用 webExternalList / webExternalCapture', async () => {
    ipcHandlers.clear();
    setExternalCaptureMainGuard((sender) => sender.id === 1);
    registerExternalCaptureIpc();
    const listHandler = ipcHandlers.get(IPC.webExternalList)!;
    const capHandler = ipcHandlers.get(IPC.webExternalCapture)!;

    expect(await listHandler({ sender: { id: 10 } })).toEqual([]);
    expect(await capHandler({ sender: { id: 10 } }, { id: '99' })).toBeNull();

    // guard 未注入或清空时必须 fail-closed（即使 sender id=1 亦拒绝）
    setExternalCaptureMainGuard(null);
    expect(await listHandler({ sender: { id: 1 } })).toEqual([]);
    expect(await capHandler({ sender: { id: 1 } }, { id: '99' })).toBeNull();

    // 注入有效 guard 时空/坏入参安全返回 null，不因 catch 读 a.id 抛 TypeError
    setExternalCaptureMainGuard((sender) => sender.id === 1);
    expect(await capHandler({ sender: { id: 1 } }, undefined)).toBeNull();
    expect(await capHandler({ sender: { id: 1 } }, null)).toBeNull();
    setExternalCaptureMainGuard(null);
  });

  it('通道 E 污点守卫：入口 tainted 直接短路，抓取/枚举挂起期间发生 taint -> releaseContext 丢弃旧结果并删除已落盘临时附件', async () => {
    const registry = new SecretContextRegistry();
    const ctxId = 'builtin:iso-agent-n:s1:secret';
    setExternalCaptureSecretRegistry(registry);
    try {
      // 1. 入口已 tainted 直接返回 [] / null，不调 desktopCapturer
      registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
      getSourcesMock.mockClear();
      expect(await listExternalWindows()).toEqual([]);
      expect(await captureExternalWindow('100')).toBeNull();
      expect(getSourcesMock).not.toHaveBeenCalled();

      // 2. 释放后发起枚举，挂起期间 taint -> releaseContext -> 丢弃旧窗口列表
      registry.releaseContext(ctxId);
      let resolveList!: (v: Array<{ id: string; name: string; thumbnail: unknown }>) => void;
      getSourcesMock.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveList = r;
          }),
      );
      const listPromise = listExternalWindows();
      registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
      registry.releaseContext(ctxId);
      resolveList([
        {
          id: '555',
          name: 'Secret Window',
          thumbnail: { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AAA' },
        },
      ]);
      expect(await listPromise).toEqual([]);

      // 3. 发起截图，挂起期间 taint -> releaseContext -> 删除已建临时附件并返回 null
      const tmpDir = mkdtempSync(join(tmpdir(), 'cyberslots-extcap-taint-'));
      const tempAttachment = join(tmpDir, 'leaked.png');
      saveTempAttachmentMock.mockImplementationOnce(() => {
        writeFileSync(tempAttachment, Buffer.from('FAKE_PNG'));
        return tempAttachment;
      });
      let resolveCap!: (v: Array<{ id: string; name: string; thumbnail: unknown }>) => void;
      getSourcesMock.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveCap = r;
          }),
      );
      saveTempAttachmentMock.mockClear();
      const capPromise = captureExternalWindow('555');
      registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
      registry.releaseContext(ctxId);
      resolveCap([
        {
          id: '555',
          name: 'Secret Window',
          thumbnail: {
            isEmpty: () => false,
            getSize: () => ({ width: 800, height: 600 }),
            toPNG: () => Buffer.from('FAKE_PNG'),
            toDataURL: () => 'data:image/png;base64,AAA',
          },
        },
      ]);
      expect(await capPromise).toBeNull();
      expect(saveTempAttachmentMock).not.toHaveBeenCalled();
      expect(existsSync(tempAttachment)).toBe(false);
    } finally {
      setExternalCaptureSecretRegistry(null);
    }
  });
});
