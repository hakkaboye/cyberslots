/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ImageFileLightbox,
  resolveImageFileTargetPath,
  type ImageFileLightboxTarget,
} from './ImageFileLightbox';
import { resetBackInterceptForTest } from '../../hooks/useBackIntercept';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';

const DATA_IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const DATA_IMG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjDAGACDAEX/+tQAAAABJRU5ErkJggg==';

const roots: Array<{ root: Root; host: HTMLElement }> = [];

function fireTouch(
  el: HTMLElement,
  type: 'touchstart' | 'touchmove' | 'touchend',
  points: Array<[number, number]>,
): void {
  const ev = new Event(type, { bubbles: true });
  Object.assign(ev, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
  el.dispatchEvent(ev);
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function mountLightbox(props: {
  sessionId?: string;
  target: ImageFileLightboxTarget | null;
  onClose: () => void;
  onAddFileRef?: (ref: { name: string; path: string }) => void;
  onOpenInWorkspace?: (path: string) => void;
}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  const render = async (nextTarget: ImageFileLightboxTarget | null, nextSessionId = props.sessionId ?? 's-img') => {
    await act(async () => {
      root.render(
        <ImageFileLightbox
          sessionId={nextSessionId}
          target={nextTarget}
          onClose={props.onClose}
          onAddFileRef={props.onAddFileRef}
          onOpenInWorkspace={props.onOpenInWorkspace}
        />,
      );
    });
  };
  return { render };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetBackInterceptForTest();
  useI18nStore.getState().setLocale('zh');
  useRemoteStore.setState({ toast: null, draftFiles: {} });
  history.replaceState(null, '');
});

afterEach(async () => {
  await act(async () => {
    for (const item of roots.splice(0)) {
      item.root.unmount();
      item.host.remove();
    }
  });
  for (const el of Array.from(document.body.querySelectorAll('[role="dialog"]'))) el.remove();
  resetBackInterceptForTest();
  vi.restoreAllMocks();
});

describe('resolveImageFileTargetPath 图片链接路径识别口径', () => {
  it('正确放行白名单图片与含 # 合法文件名，拒绝 .md/.svg/.ts，并规范剥离 URL 后缀', () => {
    expect(resolveImageFileTargetPath('light-compare.png')).toBe('light-compare.png');
    expect(resolveImageFileTargetPath('C:\\repo\\Shot.PNG')).toBe('C:\\repo\\Shot.PNG');
    expect(resolveImageFileTargetPath('docs/shot#1.png')).toBe('docs/shot#1.png');
    expect(resolveImageFileTargetPath('docs/shot.png?v=2')).toBe('docs/shot.png');
    expect(resolveImageFileTargetPath('docs/shot.webp#top')).toBe('docs/shot.webp');
    // 真实含 .png# 的 Markdown 文档不得误判为图片
    expect(resolveImageFileTargetPath('docs/a.png#notes.md')).toBeNull();
    // 非白名单扩展名一律走工作区文件抽屉
    expect(resolveImageFileTargetPath('docs/icon.svg')).toBeNull();
    expect(resolveImageFileTargetPath('docs/raw.bmp')).toBeNull();
    expect(resolveImageFileTargetPath('src/index.ts')).toBeNull();
    // 尾斜杠目录与 query/fragment 末尾伪造 .png 后缀不得误判
    expect(resolveImageFileTargetPath('dir/shot.png/')).toBeNull();
    expect(resolveImageFileTargetPath('C:\\dir\\shot.png\\')).toBeNull();
    expect(resolveImageFileTargetPath('docs/notes.md?img=preview.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/notes.md#fig/shot.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/shot.png?download=1.png')).toBe('docs/shot.png');
    expect(resolveImageFileTargetPath('docs/shot.png#fig/1.png')).toBe('docs/shot.png');
    // 纯 query/fragment 与含 # 合法路径叠加 query / # 在 ? 之前的边界
    expect(resolveImageFileTargetPath('#fig.png')).toBeNull();
    expect(resolveImageFileTargetPath('?img=a.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/shot#1.png?v=2')).toBe('docs/shot#1.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png?v=2')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/a.png#notes.md?v=2')).toBeNull();
    expect(resolveImageFileTargetPath('docs/shot.png#anchor?x=1.md')).toBe('docs/shot.png');
    // 第4轮回归：目录/文件名含 # 且末尾同时带 #fragment（含多 # 与尾随 ?query）
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#top')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/shot#1.png#top')).toBe('docs/shot#1.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#frag?v=2')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#a#b')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/dir#1/notes.md#fig')).toBeNull();
    // 第5轮回归：含 # 目录/文件名叠加带扩展名或带路径分隔符的 #fragment
    expect(resolveImageFileTargetPath('docs/dir#1/notes.md#fig.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/a#b.md#fig.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/dir#1/notes.md#a/b.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/dir#1/notes.md#fig/shot.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/C#/notes.md#fig/shot.png')).toBeNull();
    expect(resolveImageFileTargetPath('docs/dir#1/shot.md#x.png#y')).toBeNull();
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#sub.md#top')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#fig.png')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#a/b.png')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/C#/shot.png#fig/1.png')).toBe('docs/C#/shot.png');
    expect(resolveImageFileTargetPath('docs/shot#1.png#fig/1.png')).toBe('docs/shot#1.png');
    expect(resolveImageFileTargetPath('docs/shot.png#a/b.md')).toBe('docs/shot.png');
    expect(resolveImageFileTargetPath('docs/dir#1/shot.png#a/b.md')).toBe('docs/dir#1/shot.png');
    expect(resolveImageFileTargetPath('docs/a.png#notes.md')).toBeNull();
    expect(resolveImageFileTargetPath('docs/a.png#notes.md?v=2')).toBeNull();
    expect(resolveImageFileTargetPath('docs/C#/shot.png?v=2')).toBe('docs/C#/shot.png');
  });
});

describe('ImageFileLightbox 聊天图片链接直达全屏缩放', () => {
  it('相对路径先走 fs.resolve 再走 fs.read，加载完成后展示图片/元信息并支持双指捏合缩放与灯箱内可见反馈', async () => {
    let resolveRead!: (v: unknown) => void;
    const callSpy = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'fs.resolve') {
        return Promise.resolve({ path: '/repo/docs/light-compare.png' });
      }
      if (method === 'fs.read') {
        return new Promise((r) => {
          resolveRead = r;
        });
      }
      return Promise.resolve({});
    });

    const onClose = vi.fn();
    const onAddFileRef = vi.fn();
    const onOpenInWorkspace = vi.fn();
    const { render } = mountLightbox({ target: null, onClose, onAddFileRef, onOpenInWorkspace });

    await render({ sessionId: 's-img', path: 'light-compare.png', nonce: 1 });
    // 首帧即展示全屏对话框、文件名与读取中提示（不闪空，加载中不暴露「添加到对话」）
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('light-compare.png');
    expect(dialog.textContent).toContain('正在读取');
    expect(dialog.querySelector('button[aria-label="添加到对话"]')).toBeNull();

    await act(async () => {
      resolveRead({
        path: '/repo/docs/light-compare.png',
        text: '',
        truncated: false,
        ext: 'png',
        size: 335974,
        binary: true,
        imageUrl: DATA_IMG,
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(callSpy).toHaveBeenCalledWith('fs.resolve', { sessionId: 's-img', path: 'light-compare.png' }, 30_000);
    expect(callSpy).toHaveBeenCalledWith('fs.read', { sessionId: 's-img', path: '/repo/docs/light-compare.png' }, 30_000);

    const img = dialog.querySelector('img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('src')).toBe(DATA_IMG);
    expect(dialog.textContent).toContain('328.1 KB');

    // 支持双指捏合放大
    await act(async () => {
      fireTouch(dialog, 'touchstart', [[100, 200], [200, 200]]);
      fireTouch(dialog, 'touchmove', [[50, 200], [250, 200]]);
    });
    expect(img.style.transform).toContain('scale(2.000)');
    await act(async () => {
      fireTouch(dialog, 'touchend', []);
    });

    // 快捷按钮：添加到对话（并在灯箱内部展示可见确认胶囊）& 在工作区文件中查看
    const addBtn = dialog.querySelector('button[aria-label="添加到对话"]') as HTMLButtonElement;
    const wsBtn = dialog.querySelector('button[aria-label="在工作区文件中查看"]') as HTMLButtonElement;
    expect(addBtn).toBeTruthy();
    expect(wsBtn).toBeTruthy();

    await act(async () => {
      addBtn.click();
    });
    expect(onAddFileRef).toHaveBeenCalledWith({
      name: 'light-compare.png',
      path: '/repo/docs/light-compare.png',
    });
    expect(dialog.querySelector('[data-testid="image-file-lightbox-notice"]')).toBeTruthy();

    await act(async () => {
      wsBtn.click();
    });
    expect(onOpenInWorkspace).toHaveBeenCalledWith('/repo/docs/light-compare.png');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('绝对路径（含 Windows 盘符）跳过 fs.resolve 直接 fs.read；超过 2MB 无 imageUrl 时给出明确体积提示', async () => {
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return {
          path: 'C:\\repo\\huge.PNG',
          text: '',
          truncated: false,
          ext: 'png',
          size: 3 * 1024 * 1024,
          binary: true,
        };
      }
      return {};
    });

    const onClose = vi.fn();
    const { render } = mountLightbox({ target: null, onClose });
    await render({ sessionId: 's-img', path: 'C:\\repo\\huge.PNG', nonce: 1 });
    await flushAsync();

    expect(callSpy).not.toHaveBeenCalledWith('fs.resolve', expect.anything(), expect.anything());
    expect(callSpy).toHaveBeenCalledWith('fs.read', { sessionId: 's-img', path: 'C:\\repo\\huge.PNG' }, 30_000);
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('图片超过 2MB，暂不支持手机预览');
    expect(onClose).not.toHaveBeenCalled();

    // <= 2MB 但缺少 imageUrl 时不得误报「超过 2MB」
    vi.spyOn(client, 'call').mockResolvedValueOnce({
      path: '/repo/broken.png',
      text: '',
      truncated: false,
      ext: 'png',
      size: 512,
      binary: true,
    });
    await render({ sessionId: 's-img', path: '/repo/broken.png', nonce: 2 });
    await flushAsync();
    expect(dialog.textContent).toContain('二进制文件，暂不支持手机预览');
    expect(dialog.textContent).not.toContain('2MB');
  });

  it('fs.resolve 找不到文件或抛错（含 data.path）时弹可读 Toast 并自动关闭', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.resolve') return { path: null };
      return {};
    });

    const onClose = vi.fn();
    const { render } = mountLightbox({ target: null, onClose });
    await render({ sessionId: 's-img', path: 'missing.png', nonce: 1 });
    await flushAsync();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useRemoteStore.getState().toast?.message).toContain('missing.png');

    // fs.resolve 抛错带 data.path
    const err = Object.assign(new Error('path_outside_workspace'), { data: { path: '../secret.png' } });
    vi.spyOn(client, 'call').mockRejectedValueOnce(err);
    await render({ sessionId: 's-img', path: '../secret.png', nonce: 2 });
    await flushAsync();

    expect(onClose).toHaveBeenCalledTimes(2);
    expect(useRemoteStore.getState().toast?.message).toContain('../secret.png');
  });

  it('切换 target 首帧立即进入新 loading 不闪旧图，且旧请求的迟到回包被 alive 守卫丢弃', async () => {
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      if (method === 'fs.read') {
        const p = String((params as Record<string, unknown> | undefined)?.path ?? '');
        if (p.endsWith('a.png')) {
          return new Promise((r) => {
            resolveFirst = r;
          });
        }
        return new Promise((r) => {
          resolveSecond = r;
        });
      }
      return Promise.resolve({});
    });

    const onClose = vi.fn();
    const { render } = mountLightbox({ target: null, onClose });
    await render({ sessionId: 's-img', path: '/repo/a.png', nonce: 1 });

    // 切到 b.png（a.png 仍在飞）
    await render({ sessionId: 's-img', path: '/repo/b.png', nonce: 2 });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('b.png');
    expect(dialog.textContent).toContain('正在读取');

    // a.png 迟到返回：必须被丢弃，不得覆盖 b.png
    await act(async () => {
      resolveFirst({
        path: '/repo/a.png',
        text: '',
        truncated: false,
        ext: 'png',
        size: 100,
        binary: true,
        imageUrl: DATA_IMG,
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(dialog.querySelector('img')).toBeNull();

    // b.png 返回后正常显示
    await act(async () => {
      resolveSecond({
        path: '/repo/b.png',
        text: '',
        truncated: false,
        ext: 'png',
        size: 200,
        binary: true,
        imageUrl: DATA_IMG_B,
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(DATA_IMG_B);
  });

  it('target 所属 sessionId 与当前会话不一致时不发跨会话 RPC', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({});
    const onClose = vi.fn();
    const { render } = mountLightbox({ sessionId: 's-B', target: null, onClose });

    await render({ sessionId: 's-A', path: '/repoA/a.png', nonce: 1 }, 's-B');
    await flushAsync();

    expect(callSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('fs.read 失败展示可读错误与重试按钮，点重试可重新加载成功', async () => {
    let attempts = 0;
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        attempts += 1;
        if (attempts === 1) throw new Error('boom');
        return {
          path: '/repo/retry.png',
          text: '',
          truncated: false,
          ext: 'png',
          size: 1024,
          binary: true,
          imageUrl: DATA_IMG,
        };
      }
      return {};
    });

    const onClose = vi.fn();
    const { render } = mountLightbox({ target: null, onClose });
    await render({ sessionId: 's-img', path: '/repo/retry.png', nonce: 1 });
    await flushAsync();

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const retryBtn = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === '重试');
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn!.click();
    });
    await flushAsync();

    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(DATA_IMG);
  });
});
