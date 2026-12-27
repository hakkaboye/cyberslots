/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilePreviewView } from './FilePreviewView';
import { clearMdPreviewImgCache } from './MdPreviewImg';
import { resetBackInterceptForTest } from '../../hooks/useBackIntercept';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { useThemeStore } from '../../theme';
import type { PublicSettings } from '../../rpc/protocol';

const IMG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const MD_IMG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjDAGACDAEX/+tQAAAABJRU5ErkJggg==';

const roots: Array<{ root: Root; host: HTMLElement }> = [];

function fireTouch(
  el: HTMLElement,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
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

async function mountPreview(path: string): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  await act(async () => {
    root.render(
      <FilePreviewView
        sessionId="s-zoom"
        path={path}
        root="/repo"
        refreshKey={1}
      />,
    );
  });
  await flushAsync();
  return host;
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetBackInterceptForTest();
  clearMdPreviewImgCache();
  history.replaceState(null, '');
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings,
    toast: null,
  });
  useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
});

afterEach(async () => {
  await act(async () => {
    for (const item of roots.splice(0)) {
      item.root.unmount();
      item.host.remove();
    }
  });
  for (const el of Array.from(document.body.querySelectorAll('[role="dialog"]'))) el.remove();
  clearMdPreviewImgCache();
  resetBackInterceptForTest();
  vi.restoreAllMocks();
});

describe('FilePreviewView 图片就地缩放、全屏灯箱与 Markdown 内嵌图放大', () => {
  it('抽屉内图片支持就地双指捏合缩放、双击放大，并可一键进入/退出全屏 Lightbox', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return {
          path: '/repo/light-compare.png',
          text: '',
          truncated: false,
          ext: 'png',
          size: 335974,
          binary: true,
          imageUrl: IMG_DATA,
        };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/light-compare.png');
    const stage = host.querySelector('[data-testid="inline-image-zoom"]') as HTMLElement;
    const inlineImg = stage.querySelector('img') as HTMLImageElement;
    expect(stage).toBeTruthy();
    expect(inlineImg.getAttribute('src')).toBe(IMG_DATA);

    // 1. 抽屉内直接双指捏合放大 2x
    await act(async () => {
      fireTouch(stage, 'touchstart', [[100, 200], [200, 200]]);
      fireTouch(stage, 'touchmove', [[50, 200], [250, 200]]);
    });
    expect(inlineImg.style.transform).toContain('scale(2.000)');
    await act(async () => {
      fireTouch(stage, 'touchend', []);
    });

    // 放大态下点击不会误开全屏
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 2. 双击还原 1x
    await act(async () => {
      fireTouch(stage, 'touchstart', [[150, 200]]);
      fireTouch(stage, 'touchend', []);
      fireTouch(stage, 'touchstart', [[152, 202]]);
      fireTouch(stage, 'touchend', []);
    });
    expect(inlineImg.style.transform).toContain('scale(1.000)');

    // 3. 点顶栏「全屏查看」按钮进入全屏 Lightbox（Portal 到 document.body）
    const fsBtn = host.querySelector('button[aria-label="全屏查看"]') as HTMLButtonElement;
    expect(fsBtn).toBeTruthy();
    await act(async () => {
      fsBtn.click();
    });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(IMG_DATA);
    expect(dialog.textContent).toContain('light-compare.png');

    // 点关闭按钮退出全屏，回到抽屉内预览
    const closeBtn = dialog.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    await act(async () => {
      closeBtn.click();
    });
    // 离开动画期间保留节点，这里验证抽屉本体仍然完整存在
    expect(host.querySelector('[data-testid="inline-image-zoom"]')).toBeTruthy();
  });

  it('Markdown 文档预览中点击本地内嵌图片可打开全屏 Lightbox 缩放', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'fs.read') {
        const p = String((params as Record<string, unknown> | undefined)?.path ?? '');
        if (p.endsWith('README.md')) {
          return {
            path: '/repo/README.md',
            text: '# 对比\n\n![对比图](./shot.png)\n',
            truncated: false,
            ext: 'md',
            size: 32,
          };
        }
        if (p.endsWith('shot.png')) {
          return {
            path: '/repo/shot.png',
            text: '',
            truncated: false,
            ext: 'png',
            size: 1200,
            binary: true,
            imageUrl: MD_IMG_DATA,
          };
        }
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/README.md');
    await flushAsync();

    const mdImg = host.querySelector('img[alt="对比图"]') as HTMLImageElement;
    expect(mdImg).toBeTruthy();
    expect(mdImg.getAttribute('src')).toBe(MD_IMG_DATA);

    await act(async () => {
      mdImg.click();
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(MD_IMG_DATA);
    // Markdown 内嵌图不带 .md 顶栏标题，避免混淆
    expect(dialog.textContent).not.toContain('README.md');
  });

  it('超过 2MB 无 imageUrl 的图片文件给出专属体积提示而非泛泛的二进制提示', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return {
          path: '/repo/big.png',
          text: '',
          truncated: false,
          ext: 'png',
          size: 3 * 1024 * 1024,
          binary: true,
        };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/big.png');
    expect(host.textContent).toContain('图片超过 2MB，暂不支持手机预览');
    expect(host.querySelector('button[aria-label="全屏查看"]')).toBeNull();
  });

  it('非白名单图片后缀（.bmp）保持通用二进制提示，不误报超过 2MB', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return {
          path: '/repo/raw.bmp',
          text: '',
          truncated: false,
          ext: 'bmp',
          size: 4096,
          binary: true,
        };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/raw.bmp');
    expect(host.textContent).toContain('二进制文件，暂不支持手机预览');
    expect(host.textContent).not.toContain('2MB');
  });

  it('InlineImageZoom 中 2→1 错峰抬指与 touchcancel 均不得误开全屏，1x 轻点才进全屏', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return {
          path: '/repo/inline.png',
          text: '',
          truncated: false,
          ext: 'png',
          size: 1024,
          binary: true,
          imageUrl: IMG_DATA,
        };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/inline.png');
    const stage = host.querySelector('[data-testid="inline-image-zoom"]') as HTMLElement;

    // 2→1 缩回 1x 错峰松手不得误开全屏
    await act(async () => {
      fireTouch(stage, 'touchstart', [[100, 200], [200, 200]]);
      fireTouch(stage, 'touchmove', [[100, 200], [195, 200]]);
      fireTouch(stage, 'touchend', [[100, 200]]);
      fireTouch(stage, 'touchend', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // touchcancel 打断 1x 轻触不得误开全屏
    await act(async () => {
      fireTouch(stage, 'touchstart', [[150, 200]]);
      fireTouch(stage, 'touchcancel', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 真实 1x 轻点等待双击窗后打开全屏
    await act(async () => {
      fireTouch(stage, 'touchstart', [[150, 200]]);
      fireTouch(stage, 'touchend', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
  });

  it('Lightbox 打开期间切换文件 path，180ms 离场期内顶栏保持旧文件名而不闪现新文件名', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
      const p = String((params as Record<string, unknown> | undefined)?.path ?? '');
      if (method === 'fs.read') {
        if (p.endsWith('a.png')) {
          return { path: p, text: '', truncated: false, ext: 'png', size: 2048, binary: true, imageUrl: IMG_DATA };
        }
        return { path: p, text: '# readme', truncated: false, ext: 'md', size: 8 };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, host });

    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/a.png" root="/repo" refreshKey={1} />);
    });
    await flushAsync();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="全屏查看"]')!.click();
    });
    const dialogBefore = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialogBefore.textContent).toContain('a.png');

    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/README.md" root="/repo" refreshKey={1} />);
    });
    const dialogLeaving = document.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialogLeaving).not.toBeNull();
    expect(dialogLeaving!.textContent).toContain('a.png');
    expect(dialogLeaving!.textContent).not.toContain('README.md');
  });

  it('第2轮P2回归：<= 2MB 图片缺 imageUrl 时展示通用二进制提示；双击按住落第二指正常收尾 pinch', async () => {
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: '/repo/broken.png', text: '', truncated: false, ext: 'png', size: 1024, binary: true };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const host = await mountPreview('/repo/broken.png');
    expect(host.textContent).toContain('二进制文件，暂不支持手机预览');
    expect(host.textContent).not.toContain('2MB');

    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'fs.read') {
        return { path: '/repo/ok.png', text: '', truncated: false, ext: 'png', size: 1024, binary: true, imageUrl: IMG_DATA };
      }
      if (method === 'fs.gitBase') return { base: null, status: '' };
      return {};
    });

    const okHost = await mountPreview('/repo/ok.png');
    const stage = okHost.querySelector('[data-testid="inline-image-zoom"]') as HTMLElement;
    const img = stage.querySelector('img') as HTMLImageElement;
    await act(async () => {
      fireTouch(stage, 'touchstart', [[150, 200]]);
      fireTouch(stage, 'touchend', []);
      fireTouch(stage, 'touchstart', [[150, 200]]);
      fireTouch(stage, 'touchstart', [[100, 200], [200, 200]]);
      // 2.5 * 20/100 = 0.5 -> 弹性夹至 0.750x（确保 touchend 前确为越界态而非 1.000x 假绿）
      fireTouch(stage, 'touchmove', [[190, 200], [210, 200]]);
    });
    expect(img.style.transform).toContain('scale(0.750)');
    await act(async () => {
      fireTouch(stage, 'touchend', [[190, 200]]);
      fireTouch(stage, 'touchend', []);
    });
    expect(img.style.transform).toContain('scale(1.000)');
    expect(okHost.querySelector('[data-testid="inline-image-zoom-badge"]')).toBeNull();
  });

  it('第3轮P1回归：切文件加载中及失败时均不消费旧文件 data（error 不被永久转圈压死，不露出旧编辑/全屏按钮）', async () => {
    let rejectB!: (e: Error) => void;
    vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      const p = String((params as Record<string, unknown> | undefined)?.path ?? '');
      if (method === 'fs.read') {
        if (p.endsWith('a.png')) {
          return Promise.resolve({
            path: p,
            text: '',
            truncated: false,
            ext: 'png',
            size: 2048,
            binary: true,
            imageUrl: IMG_DATA,
          });
        }
        return new Promise((_r, rej) => {
          rejectB = rej;
        });
      }
      if (method === 'fs.gitBase') return Promise.resolve({ base: null, status: 'M' });
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, host });

    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/a.png" root="/repo" refreshKey={1} />);
    });
    await flushAsync();
    expect(host.querySelector('button[aria-label="全屏查看"]')).not.toBeNull();

    // 切到 b.md（在途加载）：不得再露出 a.png 的全屏按钮与大小
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/b.md" root="/repo" refreshKey={1} />);
    });
    expect(host.querySelector('button[aria-label="全屏查看"]')).toBeNull();
    expect(host.textContent).not.toContain('2.0 KB');

    // b.md 读盘失败（确认存在 -> 非删除）：必须展示错误文案，而非被 dataKey !== fileKey0 永久卡在转圈
    await act(async () => {
      rejectB(new Error('read_denied'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).toContain('read_denied');
    expect(host.textContent).not.toContain('正在读取');
  });

  it('第4轮P1回归：截断文件 enterEdit 在途期间 A→B 立即解除 enteringEdit，A→B→A 迟到回包不得劫持进入编辑态', async () => {
    let resolveFullA!: (v: unknown) => void;
    vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      const p = (params as Record<string, unknown> | undefined) ?? {};
      if (method === 'fs.read') {
        if (p.path === '/repo/a.txt' && p.full === true) {
          return new Promise((r) => {
            resolveFullA = r;
          });
        }
        return Promise.resolve({
          path: String(p.path ?? ''),
          text: p.path === '/repo/a.txt' ? 'partial A' : 'full B',
          truncated: p.path === '/repo/a.txt',
          ext: 'txt',
          size: 3000,
        });
      }
      if (method === 'fs.gitBase') return Promise.resolve({ base: null, status: '' });
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, host });

    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/a.txt" root="/repo" refreshKey={1} />);
    });
    await flushAsync();

    // 在截断文件 A 点击编辑：进入 enteringEdit，full:true 挂起
    const editBtnA = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    expect(editBtnA).toBeTruthy();
    await act(async () => {
      editBtnA.click();
    });
    expect(editBtnA.disabled).toBe(true);

    // A→B：复用实例必须立即复位 enteringEdit，B 的编辑按钮可用
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/b.txt" root="/repo" refreshKey={1} />);
    });
    await flushAsync();
    const editBtnB = host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    expect(editBtnB).toBeTruthy();
    expect(editBtnB.disabled).toBe(false);

    // B→A：A 的旧 full:true 迟到返回，不得把 A 切入编辑态
    await act(async () => {
      root.render(<FilePreviewView sessionId="s-zoom" path="/repo/a.txt" root="/repo" refreshKey={1} />);
    });
    await flushAsync();
    await act(async () => {
      resolveFullA({ path: '/repo/a.txt', text: 'stale full A', truncated: false, ext: 'txt', size: 3000 });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('textarea')).toBeNull();
    expect((host.querySelector('button[aria-label="编辑"]') as HTMLButtonElement).disabled).toBe(false);
  });
});
