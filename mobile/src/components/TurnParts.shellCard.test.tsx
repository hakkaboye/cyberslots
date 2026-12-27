/**
 * @vitest-environment jsdom
 *
 * 手机端命令卡（ShellCard）展开区契约（与桌面同口径）：
 *  ① 卡面 title 是展示标签（剥了 shell 包装），展开区显示原始命令行（Command 段）与输出；
 *  ② 只有命令、暂无输出时卡仍可展开看原文。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolRow, ToolStandalone } from './TurnParts';
import { SessionCwdContext, SessionIdContext } from './sessionScope';
import { useRemoteStore } from '../store/remoteStore';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const RAW = '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "cd D:\\ai-agent\\cyberslots; npm run typecheck"';

const msg = (extra: Partial<ToolCallMsg>): ToolCallMsg =>
  ({
    kind: 'tool_call',
    id: 'm-sh',
    turnId: 1,
    title: 'npm run typecheck', // 清洗后的展示标签
    toolKind: 'execute',
    status: 'completed',
    createdAt: 1,
    ...extra,
  }) as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;

async function render(m: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(<ToolStandalone msg={m} />);
  });
  return host;
}

async function expand(el: HTMLElement): Promise<void> {
  const btn = el.querySelector('button');
  await act(async () => {
    btn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('手机端命令卡展开区', () => {
  it('有输出：展开后 Command 与 Output 分立，各自带有标头与复制功能', async () => {
    const el = await render(msg({ command: RAW, detail: 'typecheck ok' }));
    expect(el.textContent).not.toContain('pwsh.exe'); // 折叠态只显示清洗后的标签
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain(RAW);
    expect(el.textContent).toContain('typecheck ok');

    // 检查是否有针对 Command 与 Output 的图标按钮（无「复制代码」文字，且无内层实线框）
    const copyBtns = el.querySelectorAll('button[aria-label]');
    expect(copyBtns.length).toBeGreaterThanOrEqual(2);
    for (const btn of copyBtns) {
      expect(btn.textContent?.trim()).toBe('');
    }
    expect(el.textContent).not.toContain('复制代码');
    expect(el.textContent).not.toContain('Copy code');
    const preEls = el.querySelectorAll('pre');
    expect(preEls.length).toBe(2);
    for (const pre of preEls) {
      expect(pre.className).toContain('scroll-quiet');
    }
    // Command 代码块去内嵌实线框（只留 bg-bg/85 轻量底衬，无 border/border-line）
    expect(preEls[0]?.parentElement?.className).toContain('bg-bg/85');
    expect(preEls[0]?.parentElement?.className).not.toMatch(/(?:^|\s)border(?:\s|$|-)/);
  });

  it('只有命令、暂无输出：只渲染 Command 区块，不出现 Output 标头', async () => {
    const el = await render(msg({ command: RAW }));
    await expand(el);
    expect(el.textContent).toContain('Command');
    expect(el.textContent).not.toContain('Output');
    expect(el.textContent).toContain(RAW);
  });

  it('只有输出、无命令：只渲染 Output 区块，不出现 Command 标头', async () => {
    const el = await render(msg({ detail: 'just output' }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).not.toContain('Command');
    expect(el.textContent).toContain('just output');
  });

  it('非零退出码：Output 标头旁醒目渲染 Exit 状态', async () => {
    const el = await render(msg({ command: RAW, detail: 'compile error', exitCode: 1 }));
    await expand(el);
    expect(el.textContent).toContain('Output');
    expect(el.textContent).toContain('Exit 1');
    expect(el.textContent).toContain('compile error');
  });

  it('契约 270：卡面 title span 走单行 truncate 轴向解耦，严禁同元素混用 overflow-* 覆盖纵向放行（U6）', async () => {
    const el = await render(msg({ title: '添加googleapis.com走Proxy规则并测试' }));
    const titleSpan = el.querySelector('button span.truncate');
    expect(titleSpan).toBeTruthy();
    expect(titleSpan?.className).toContain('truncate');
    expect(titleSpan?.className).not.toMatch(/\boverflow(-[xy])?-(hidden|clip|auto|scroll)\b/);
  });

  it('会话 cwd 匹配时 ToolRow 与 ShellCard 标题及展开区均隐藏等价 cd <cwd> 前缀，支持查看原文且复制恒为原文', async () => {
    const cwd = '/workspace/cyberslots';
    const rawSame = `cd ${cwd} && echo DIST_OK`;
    const rawOther = 'cd /tmp && echo OTHER_OK';
    const winCwd = 'D:\\ai-agent\\cyberslots';
    const prevSessions = useRemoteStore.getState().sessions;
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    useRemoteStore.setState({ sessions: [{ id: 's-cwd', cwd } as never, { id: 's-win', cwd: winCwd } as never] });
    try {
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-cwd">
            <ToolRow msg={msg({ title: 'bash', toolName: 'bash', command: rawSame })} inWindow />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.textContent).toContain('echo DIST_OK');
      expect(host.textContent).not.toContain(`cd ${cwd}`);

      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-cwd">
            <ToolStandalone msg={msg({ title: 'bash', toolName: 'bash', command: rawSame, detail: 'DIST_OK' })} />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.querySelector('button span.truncate')?.textContent).toBe('echo DIST_OK');
      await expand(host);
      const cmdPre = (): HTMLPreElement | null => host.querySelector('pre');
      expect(cmdPre()?.textContent).toBe('echo DIST_OK');
      expect(host.textContent).not.toContain(`cd ${cwd}`);

      // 复制按钮始终复制完整原始命令
      const copyBtn = Array.from(host.querySelectorAll('button[aria-label]')).find((b) => !b.hasAttribute('data-shell-toggle-raw-cmd')) as HTMLButtonElement | undefined;
      await act(async () => {
        copyBtn?.click();
      });
      expect(copied).toBe(rawSame);

      // 一键查看原文 / 再次隐藏
      const toggleBtn = host.querySelector('[data-shell-toggle-raw-cmd]') as HTMLButtonElement | null;
      expect(toggleBtn).not.toBeNull();
      await act(async () => {
        toggleBtn?.click();
      });
      expect(cmdPre()?.textContent).toBe(rawSame);
      await act(async () => {
        toggleBtn?.click();
      });
      expect(cmdPre()?.textContent).toBe('echo DIST_OK');

      // 其他目录：原样展示且无切换按钮
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-cwd">
            <ToolRow msg={msg({ title: rawOther, toolName: 'bash', command: rawOther })} inWindow />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.textContent).toContain(rawOther);

      // Sidechat（sessions 列表不含分支会话，cwd 仅在 metaBySession 中）仍可正确隐藏 cd
      const prevMeta = useRemoteStore.getState().metaBySession;
      useRemoteStore.setState({ sessions: [], metaBySession: { ...prevMeta, 's-side': { cwd } as never } });
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-side">
            <ToolStandalone msg={msg({ title: 'bash', toolName: 'bash', command: rawSame, detail: 'DIST_OK' })} />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.querySelector('button span.truncate')?.textContent).toBe('echo DIST_OK');
      await expand(host);
      expect(host.querySelector('[data-shell-toggle-raw-cmd]')).not.toBeNull();
      // metaBySession.cwd 为空串时回退 sessions.cwd（|| 而非 ??）
      useRemoteStore.setState({
        sessions: [{ id: 's-empty-meta', cwd } as never],
        metaBySession: { ...prevMeta, 's-empty-meta': { cwd: '' } as never },
      });
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-empty-meta">
            <ToolStandalone msg={msg({ title: 'bash', toolName: 'bash', command: rawSame, detail: 'DIST_OK' })} />
          </SessionIdContext.Provider>,
        );
      });
      expect(host.querySelector('button span.truncate')?.textContent).toBe('echo DIST_OK');
      // 切换按钮不得带有反向静态 aria-label
      expect(host.querySelector('[data-shell-toggle-raw-cmd]')?.getAttribute('aria-label')).toBeNull();
      useRemoteStore.setState({ metaBySession: prevMeta });

      // 赛马泳道（sessions/metaBySession 均缺席，由 SessionCwdContext 注入）也可正确隐藏 cd
      await act(async () => {
        root.render(
          <SessionCwdContext.Provider value={cwd}>
            <SessionIdContext.Provider value="s-race-role">
              <ToolStandalone msg={msg({ title: 'bash', toolName: 'bash', command: rawSame, detail: 'DIST_OK' })} />
            </SessionIdContext.Provider>
          </SessionCwdContext.Provider>,
        );
      });
      expect(host.querySelector('button span.truncate')?.textContent).toBe('echo DIST_OK');
      await expand(host);
      expect(host.querySelector('[data-shell-toggle-raw-cmd]')).not.toBeNull();

      // shell 解释器包装：即使 cwd 匹配，展开区仍保留原始包装且不出现切换按钮
      await act(async () => {
        root.render(
          <SessionIdContext.Provider value="s-win">
            <ToolStandalone msg={msg({ title: 'npm run typecheck', toolName: 'pwsh', command: RAW })} />
          </SessionIdContext.Provider>,
        );
      });
      await expand(host);
      expect(host.querySelector('[data-shell-toggle-raw-cmd]')).toBeNull();
      expect(cmdPre()?.textContent).toBe(RAW);
    } finally {
      useRemoteStore.setState({ sessions: prevSessions });
      if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard);
      else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
  });
});
