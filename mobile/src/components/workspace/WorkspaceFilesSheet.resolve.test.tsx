// @vitest-environment jsdom
/**
 * 手机端「AI 正文相对文件引用」打开链路的回归守卫。
 *
 * 用户实测缺陷：AI 正文按工作区相对口径写引用（`tmp/a.html`），手机端点开报
 * **path_not_absolute**（桌面端同一引用正常）。根因是手机端缺少桌面那条
 * 「先解析成绝对路径再预览」的通道（fs.resolve），相对串被原样发给 fs.read。
 *
 * 本用例锁的是**收口点**：WorkspaceFilesSheet.openDetailFile ——
 *   1. 相对路径必须先经 `fs.resolve` 解析，再把**解析结果**（而非原串）交给预览；
 *   2. 绝对路径零解析直接进（文件树/变更清单的既有路径不受影响）；
 *   3. 解析失败给可读文案，不把英文原因码丢进预览错误条。
 *
 * 为什么必须守这条：手机端有**多条**入口能带相对路径进来（行内代码 chip、
 * Markdown 链接、审批卡/赛马产物正文里的链接），若解析只做在其中一条上，
 * 其余入口照旧报错 —— 这正是「修了一处、另一处仍坏」的高危形态。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceFilesSheet } from './WorkspaceFilesSheet';
import { resetBackInterceptForTest } from '../../hooks/useBackIntercept';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { useThemeStore } from '../../theme';
import type { PublicSettings, SafeSessionMeta } from '../../rpc/protocol';

const ABS = '/workspace/project/tmp/workflow-icons-compare.html';
const REL = 'tmp/workflow-icons-compare.html';

function meta(): SafeSessionMeta {
  return {
    id: 's1',
    title: 't',
    engine: 'codex',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    status: 'idle',
    cwd: '/workspace/project',
    workspaceRoots: ['/workspace/project'],
    createdAt: 1,
    updatedAt: 1,
  } as SafeSessionMeta;
}

/** 默认桩：树为空、git 干净；fs.resolve 由用例按需覆盖。 */
function stubClient(over: Record<string, unknown> = {}): void {
  vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
    if (method in over) {
      const v = over[method];
      return typeof v === 'function' ? (v as (p?: unknown) => unknown)(params) : v;
    }
    if (method === 'fs.tree') return { nodes: [], truncated: false };
    if (method === 'fs.gitStatus') return { status: {}, ignored: [], truncated: false };
    if (method === 'session.changesList') return [];
    if (method === 'fs.resolve') return { path: ABS };
    if (method === 'fs.read') return { path: ABS, text: '<html>x</html>', truncated: false, ext: 'html', size: 16 };
    if (method === 'fs.gitBase') return { base: null, status: '' };
    if (method === 'fs.exists') return { exists: true };
    return {};
  });
}

/** 捕获下发过的某方法实参。 */
function callsOf(method: string): Array<Record<string, unknown>> {
  const mock = vi.mocked(client.call);
  return mock.mock.calls.filter((c) => c[0] === method).map((c) => c[1] as Record<string, unknown>);
}

const mountedRoots: Array<{ root: Root; host: HTMLDivElement }> = [];

async function mount(openFile: { path: string; nonce: number }): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mountedRoots.push({ root, host });
  await act(async () => {
    root.render(
      <WorkspaceFilesSheet open sessionId="s1" meta={meta()} refreshKey={1} onClose={() => undefined} openFile={openFile} />,
    );
  });
  await act(async () => {});
  return {
    host,
    unmount: async () => {
      const idx = mountedRoots.findIndex((m) => m.root === root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetBackInterceptForTest();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
});

afterEach(async () => {
  await act(async () => {
    for (const item of mountedRoots.splice(0)) {
      item.root.unmount();
      item.host.remove();
    }
  });
  resetBackInterceptForTest();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('手机端相对文件引用打开（fs.resolve 收口）', () => {
  it('★ 相对路径先经 fs.resolve 解析，预览用解析结果（不再下发相对串）', async () => {
    stubClient();
    const m = await mount({ path: REL, nonce: 1 });

    const resolveCalls = callsOf('fs.resolve');
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]).toEqual({ sessionId: 's1', path: REL });

    // 关键断言：读盘用的是**绝对路径**（解析结果），不是原始的相对串。
    const reads = callsOf('fs.read');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads[0]?.path).toBe(ABS);
    // 退化实现（把相对串直接透传）会让下面这条当场红：
    expect(reads[0]?.path).not.toBe(REL);

    await m.unmount();
  });

  it('绝对路径零解析直接进（文件树/变更清单既有路径不受影响）', async () => {
    stubClient();
    const m = await mount({ path: ABS, nonce: 1 });

    // 绝对路径不该多发一次 RPC。
    expect(callsOf('fs.resolve')).toHaveLength(0);
    expect(callsOf('fs.read')[0]?.path).toBe(ABS);

    await m.unmount();
  });

  it('★ 解析失败给可读文案（且点名是哪条引用），不进入预览', async () => {
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast } as never);
    stubClient({
      'fs.resolve': () => {
        throw new Error('file_not_found');
      },
    });
    const m = await mount({ path: REL, nonce: 1 });

    expect(showToast).toHaveBeenCalledTimes(1);
    const shown = String(showToast.mock.calls[0]![0]);
    // 必须是本地化文案，而不是把 RPC 的原因码原样抛给用户。
    expect(shown).not.toContain('file_not_found');
    // ★ 必须点名是哪条引用失败：只给「找不到该文件」时，用户无从区分
    // 「引用写错/文件被删」与「解析功能又坏了」（本次实测的困惑点）。
    expect(shown).toContain(REL);
    // 占位符不得原样漏出。
    expect(shown).not.toContain('{path}');
    // 解析失败 → 不得发起读盘（否则又是一条 path_not_absolute 错误条）。
    expect(callsOf('fs.read')).toHaveLength(0);

    await m.unmount();
  });

  it('★ 主进程回带 data.path 时优先用它（多引用场景点名出错的那条）', async () => {
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast } as never);
    const OTHER = 'tmp/other-file.html';
    stubClient({
      'fs.resolve': () => {
        // 主进程 RemoteError 的 data 会被 RpcError 原样携带。
        const e = new Error('file_not_found') as Error & { data?: unknown };
        e.data = { path: OTHER };
        throw e;
      },
    });
    const m = await mount({ path: REL, nonce: 1 });
    const shown = String(showToast.mock.calls[0]![0]);
    expect(shown).toContain(OTHER);
    await m.unmount();
  });

  it('★ 旧桌面（无 fs.resolve 方法）不白屏：走错误反馈而非崩溃', async () => {
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast } as never);
    stubClient({
      'fs.resolve': () => {
        throw new Error('method_not_found');
      },
    });
    const m = await mount({ path: REL, nonce: 1 });
    expect(showToast).toHaveBeenCalled();
    expect(callsOf('fs.read')).toHaveLength(0);
    await m.unmount();
  });

  it('★ 工作区外引擎产物文档以只读模式打开（不展示编辑按钮、不查 fs.gitBase），工作区内文件仍可编辑', async () => {
    const agyPlan =
      '/home/user/.config/CyberSlots/antigravity/accounts/slot-2/home/.gemini/antigravity-cli/brain/e7f167a9-4d07-4aa3-9328-02c7083eecbd/engine-compat-final-plan.md';
    stubClient({
      'fs.read': (params?: { path?: string }) => ({
        path: String(params?.path ?? agyPlan),
        text: '# Engine Plan',
        truncated: false,
        size: 13,
        ext: 'md',
      }),
    });
    const mOut = await mount({ path: agyPlan, nonce: 1 });
    expect(callsOf('fs.read')[0]?.path).toBe(agyPlan);
    expect(callsOf('fs.gitBase')).toHaveLength(0);
    expect(document.body.querySelector('button[aria-label="编辑"]')).toBeNull();
    await mOut.unmount();

    // 对照：工作区内的文件（ABS）正常展示「编辑」按钮并拉取 fs.gitBase
    stubClient();
    const mIn = await mount({ path: ABS, nonce: 2 });
    expect(callsOf('fs.gitBase')).toHaveLength(1);
    expect(document.body.querySelector('button[aria-label="编辑"]')).not.toBeNull();
    await mIn.unmount();
  });

  it('第2轮P1回归：相对路径 fs.resolve 迟到回包被后续打开请求作废，不覆盖新文件也不弹过期 toast', async () => {
    let resolveSlow!: (v: unknown) => void;
    let rejectStale!: (e: Error) => void;
    stubClient({
      'fs.resolve': (params?: { path?: string }) => {
        if (params?.path === 'slow.md') {
          return new Promise((r) => {
            resolveSlow = r;
          });
        }
        if (params?.path === 'stale-fail.md') {
          return new Promise((_r, rej) => {
            rejectStale = rej;
          });
        }
        return Promise.resolve({ path: '/workspace/project/fast.md' });
      },
      'fs.read': (params?: { path?: string }) => ({
        path: String(params?.path ?? ''),
        text: `# ${String(params?.path ?? '')}`,
        truncated: false,
        size: 10,
        ext: 'md',
      }),
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mountedRoots.push({ root, host });
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={{ path: 'slow.md', nonce: 1 }}
        />,
      );
    });
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={{ path: 'fast.md', nonce: 2 }}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).toContain('fast.md');

    // slow.md 迟到返回：不得覆盖 fast.md
    await act(async () => {
      resolveSlow({ path: '/workspace/project/slow.md' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).toContain('fast.md');
    expect(document.body.textContent).not.toContain('slow.md');

    // 关闭前发出的 stale-fail.md 在关闭后 reject：不得弹过期 toast
    useRemoteStore.setState({ toast: null });
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={{ path: 'stale-fail.md', nonce: 3 }}
        />,
      );
    });
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open={false}
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={null}
        />,
      );
    });
    await act(async () => {
      rejectStale(new Error('network error'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useRemoteStore.getState().toast).toBeNull();

    // 在飞 fs.resolve 期间切换 initialTab='changes'：迟到回包不得重新顶开详情
    let resolveBackStale!: (v: unknown) => void;
    stubClient({
      'fs.resolve': () =>
        new Promise((r) => {
          resolveBackStale = r;
        }),
      'fs.read': (params?: { path?: string }) => ({
        path: String(params?.path ?? ''),
        text: '# stale',
        truncated: false,
        size: 7,
        ext: 'md',
      }),
    });
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          initialTab="files"
          onClose={() => undefined}
          openFile={{ path: 'back-cancel.md', nonce: 4 }}
        />,
      );
    });
    // 切换 initialTab='changes' 作废在飞 resolve
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          initialTab="changes"
          onClose={() => undefined}
          openFile={{ path: 'back-cancel.md', nonce: 4 }}
        />,
      );
    });
    await act(async () => {
      resolveBackStale({ path: '/workspace/project/back-cancel.md' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain('back-cancel.md');
  });

  it('第4轮P2回归：脏草稿确认框挂起期间，在飞 fs.resolve 回包不得劫持「← 返回」回调', async () => {
    let resolveHijack!: (v: unknown) => void;
    stubClient({
      'fs.resolve': () =>
        new Promise((r) => {
          resolveHijack = r;
        }),
      'fs.read': (params?: { path?: string }) => ({
        path: String(params?.path ?? ''),
        text: 'initial text',
        truncated: false,
        size: 12,
        ext: 'txt',
      }),
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mountedRoots.push({ root, host });

    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={{ path: '/workspace/project/dirty.txt', nonce: 1 }}
        />,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // 进入编辑并制造脏草稿
    const editBtn = document.body.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn.click();
    });
    const textarea = document.body.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'modified dirty text');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 发起一条在飞相对路径 resolve
    await act(async () => {
      root.render(
        <WorkspaceFilesSheet
          open
          sessionId="s1"
          meta={meta()}
          refreshKey={1}
          onClose={() => undefined}
          openFile={{ path: 'hijack.txt', nonce: 2 }}
        />,
      );
    });

    // 点击 UI「← 返回」弹出未保存确认框（此时必须已作废 hijack.txt 的 resolve）
    const backBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('返回'),
    ) as HTMLButtonElement;
    expect(backBtn).toBeTruthy();
    await act(async () => {
      backBtn.click();
    });
    expect(document.body.textContent).toContain('放弃修改');

    // hijack.txt 迟到 resolve 后再点「放弃修改」：必须回到文件树，不得跳转打开 hijack.txt
    await act(async () => {
      resolveHijack({ path: '/workspace/project/hijack.txt' });
      await new Promise((r) => setTimeout(r, 0));
    });
    const discardBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('放弃修改'),
    ) as HTMLButtonElement;
    expect(discardBtn).toBeTruthy();
    await act(async () => {
      discardBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).not.toContain('hijack.txt');
    expect(document.body.textContent).toContain('变更');
  });
});
