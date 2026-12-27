// @vitest-environment jsdom
/**
 * 桌面子代理转录「运行中尾组 = 活动窗」回归（交互与主对话/移动端同构）：
 *  · 运行中的工具组不再只是摘要行，而是 Exploring/Running + 3 行高滚动视窗；
 *  · 视窗保留完整历史，展开思考不丢弃更早的行。
 *
 * 能红：删掉 TranscriptPane 的 `liveToolsKey` 传递（或 TranscriptItem 的 live 分支）
 * → 页面只剩摘要行、无 `Exploring`；把 ActivityPreview 改回只渲染 tail 3 行
 * → `f0.ts` 消失。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SubagentTranscriptBody } from './SubagentTranscript';
import { setStreamExpansion, subagentExpansionScopeKey } from '@shared-ui/hooks/useStreamExpansion';
import type { SubagentTranscriptEntry } from '@shared/types';

const roots: Root[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

function unmountOne(root: Root): void {
  const idx = roots.indexOf(root);
  if (idx >= 0) roots.splice(idx, 1);
  act(() => {
    root.unmount();
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function pair(seq: number, title: string): SubagentTranscriptEntry[] {
  return [
    { seq, kind: 'tool_call', text: title, input: '{}', toolCallId: `c${seq}`, toolKind: 'read', toolName: 'read', ts: seq },
    { seq: seq + 1, kind: 'tool_result', output: 'ok', toolCallId: `c${seq}`, ok: true, ts: seq + 1 },
  ];
}

async function render(entries: SubagentTranscriptEntry[]): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<SubagentTranscriptBody entries={entries} closed={false} />);
  });
  return host;
}

function clickText(host: HTMLElement, text: string): void {
  const btn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`找不到按钮：${text}`);
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('桌面子代理转录运行中活动窗', () => {
  it('真正在途的 bash 工具显示 Running + 扫光 + 走表', async () => {
    const entries: SubagentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'c-run',
        toolKind: 'execute',
        toolName: 'bash',
        text: 'npm test',
        streaming: true,
        ts: 100,
      },
    ];
    const host = await render(entries);
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('running');
    expect(host.textContent).toContain('Running');
    expect(host.querySelector('.tool-scan')).toBeTruthy();
    expect(host.textContent).toContain('1 step ·');
  });

  it('工具全完的运行中尾组显示 Working 停表保留时间且静线 + 3 行高视窗；展开思考后完整历史仍可滚动回看', async () => {
    const entries = [
      ...Array.from({ length: 6 }, (_, i) => pair(i * 2, `f${i}.ts`)).flat(),
      { seq: 100, kind: 'think', text: '**排查思路**\n正文细节', ts: 100 } as SubagentTranscriptEntry,
    ];
    const host = await render(entries);

    // 运行中尾组（工具全部完成等待下一步模型决策）= Working 活动窗（不是摘要行）。
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(host.textContent).toContain('Working');
    expect(host.textContent).not.toContain('Working…');
    expect(host.textContent).toContain('6 steps ·');
    expect(host.querySelector('.tool-scan')).toBeNull();
    expect(host.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(host.textContent).not.toContain('Exploring');
    expect(host.textContent).not.toContain('Read 6 files');
    // 视窗仍高 3 行，但完整历史已挂载，可由内部滚动回看（issue #49）。
    const scroller = host.querySelector<HTMLElement>('[data-activity-scroll]');
    expect(scroller?.style.height).toBe('60px');
    expect(scroller?.className).toContain('overflow-y-auto');
    expect(scroller?.className).not.toContain('overscroll-contain');
    expect(host.textContent).toContain('f5.ts');
    expect(host.textContent).toContain('f0.ts');
    expect(host.textContent).toContain('f2.ts');

    // 展开思考：正文与折叠入口落地，完整工具历史仍留在滚动视窗内。
    clickText(host, 'Thought');
    expect(host.textContent).toContain('正文细节');
    expect(host.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(scroller?.style.height).toBe('60px');
    expect(host.textContent).toContain('f5.ts');
    expect(host.textContent).toContain('f0.ts');
    expect(host.textContent).toContain('f2.ts');
  });

  it('运行中尾组点开全部步骤与思考 → 出正文封口时保持展开 → 终态随 Worked for 收起并跨卸载保留现场', async () => {
    const scopeA = subagentExpansionScopeKey('sess-sub', 'task-a');
    const scopeB = subagentExpansionScopeKey('sess-sub', 'task-b');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const toolEntries: SubagentTranscriptEntry[] = [
      ...Array.from({ length: 6 }, (_, i) => pair(i * 2, `sub-f${i}.ts`)).flat(),
      { seq: 100, kind: 'think', text: '子代理思考标题\n子代理展开正文', ts: 100 } as SubagentTranscriptEntry,
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={toolEntries} closed={false} sessionId="sess-sub" expansionScopeKey={scopeA} />);
    });

    // 点开顶栏全部步骤与思考正文
    const showAll = host.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('true');
    clickText(host, 'Thought');
    expect(host.textContent).toContain('子代理展开正文');

    // 子代理开始输出正文 → 尾组封口退为摘要行，但因为用户已展开，必须保持展开态
    const withReply: SubagentTranscriptEntry[] = [
      ...toolEntries,
      { seq: 120, kind: 'text', text: '子代理开始输出结论', ts: 120 },
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={withReply} closed={false} sessionId="sess-sub" expansionScopeKey={scopeA} />);
    });
    expect(host.querySelector('[data-activity-mode]')).toBeNull();
    expect(host.textContent).toContain('Read 6 files');
    expect(host.textContent).toContain('sub-f0.ts');
    expect(host.textContent).toContain('子代理展开正文');
    expect(host.textContent).toContain('子代理开始输出结论');

    // 子代理终态（closed=true）→ 随 Worked for 一起收起
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={withReply} closed={true} sessionId="sess-sub" expansionScopeKey={scopeA} />);
    });
    expect(host.textContent).toContain('Worked');
    expect(host.textContent).toContain('子代理开始输出结论');
    expect(host.textContent).not.toContain('sub-f0.ts');

    // 手动展开 Worked for 后，内部工具组与思考仍保持展开；且跨卸载（如卡内 ↔ 大窗）保留现场
    clickText(host, 'Worked');
    expect(host.textContent).toContain('sub-f0.ts');
    expect(host.textContent).toContain('子代理展开正文');

    unmountOne(root);
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<SubagentTranscriptBody entries={withReply} closed={true} sessionId="sess-sub" expansionScopeKey={scopeA} />);
    });
    expect(host2.textContent).toContain('sub-f0.ts');
    expect(host2.textContent).toContain('子代理展开正文');

    // 同会话另一子代理（不同 expansionScopeKey）完全隔离，保持折叠
    const hostB = document.createElement('div');
    document.body.appendChild(hostB);
    const rootB = createRoot(hostB);
    roots.push(rootB);
    await act(async () => {
      rootB.render(<SubagentTranscriptBody entries={withReply} closed={true} sessionId="sess-sub" expansionScopeKey={scopeB} />);
    });
    expect(hostB.textContent).not.toContain('sub-f0.ts');
  });

  it('仅展开思考（未点 showAll）→ 直接终态折入 WorkedRow，点开后工具组与思考仍保持展开且不串其他目标', async () => {
    const scopeThink = subagentExpansionScopeKey('sess-sub', 'task-think-only');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // ≤3 行（无 showAll 按钮）：仅点开思考正文
    const entries: SubagentTranscriptEntry[] = [
      ...pair(1, 'think-only-0.ts'),
      { seq: 10, kind: 'think', text: '思考首行\nSUB THINK ONLY DETAIL', ts: 10 } as SubagentTranscriptEntry,
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={entries} closed={false} sessionId="sess-sub" expansionScopeKey={scopeThink} />);
    });
    expect(host.querySelector('[data-activity-show-all]')).toBeNull();
    clickText(host, 'Thought');
    expect(host.textContent).toContain('SUB THINK ONLY DETAIL');

    // 直接终态（跳过顶层 live=false 帧）折进 WorkedRow
    const closedEntries: SubagentTranscriptEntry[] = [
      ...entries,
      { seq: 20, kind: 'text', text: '子代理直接收尾', ts: 20 },
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={closedEntries} closed={true} sessionId="sess-sub" expansionScopeKey={scopeThink} />);
    });
    expect(host.textContent).toContain('Worked');
    expect(host.textContent).not.toContain('SUB THINK ONLY DETAIL');

    // 点开 WorkedRow：工具组自动保持展开，思考正文可见
    clickText(host, 'Worked');
    expect(host.textContent).toContain('think-only-0.ts');
    expect(host.textContent).toContain('SUB THINK ONLY DETAIL');

    // 合上思考后工具组锁存保持展开不坍塌；再点工具组标题一次即直达收起态
    clickText(host, 'Thought');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(host.textContent).not.toContain('SUB THINK ONLY DETAIL');
    expect(host.textContent).toContain('think-only-0.ts');
    clickText(host, 'Read 1 file');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(host.textContent).not.toContain('think-only-0.ts');

    // 同一宿主切换到另一作用域，且该作用域的 WorkedRow 已展开、组内思考已展开，但工具组显式收起（false）：
    // 必须严格隔离且遵循显式 false（压过 hasExpandedThinking），不得误展或串出前作用域的展开态
    const scopeOther = subagentExpansionScopeKey('sess-sub', 'task-other');
    setStreamExpansion(scopeOther, 'worked', 'turn-end:st-wave:st-1', true);
    setStreamExpansion(scopeOther, 'thinking', 'st-10', true);
    setStreamExpansion(scopeOther, 'group', 'tools-st-1', false);
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={closedEntries} closed={true} sessionId="sess-sub" expansionScopeKey={scopeOther} />);
    });
    expect(host.textContent).toContain('Read 1 file');
    expect(host.textContent).not.toContain('think-only-0.ts');
    expect(host.textContent).not.toContain('SUB THINK ONLY DETAIL');
  });

  it('多波次续跑子代理：Wave 1 展开 Worked for 后 Wave 2 到达不漂移合上，且 Wave 2 终态不碰撞误展', async () => {
    const scopeMulti = subagentExpansionScopeKey('sess-sub', 'task-multi-wave');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 1) Wave 1 终态完成（buildTranscriptMessages 尾插 id='st-end'）→ 用户展开 Wave 1 的 Worked for
    const wave1Closed: SubagentTranscriptEntry[] = [
      ...pair(1, 'wave1-a.ts'),
      ...pair(3, 'wave1-b.ts'),
      { seq: 5, kind: 'text', text: 'Wave 1 结论', ts: 5 },
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={wave1Closed} closed={true} sessionId="sess-sub" expansionScopeKey={scopeMulti} />);
    });
    expect(host.textContent).not.toContain('Read 2 files');
    clickText(host, 'Worked');
    expect(host.textContent).toContain('Read 2 files');

    // 2) 父代理下发 Wave 2 续跑（Wave 1 的 turn_end.id 从 'st-end' 改写为 'st-end-50'）：
    // Wave 1 锚点基于稳定首过程项 st-1，必须保持展开不得意外合上
    const wave2Running: SubagentTranscriptEntry[] = [
      ...wave1Closed,
      { seq: 50, kind: 'user', text: '继续执行第二波', ts: 50 },
      ...pair(51, 'wave2-a.ts'),
      ...pair(53, 'wave2-b.ts'),
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={wave2Running} closed={false} sessionId="sess-sub" expansionScopeKey={scopeMulti} />);
    });
    const wave1BtnDuringWave2 = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Worked'));
    expect(wave1BtnDuringWave2?.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Read 2 files');

    // 3) Wave 2 终态（再次尾插 id='st-end'）：Wave 1 仍保持展开，Wave 2 锚点为 st-51 默认收起绝不碰撞误展
    const wave2Closed: SubagentTranscriptEntry[] = [
      ...wave2Running,
      { seq: 55, kind: 'text', text: 'Wave 2 结论', ts: 55 },
    ];
    await act(async () => {
      root.render(<SubagentTranscriptBody entries={wave2Closed} closed={true} sessionId="sess-sub" expansionScopeKey={scopeMulti} />);
    });
    const workedButtons = [...host.querySelectorAll('button')].filter((b) => (b.textContent ?? '').includes('Worked'));
    expect(workedButtons).toHaveLength(2);
    expect(workedButtons[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(workedButtons[1]!.getAttribute('aria-expanded')).toBe('false');
  });
});
