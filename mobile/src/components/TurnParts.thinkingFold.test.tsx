// @vitest-environment jsdom
/**
 * ActivityGroup 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ToolGroupItemOf } from '@shared/turnFold';
import { foldDefaults } from '@shared/transcriptFold';
import { clearWorkflowCardState } from '@shared/workflowCardState';
import { getStreamExpansion } from '@shared-ui/hooks/streamExpansionStore';
import type { RemoteMessage } from '../rpc/protocol';
import { setJumpTarget } from '../services/jumpLockSignal';

type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
import { ActivityGroup } from './ActivityGroup';
import { SessionIdContext, WorkflowTranscriptFetcherContext } from './sessionScope';
import { buildRenderItems, RenderItemNode, type StreamRenderContext } from './StreamItems';
import { StreamFoldContext } from './streamContext';
import { ToolStandalone, WorkflowCard } from './TurnParts';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

async function unmountOne(root: Root): Promise<void> {
  const idx = roots.indexOf(root);
  if (idx >= 0) roots.splice(idx, 1);
  await act(async () => {
    root.unmount();
  });
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  setJumpTarget(null);
  clearWorkflowCardState();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
});

type Thinking = Extract<ToolGroupItem['entries'][number], { kind: 'thinking' }>;
type ReadTool = Extract<ToolGroupItem['entries'][number], { kind: 'tool_call' }>;

function thinking(id: string, streaming: boolean, text: string, createdAt: number): Thinking {
  return {
    kind: 'thinking',
    id,
    turnId: 1,
    text,
    streaming,
    createdAt,
    durationMs: streaming ? undefined : 1000,
  } as Thinking;
}

function readTool(id: string, status: 'completed' | 'in_progress' | 'failed', createdAt: number): ReadTool {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: id,
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt,
  } as ReadTool;
}

function executeTool(id: string, createdAt: number, groupSummary?: string): ReadTool {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: 'npm test',
    toolKind: 'execute',
    toolName: 'bash',
    status: 'completed',
    createdAt,
    ...(groupSummary ? { groupSummary } : {}),
  } as ReadTool;
}

function group(entries: ToolGroupItem['entries']): ToolGroupItem {
  return { type: 'tools', id: 'tools-t1', entries };
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('mobile activity tail hold', () => {
  it('holdOpen 保持活动窗：工具间隙原位显示 Working（停扫停表保留时间），下一工具续写同一组', async () => {
    vi.setSystemTime(1000);
    const entries = [readTool('t1', 'completed', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).not.toContain('Exploring');
    expect(container.textContent).not.toContain('Read 1 file');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('1 step · 5s');

    await act(async () => {
      root.render(<ActivityGroup group={group([...entries, readTool('t2', 'in_progress', 1200)])} holdOpen />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(container.textContent?.split('Exploring').length).toBe(2); // 只有一份顶栏
    expect(container.textContent).not.toContain('Working');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps ·');
    expect(container.textContent).toContain('t2');
  });

  it('holdOpen 翻转 false：摘要立即接顶栏（静线收拢），220ms 后预览卸载，后续帧不再重开', async () => {
    const entries = [readTool('t1', 'completed', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.textContent).toContain('Working');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('t1');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent?.split('Read 1 file').length).toBe(2);
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('超过三行的收拢过渡不显示查看全部入口，避免动画中反向展开', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => readTool(`collapse-${i}`, 'completed', 1000 + i));
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')).toBeTruthy();

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeTruthy();
    expect(container.querySelector('[data-damped-collapse] [data-activity-show-all]')).toBeNull();
  });

  it('历史 / 冷启动（holdOpen 缺省且无在途条目）：首帧即静态摘要，不播活动窗', async () => {
    const entries = [readTool('t1', 'completed', 1000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} />);
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('封口时用户正展开思考：落定到打开摘要，阅读现场不被收起', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', false, 'OLD REASONING BODY', 1100)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });
});

describe('mobile thinking expand survives activity collapse', () => {
  it('keeps a user-expanded finished thought open when a later thinking ends', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const initial = group([doneTool, oldThought, runningTool]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 活动窗内手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新的 thinking 正在流式写入同一工具组：不应覆盖用户展开的旧思考。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新 thinking 结束、工具组收拢为摘要：旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 'completed', 1200);
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, oldThought, finishedTool, finishedThought])} />);
    });
    expect(container.textContent).toContain('Read 2 files');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps summary and thought expanded across a late streaming round-trip', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const initial = group([doneTool, oldThought]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 完成态摘要：先展开摘要，再展开其中已结束的思考。
    clickButtonWithText(container, 'Read 1 file');
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：组重新切回活动窗，用户展开不能丢。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束、组再次收拢为摘要：摘要与旧思考正文都保持展开。
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, finishedThought])} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('shows multiple user-expanded thoughts at the same time', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    const initial = group([doneTool, oldThought, runningTool, streamingThought]);

    const { container } = await mount(<ActivityGroup group={initial} />);

    // 默认全折叠（含流式）：流式思考只有同行单行预览，正文不自动展开。
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    const previews = [...container.querySelectorAll('[data-thinking-preview]')].map((el) => el.textContent);
    expect(previews).toContain('NEW REASONING BODY');
    const previewEl = container.querySelector('[data-thinking-preview]') as HTMLElement;
    expect(previewEl.style.maskImage || previewEl.style.webkitMaskImage).toBe('');
    expect(previewEl.className).toContain('truncate');

    // 先后展开历史思考和流式思考，两条正文应同时可见。
    clickButtonWithText(container, 'Thought for 1s');
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.textContent).toContain('NEW REASONING BODY');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(2);
  });

  it('活动窗内流式思考单行锁高：预览同行、窗口高度恒定，结束只换预览文案', async () => {
    const entries = [
      readTool('t1', 'completed', 1000),
      readTool('t2', 'completed', 1050),
      readTool('t3', 'completed', 1100),
      thinking('th1', true, '**第一段标题**\n内文\n\n**第二段标题**\n内文 B', 1200),
    ];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const windowBox = (): HTMLElement | null => container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    // 流式中：3 行视窗定高 60px，正文不自动展开，预览 = 最新已完成段落首行。
    // 能红：恢复「流式思考自动展开 / openInTail 解除定高」→ height 变为 ''，断言红。
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.querySelector('[data-thinking-preview]')?.textContent).toBe('第二段标题');
    // 活动窗 ThinkRow 同样必须 w-full + min-w-0，长预览不得撑破 3 行视窗。
    const thinkRow = container.querySelector('[data-thinking-preview]')!.closest('button')!;
    expect(thinkRow.className).toContain('w-full');
    expect(thinkRow.className).toContain('min-w-0');

    // 思考结束：行外预览收拢不再外露，高度纹丝不动。
    const finished = [
      ...entries.slice(0, 3),
      thinking('th1', false, '**第一段标题**\n内文\n\n**第二段标题**\n内文 B', 1200),
    ];
    await act(async () => {
      root.render(<ActivityGroup group={group(finished)} holdOpen />);
    });
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
  });

  it('活动窗三行锁高，查看全部步骤后完整历史可达且可恢复（issue #49）', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const entries = [...tools, thinking('th1', true, '标题\n正文', 2000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const windowBox = (): HTMLElement | null => container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('正文');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(windowBox()?.style.height).toBe('60px');
    expect(windowBox()?.querySelectorAll('[data-msg-id]')).toHaveLength(3);
    expect(windowBox()?.style.maskImage || (windowBox()?.style as (CSSStyleDeclaration & { webkitMaskImage?: string }) | undefined)?.webkitMaskImage).toBeTruthy();
    expect(container.textContent).toContain('row-5');
    expect(container.textContent).not.toContain('row-3');
    expect(container.textContent).not.toContain('row-0');

    const showAll = container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    const headerRow = showAll.closest('[data-activity-mode]')!;
    expect(headerRow).toBeTruthy();
    expect(headerRow.className).toContain('items-center');
    expect(showAll.className).toContain('h-full');
    expect(showAll.querySelector('span')?.className).toContain('[text-box:trim-both_cap_alphabetic]');
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('row-0');
    expect(container.textContent).toContain('row-3');
    expect(windowBox()?.style.height).toBe('');
    expect(windowBox()?.style.maskImage || (windowBox()?.style as (CSSStyleDeclaration & { webkitMaskImage?: string }) | undefined)?.webkitMaskImage).toBeFalsy();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(windowBox()?.querySelector('[data-msg-id="th1"] [data-thinking-body]')).toBeTruthy();

    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.textContent).not.toContain('row-0');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
  });

  it('查看全部步骤冻结当前窗口起点，直播新增条目不顶掉正在阅读的首行', async () => {
    const initial = Array.from({ length: 121 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-msg-id="row-1"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();

    await act(async () => {
      root.render(<ActivityGroup group={group([...initial, readTool('row-121', 'in_progress', 2000)])} holdOpen />);
    });
    expect(container.querySelector('[data-msg-id="row-1"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-121"]')).toBeTruthy();
  });

  it('定位运行中活动组尾部之外的目标：自动展开全部步骤并保留精确节点', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    setJumpTarget('row-0');
    const { container } = await mount(<ActivityGroup group={group(tools)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeTruthy();
    expect(container.textContent).toContain('row-5');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();
  });

  it('定位最近 120 行内的目标也冻结实际窗口起点，新增条目不顶走首行', async () => {
    const initial = Array.from({ length: 200 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    setJumpTarget('row-190');
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-msg-id="row-80"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-190"]')).toBeTruthy();

    await act(async () => {
      root.render(<ActivityGroup group={group([...initial, readTool('row-200', 'in_progress', 3000)])} holdOpen />);
    });
    expect(container.querySelector('[data-msg-id="row-80"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-200"]')).toBeTruthy();
  });

  it('展开全部步骤保留窗口外已展开思考的标题与正文', async () => {
    const oldThought = thinking('th-early', false, 'EARLY THINKING BODY', 1000);
    const tools = Array.from({ length: 120 }, (_, i) => readTool(`row-${i}`, 'completed', 1100 + i));
    const { container, root } = await mount(
      <ActivityGroup group={group([oldThought, readTool('seed', 'in_progress', 1050)])} holdOpen />,
    );
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    await act(async () => {
      root.render(<ActivityGroup group={group([oldThought, ...tools])} holdOpen />);
    });
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-msg-id="th-early"] [data-thinking-body]')).toBeTruthy();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.textContent).toContain('EARLY THINKING BODY');
  });

  it('多条展开思考按窗口内正文、窗口外标题正文的顺序排列', async () => {
    const oldThought = thinking('th-old', false, 'OLD BODY', 1000);
    const newThought = thinking('th-new', true, 'NEW BODY', 1100);
    const initial = [oldThought, readTool('t0', 'in_progress', 1050), newThought];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    clickButtonWithText(container, 'Thinking');

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1050),
            newThought,
            readTool('t1', 'completed', 1200),
            readTool('t2', 'in_progress', 1300),
          ])}
          holdOpen
        />,
      );
    });
    const bodies = [...container.querySelectorAll('[data-thinking-body]')].map((el) => el.textContent);
    expect(bodies).toEqual(['NEW BODY', 'OLD BODY']);
  });

  it('三行预览与全部展开往返切换时恢复正文内部滚动位置', async () => {
    const thought = thinking('th-switch', false, 'SWITCH BODY', 2000);
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group([...tools, thought])} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    const initialBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    initialBody.scrollTop = 60;
    await act(async () => {
      initialBody.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const inlineBody = container.querySelector<HTMLElement>('[data-msg-id="th-switch"] [data-thinking-body] > div')!;
    expect(inlineBody.scrollTop).toBe(60);
    expect(inlineBody.style.maskImage || (inlineBody.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage).toBeTruthy();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const previewBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    expect(previewBody.scrollTop).toBe(60);
  });

  it('流式思考切换全部展开时恢复阅读位置且不被重新拉底', async () => {
    const thought = thinking('th-stream-switch', true, 'STREAM SWITCH BODY', 2000);
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group([...tools, thought])} holdOpen />);
    clickButtonWithText(container, 'Thinking');
    const initialBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    initialBody.scrollTop = 60;
    await act(async () => {
      initialBody.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const inlineBody = container.querySelector<HTMLElement>('[data-msg-id="th-stream-switch"] [data-thinking-body] > div')!;
    expect(inlineBody.scrollTop).toBe(60);
    expect(inlineBody.style.maskImage || (inlineBody.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage).toBeTruthy();
  });

  it('展开思考从尾部滚出时恢复正文内部滚动位置', async () => {
    const oldThought = thinking('th-stable', false, 'STABLE THINKING BODY', 1000);
    const initial = [oldThought, readTool('t0', 'in_progress', 1100)];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    const body = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    body.scrollTop = 50;
    await act(async () => {
      body.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1100),
            readTool('t1', 'completed', 1200),
            readTool('t2', 'completed', 1300),
            readTool('t3', 'in_progress', 1400),
          ])}
          holdOpen
        />,
      );
    });
    const revealedBody = container.querySelector<HTMLElement>('[data-msg-id="th-stable"] [data-thinking-body] > div')!;
    expect(revealedBody.scrollTop).toBe(50);
  });

  it('手动展开全部后到达定位信号，同次定位仍允许第一次点击就收起', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group(tools)} holdOpen />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      setJumpTarget('row-0');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();
  });

  it('已展开思考滚出三行视窗后仍显示标题、定位属性并可折叠（issue #46）', async () => {
    const oldThought = thinking('th-revealed', false, 'REVEALED REASONING BODY', 1100);
    const initial = [oldThought, readTool('t0', 'in_progress', 1200)];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1200),
            readTool('t1', 'completed', 1300),
            readTool('t2', 'completed', 1400),
            readTool('t3', 'in_progress', 1500),
          ])}
          holdOpen
        />,
      );
    });
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.querySelector('[data-msg-id="th-revealed"] [data-thinking-body]')).toBeTruthy();
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.textContent).not.toContain('REVEALED REASONING BODY');
  });

  it('活动窗内手动展开流式思考：流式结束 + 推进离场动画后正文仍不收起', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', true, '**排查思路**\n正文细节', 1200)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    clickButtonWithText(container, 'Thinking');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    const windowBox = container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    expect(windowBox?.style.height).toBe('40px');
    expect(windowBox?.querySelectorAll('[data-msg-id]')).toHaveLength(2);

    const finished = [readTool('t1', 'completed', 1000), thinking('th1', false, '**排查思路**\n正文细节', 1200)];
    await act(async () => {
      root.render(<ActivityGroup group={group(finished)} holdOpen />);
    });
    // 推进超过 Collapsible 离场动画：若流式结束复位了用户展开态，正文此刻已卸载。
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('正文细节');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
  });

  it('摘要明细里的已结束思考：折叠态外层不再展示预览，点击展开全文', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', false, '第一行\n\n内文', 1100)];
    const { container } = await mount(<ActivityGroup group={group(entries)} />);
    clickButtonWithText(container, 'Read 1 file');
    // ToolSummary 明细里的 ThinkingBlock：折叠态外层不再展示预览，正文不渲染。
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    // 行宽约束回归：button 必须 w-full + min-w-0（button 默认 fit-content，避免容器撑破）。
    const row = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('Thought'))!;
    expect(row.className).toContain('w-full');
    expect(row.className).toContain('min-w-0');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('内文');
  });

  it('多类别组：折叠 Used 2 tools + 1 failed + 单份引擎摘要；展开 breakdown 在摘要前，收起仍单份', async () => {
    const shell = executeTool('x1', 1000, '跑测试并修了两个用例');
    const failedRead = readTool('r1', 'failed', 1100);
    const { container } = await mount(<ActivityGroup group={group([shell, failedRead])} />);

    // 折叠态：真实调用数 + 失败数 + 引擎摘要各一份；分类不提前泄露。
    expect(container.textContent).toContain('Used 2 tools');
    expect(container.textContent).toContain('1 failed');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    expect(container.querySelector('[data-tool-group-summary]')!.textContent).toBe('跑测试并修了两个用例');
    expect(container.querySelector('[data-activity-breakdown]')).toBeNull();

    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    const breakdown = container.querySelector<HTMLElement>('[data-activity-breakdown]');
    expect(breakdown, '展开后缺少分类明细').toBeTruthy();
    expect(breakdown!.textContent).toBe('1 command · 1 file read');
    expect(breakdown!.className).toContain('pl-[22px]');
    expect(breakdown!.className).toContain('whitespace-normal');
    expect(breakdown!.className).not.toContain('truncate');

    // 顺序：breakdown 在引擎摘要之前，摘要原文保持引擎投影。
    const summary = container.querySelector('[data-tool-group-summary]')!;
    expect(summary.textContent).toBe('跑测试并修了两个用例');
    expect(breakdown!.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 再收起：引擎摘要仍只有一份。
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
  });

  it('亚 50ms 思考耗时：ActivityGroup ThinkRow 与独立 ThinkingBlock 均保留小数秒，0ms 不显示 for 0s', async () => {
    const doneTool = readTool('t1', 'completed', 1000);
    const fastThought = { ...thinking('th-fast', false, 'FAST', 1100), durationMs: 40 };
    const runningTool = readTool('t2', 'in_progress', 1200);
    const { container, root } = await mount(
      <ActivityGroup group={group([doneTool, fastThought, runningTool])} holdOpen />,
    );
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).not.toContain('Thought for 0s');

    const zeroThought = { ...thinking('th-zero', false, 'ZERO', 1100), durationMs: 0 };
    const negThought = { ...thinking('th-neg', false, 'NEG', 1100), durationMs: -5 };
    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, zeroThought, runningTool])} holdOpen />);
    });
    expect(container.textContent).not.toContain('Thought for');
    expect(container.textContent).toContain('Thought');

    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, negThought, runningTool])} holdOpen />);
    });
    expect(container.textContent).not.toContain('Thought for');

    const { ThinkingBlock } = await import('./activityLeaves');
    await act(async () => {
      root.render(
        <>
          <ThinkingBlock msg={{ ...thinking('b-40', false, 'FAST', 2000), durationMs: 40 }} />
          <ThinkingBlock msg={{ ...thinking('b-12', false, 'MS', 2001), durationMs: 12 }} />
          <ThinkingBlock msg={{ ...thinking('b-2', false, 'TINY', 2002), durationMs: 2 }} />
          <ThinkingBlock msg={{ ...thinking('b-0', false, 'ZERO', 2003), durationMs: 0 }} />
        </>,
      );
    });
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).toContain('Thought for 0.01s');
    expect(container.textContent).toContain('Thought for 0.002s');
    expect(container.textContent).not.toContain('Thought for 0s');
  });
});

describe('mobile ActivityGroup 4 态头部与选项 A 计时收敛', () => {
  const waitTool = (id: string, status: 'in_progress' | 'completed' = 'in_progress'): ReadTool =>
    ({
      kind: 'tool_call',
      id,
      turnId: 1,
      toolCallId: id,
      title: 'Wait for agents',
      toolKind: 'other',
      toolName: 'wait_agent',
      status,
      createdAt: 1000,
    }) as ReadTool;

  it('Running 只看当前在途命令：已完成 bash + 在途 read 切 Exploring 并走表', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000), readTool('r1', 'in_progress', 1100)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(container.textContent).toContain('Exploring');
    expect(container.textContent).not.toContain('Running');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 5s');
  });

  it('在途 blocking wait 工具：显示 Waiting、静线分隔，时间保留显示且停表不动', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000), waitTool('w1', 'in_progress')];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('holdOpen + bgActive=true 显示 Waiting；bgActive 变 false 原位切回 Working（均保留时间且冻结）', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen bgActive />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen bgActive={false} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).not.toContain('Waiting');
    expect(container.textContent).toContain('1 step · 0s');
  });

  it('holdOpen + awaiting=true：静点 + 无流光 Waiting for approval + 静线 + 停表保留时间', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen awaiting bgActive />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('awaiting');
    expect(container.querySelector('[data-activity-awaiting-dot]')).toBeTruthy();
    expect(container.querySelector('.activity-text')).toBeNull();
    expect(container.textContent).toContain('Waiting for approval');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('进行中走表到 5s 后切入 Working… 等待响应：右侧仍显示 5s 且时间冻结不动', async () => {
    vi.setSystemTime(1000);
    const { container, root } = await mount(
      <ActivityGroup group={group([readTool('r1', 'in_progress', 1000)])} holdOpen />,
    );
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      root.render(<ActivityGroup group={group([readTool('r1', 'completed', 1000)])} holdOpen />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');
    expect(container.textContent).not.toContain('10s');
  });
});

/** 「详细过程（CLI 风格）」· 手机端：同一份 FoldDefaults 经 Provider 注入。 */
describe('verbose transcript（CLI 风格）· 手机端默认展开', () => {
  const verbose = foldDefaults('verbose', 'mobile');
  const withVerbose = (ui: JSX.Element): JSX.Element => (
    <StreamFoldContext.Provider value={verbose}>{ui}</StreamFoldContext.Provider>
  );

  const shellTool = (id: string, createdAt: number): ReadTool =>
    ({
      kind: 'tool_call',
      id,
      turnId: 1,
      toolCallId: id,
      title: 'npm test',
      toolKind: 'execute',
      toolName: 'bash',
      status: 'completed',
      createdAt,
      command: 'npm test -- auth',
      detail: '12 passed',
      exitCode: 0,
    }) as ReadTool;

  it('思考正文 / 组摘要 / 命令卡默认展开；点一下各自仍可收起', async () => {
    const entries = [
      thinking('th1', false, 'THINK PREVIEW\nTHINK BODY DETAIL', 1000),
      shellTool('sh1', 1200),
    ];
    const { container } = await mount(withVerbose(<ActivityGroup group={group(entries)} />));

    expect(container.textContent).toContain('THINK BODY DETAIL');
    expect(container.textContent).toContain('Ran 1 command');
    expect(container.textContent).toContain('npm test -- auth');
    expect(container.textContent).toContain('12 passed');
    // 详细档思考正文限高 10 行（手机），流式/终态同一口径。
    const body = container.querySelector('[data-thinking-body] > div') as HTMLDivElement | null;
    expect(body?.style.maxHeight).toMatch(/^calc\(10\s*\*?\s*1?lh\)$/);

    clickButtonWithText(container, 'Thought for 1s');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('THINK BODY DETAIL');

    clickButtonWithText(container, 'npm test');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('12 passed');
  });

  it('活动窗详细档全量逐行（超过标准 3 行），不封顶也不挂顶部渐隐', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => readTool(`t${i}`, 'completed', 1000 + i));

    const standard = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const stdViewport = standard.container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
    expect(stdViewport.style.height).toBe('60px');
    expect(
      stdViewport.style.maskImage ||
        (stdViewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
    ).toBeTruthy();

    const { container } = await mount(withVerbose(<ActivityGroup group={group(entries)} holdOpen />));
    const viewport = container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
    expect(viewport.querySelectorAll('[data-msg-id]')).toHaveLength(5);
    expect(container.querySelector('[data-activity-show-all]')).toBeNull();
    expect(viewport.style.height).toBe('');
    expect(
      viewport.style.maskImage ||
        (viewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
    ).toBeFalsy();
    // 顶栏四态照旧（契约 560 的顶栏部分不变）。
    expect(container.querySelector('[data-activity-mode]')).toBeTruthy();
  });

  it('完成封口不播阻尼收拢（不渲染 DampedCollapse），标准档仍播（对照组）', async () => {
    const active = [readTool('t1', 'in_progress', 1000)];
    const settled = [readTool('t1', 'completed', 1000), readTool('t2', 'completed', 1200)];

    const std = await mount(<ActivityGroup group={group(active)} holdOpen />);
    await act(async () => {
      std.root.render(<ActivityGroup group={group(settled)} />);
    });
    expect(std.container.querySelector('[data-damped-collapse]')).toBeTruthy();

    const verboseMount = await mount(withVerbose(<ActivityGroup group={group(active)} holdOpen />));
    await act(async () => {
      verboseMount.root.render(withVerbose(<ActivityGroup group={group(settled)} />));
    });
    expect(verboseMount.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(verboseMount.container.textContent).toContain('Read 2 files');
  });
});

describe('移动端活动窗展开承接正文、随 Worked for 收起与跨会话保留现场', () => {
  it('点开活动窗全部步骤 → 封口出正文时不播收拢动画直接保持展开；若封口前手动收起则照常收拢', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`m-keep-${i}`, 'completed', 1000 + i));
    const { container, root } = await mount(
      <SessionIdContext.Provider value="m-sess-1">
        <ActivityGroup group={group(tools)} holdOpen />
      </SessionIdContext.Provider>,
    );

    const showAll = container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('m-keep-0');

    // 工具完成、正文到达（holdOpen 翻 false）→ 不播 DampedCollapse，直接保持展开态 ToolSummary
    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="m-sess-1">
          <ActivityGroup group={group(tools)} holdOpen={false} />
        </SessionIdContext.Provider>,
      );
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(container.textContent).toContain('Read 6 files');
    expect(container.textContent).toContain('m-keep-0');

    // 对照组：先展开再手动收起，封口时照常播放 DampedCollapse 收拢
    const tools2 = Array.from({ length: 6 }, (_, i) => readTool(`m-close-${i}`, 'completed', 2000 + i));
    const m2 = await mount(
      <SessionIdContext.Provider value="m-sess-2">
        <ActivityGroup group={group(tools2)} holdOpen />
      </SessionIdContext.Provider>,
    );
    const showAll2 = m2.container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    await act(async () => {
      showAll2.click();
    });
    await act(async () => {
      showAll2.click();
    });
    await act(async () => {
      m2.root.render(
        <SessionIdContext.Provider value="m-sess-2">
          <ActivityGroup group={group(tools2)} holdOpen={false} />
        </SessionIdContext.Provider>,
      );
    });
    expect(m2.container.querySelector('[data-damped-collapse]')).toBeTruthy();
  });

  it('回合结束随 Worked for 一起收起，手动展开后切会话再切回完整保留现场且不串会话', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => readTool(`mw-${i}`, 'completed', 1000 + i));
    const th = thinking('mw-th', false, '标题\n手机展开思考正文', 1500);
    const runningMsgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 900 } as RemoteMessage,
      ...tools,
      th,
    ];
    const renderStream = (sessionId: string, msgs: RemoteMessage[], turnActive: boolean): JSX.Element => {
      const items = buildRenderItems(msgs, { turnActive, allowTaskRunFold: false });
      const ctx: StreamRenderContext = { hideUndo: true, busy: turnActive };
      return (
        <SessionIdContext.Provider value={sessionId}>
          {items.map((it) => (
            <RenderItemNode key={it.type === 'worked' ? `w-${it.key}` : it.type === 'tools' ? it.id : it.msg.id} it={it} ctx={ctx} />
          ))}
        </SessionIdContext.Provider>
      );
    };

    const mounted = await mount(renderStream('m-s1', runningMsgs, true));
    // 运行中点开活动窗全部步骤与思考正文
    await act(async () => {
      mounted.container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    clickButtonWithText(mounted.container, 'Thought for 1s');
    expect(mounted.container.textContent).toContain('mw-0');
    expect(mounted.container.textContent).toContain('手机展开思考正文');

    // 出正文（回合未结束）→ 保持展开，不突然收起
    const withText: RemoteMessage[] = [
      ...runningMsgs,
      { kind: 'text', id: 'm-txt', turnId: 1, text: '手机正文开始流式输出', streaming: true, createdAt: 1600 } as RemoteMessage,
    ];
    await act(async () => {
      mounted.root.render(renderStream('m-s1', withText, true));
    });
    expect(mounted.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(mounted.container.textContent).toContain('mw-0');
    expect(mounted.container.textContent).toContain('手机展开思考正文');

    // turn_end 到达 → 随 Worked for 一起收起
    const finished: RemoteMessage[] = [
      ...runningMsgs,
      { kind: 'text', id: 'm-txt', turnId: 1, text: '手机最终正文', streaming: false, createdAt: 1600 } as RemoteMessage,
      { kind: 'turn_end', id: 'm-te', turnId: 1, stopReason: 'end_turn', durationMs: 2500, createdAt: 2500 } as RemoteMessage,
    ];
    await act(async () => {
      mounted.root.render(renderStream('m-s1', finished, false));
    });
    expect(mounted.container.textContent).toContain('Worked for');
    expect(mounted.container.textContent).toContain('手机最终正文');
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();

    // 手动展开 Worked for → 内部工具组与思考依然保持展开
    clickButtonWithText(mounted.container, 'Worked for');
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    expect(mounted.container.textContent).toContain('mw-0');
    expect(mounted.container.textContent).toContain('手机展开思考正文');

    // 切会话再切回：m-s2 不受影响，回 m-s1 现场仍在
    await unmountOne(mounted.root);
    const other = await mount(renderStream('m-s2', finished, false));
    expect(other.container.querySelector('.collapsible.open')).toBeNull();
    await unmountOne(other.root);
    const returned = await mount(renderStream('m-s1', finished, false));
    expect(returned.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    expect(returned.container.textContent).toContain('mw-0');
    expect(returned.container.textContent).toContain('手机展开思考正文');
  });

  it('仅展开思考（未点 showAll）直接 turn_end 折入 WorkedForRow：点开后工具组与思考仍保持展开', async () => {
    const th = thinking('m-th-only', false, '标题\nMOBILE THINK ONLY BODY', 1000);
    const t1 = readTool('mto-1', 'completed', 1100);
    const t2 = readTool('mto-2', 'in_progress', 1200);
    const runningMsgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 900 } as RemoteMessage,
      th,
      t1,
      t2,
    ];
    const renderStream = (msgs: RemoteMessage[], turnActive: boolean): JSX.Element => {
      const items = buildRenderItems(msgs, { turnActive, allowTaskRunFold: false });
      const ctx: StreamRenderContext = { hideUndo: true, busy: turnActive };
      return (
        <SessionIdContext.Provider value="m-think-direct">
          {items.map((it) => (
            <RenderItemNode key={it.type === 'worked' ? `w-${it.key}` : it.type === 'tools' ? it.id : it.msg.id} it={it} ctx={ctx} />
          ))}
        </SessionIdContext.Provider>
      );
    };

    const mounted = await mount(renderStream(runningMsgs, true));
    expect(mounted.container.querySelector('[data-activity-show-all]')).toBeNull();
    clickButtonWithText(mounted.container, 'Thought for 1s');
    expect(mounted.container.textContent).toContain('MOBILE THINK ONLY BODY');

    // 直接 turn_end 折进 WorkedForRow
    const finished: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 900 } as RemoteMessage,
      th,
      t1,
      readTool('mto-2', 'completed', 1200),
      { kind: 'text', id: 'mto-txt', turnId: 1, text: '完成', streaming: false, createdAt: 1300 } as RemoteMessage,
      { kind: 'turn_end', id: 'mto-te', turnId: 1, stopReason: 'end_turn', durationMs: 2000, createdAt: 2000 } as RemoteMessage,
    ];
    await act(async () => {
      mounted.root.render(renderStream(finished, false));
    });
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();

    clickButtonWithText(mounted.container, 'Worked for');
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    expect(mounted.container.textContent).toContain('mto-1');
    expect(mounted.container.textContent).toContain('MOBILE THINK ONLY BODY');

    // 单独合上思考：工具组锁存保持展开不坍塌；再单点工具组标题即直达收起态
    clickButtonWithText(mounted.container, 'Thought for 1s');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(mounted.container.textContent).toContain('mto-1');
    expect(mounted.container.textContent).not.toContain('MOBILE THINK ONLY BODY');
    clickButtonWithText(mounted.container, 'Read 2 files');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(mounted.container.textContent).not.toContain('mto-1');
  });

  it('移动端定位信号不污染全局缓存（详细档切回标准档正常收起），且 showAll 收起回 3 行不误锁详细档', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => readTool(`mloc-${i}`, 'completed', 1000 + i));
    const finished: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 900 } as RemoteMessage,
      ...tools,
      { kind: 'text', id: 'mloc-txt', turnId: 1, text: '完成', streaming: false, createdAt: 1600 } as RemoteMessage,
      { kind: 'turn_end', id: 'mloc-te', turnId: 1, stopReason: 'end_turn', durationMs: 2000, createdAt: 2000 } as RemoteMessage,
    ];
    const renderMode = (verbose: boolean): JSX.Element => {
      const items = buildRenderItems(finished, { turnActive: false, allowTaskRunFold: false });
      const ctx: StreamRenderContext = {
        hideUndo: true,
        busy: false,
        fold: foldDefaults(verbose ? 'verbose' : 'standard', 'mobile'),
      };
      return (
        <SessionIdContext.Provider value="m-locate-s1">
          {items.map((it) => (
            <RenderItemNode key={it.type === 'worked' ? `w-${it.key}` : it.type === 'tools' ? it.id : it.msg.id} it={it} ctx={ctx} />
          ))}
        </SessionIdContext.Provider>
      );
    };

    setJumpTarget('mloc-0', 'default', 'm-locate-s1');
    const mounted = await mount(renderMode(true));
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);

    // 即使 jumpTarget 尚未清空就切回标准档，也不得把详细档的定位错写成全局展开或强开 locateOpen
    await act(async () => {
      mounted.root.render(renderMode(false));
    });
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();
    act(() => {
      setJumpTarget(null);
    });

    // showAll 点开后又主动收起回 3 行 → 切详细档应正常展开且不播 DampedCollapse
    const live = await mount(
      <StreamFoldContext.Provider value={foldDefaults('standard', 'mobile')}>
        <SessionIdContext.Provider value="m-reclose-mode">
          <ActivityGroup group={group(tools)} holdOpen />
        </SessionIdContext.Provider>
      </StreamFoldContext.Provider>,
    );
    const btn = live.container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      live.root.render(
        <StreamFoldContext.Provider value={foldDefaults('verbose', 'mobile')}>
          <SessionIdContext.Provider value="m-reclose-mode">
            <ActivityGroup group={group(tools)} holdOpen={false} />
          </SessionIdContext.Provider>
        </StreamFoldContext.Provider>,
      );
    });
    expect(live.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(live.container.querySelector('.collapsible.open')).toBeTruthy();
  });

  it('复用同一 ActivityGroup 实例切 SessionIdContext 时不把前会话活动窗串成新会话的 DampedCollapse', async () => {
    const toolsA = [readTool('m-same-0', 'completed', 1000), readTool('m-same-1', 'in_progress', 1100)];
    const toolsB = [readTool('m-same-0', 'completed', 1000), readTool('m-same-1', 'completed', 1100)];
    const { container, root } = await mount(
      <SessionIdContext.Provider value="m-reuse-a">
        <ActivityGroup group={group(toolsA)} holdOpen />
      </SessionIdContext.Provider>,
    );
    expect(container.querySelector('[data-activity-mode]')).toBeTruthy();

    await act(async () => {
      root.render(
        <SessionIdContext.Provider value="m-reuse-b">
          <ActivityGroup group={group(toolsB)} holdOpen={false} />
        </SessionIdContext.Provider>,
      );
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeNull();
  });

  it('WorkflowCard 脱离父 SessionIdContext（如 WorkflowRailPill）时仍经 propSessionId 保留子代理抽屉展开现场', async () => {
    const wfMsg = {
      kind: 'tool_call',
      id: 'wf-rail-msg',
      turnId: 1,
      toolKind: 'other',
      toolName: 'workflow',
      title: 'Audit workflow',
      status: 'completed',
      createdAt: 1000,
      workflow: {
        name: 'Audit workflow',
        status: 'completed',
        phases: [
          {
            title: 'Phase 1',
            status: 'completed',
            agents: [{ id: 'ag-1', label: 'Reviewer', role: 'reviewer', state: 'done', hasTranscript: true }],
          },
        ],
      },
    } as unknown as ReadTool;
    const fetcher = async () => ({
      entries: [
        { seq: 1, kind: 'tool_call' as const, toolCallId: 'c1', toolKind: 'read' as const, toolName: 'read', text: 'wf-f1.ts', output: 'ok', ts: 1 },
        { seq: 2, kind: 'tool_call' as const, toolCallId: 'c2', toolKind: 'read' as const, toolName: 'read', text: 'wf-f2.ts', output: 'ok', ts: 2 },
        { seq: 3, kind: 'text' as const, text: '审查完毕', ts: 3 },
      ],
    });

    // 刻意不包 SessionIdContext.Provider，模拟 WorkflowRailPill 挂载于 TopRails 的场景
    const first = await mount(
      <WorkflowTranscriptFetcherContext.Provider value={fetcher}>
        <WorkflowCard msg={wfMsg} sessionId="m-wf-rail-sess" />
      </WorkflowTranscriptFetcherContext.Provider>,
    );
    // 展开卡头与阶段后点击成员 ⤢ 打开子代理抽屉（Sheet 以 portal 挂到 document.body）
    const openProcessBtn = (): HTMLButtonElement => {
      const btn = first.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
      if (btn) return btn;
      // 阶段折叠时先点卡头再点阶段行
      const cardBtn = first.container.querySelector<HTMLButtonElement>('button');
      act(() => { cardBtn?.click(); });
      let proc = first.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
      if (!proc) {
        const phaseBtn = [...first.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Phase 1'));
        act(() => { phaseBtn?.click(); });
        proc = first.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
      }
      if (!proc) throw new Error('workflow process button not found');
      return proc;
    };
    const procBtn = openProcessBtn();
    await act(async () => {
      procBtn.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Worked');
    expect(document.body.textContent).not.toContain('wf-f1.ts');

    // 在抽屉里展开 Worked for 与工具组
    clickButtonWithText(document.body, 'Worked');
    clickButtonWithText(document.body, 'Read 2 files');
    expect(document.body.textContent).toContain('wf-f1.ts');

    // 卸载后在另一棵不带 SessionIdContext 的 WorkflowCard 实例中重开同一成员抽屉：展开现场必须保留
    await unmountOne(first.root);
    const second = await mount(
      <WorkflowTranscriptFetcherContext.Provider value={fetcher}>
        <WorkflowCard msg={wfMsg} sessionId="m-wf-rail-sess" />
      </WorkflowTranscriptFetcherContext.Provider>,
    );
    let procBtn2 = second.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
    if (!procBtn2) {
      const cardBtn = second.container.querySelector<HTMLButtonElement>('button');
      act(() => { cardBtn?.click(); });
      procBtn2 = second.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
    }
    if (!procBtn2) {
      const phaseBtn = [...second.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Phase 1'));
      act(() => { phaseBtn?.click(); });
      procBtn2 = second.container.querySelector<HTMLButtonElement>('[data-ic="maximize"]')?.closest('button');
    }
    expect(procBtn2).toBeTruthy();
    await act(async () => {
      procBtn2!.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('wf-f1.ts');
  });

  it('legacyBatch 多成员 TaskCard 抽屉按成员隔离 taskId，不共享同一展开作用域', async () => {
    const batchMsg = {
      kind: 'tool_call',
      id: 'legacy-batch-1',
      turnId: 1,
      toolKind: 'other',
      toolName: 'task',
      title: 'Batch subagents',
      status: 'completed',
      createdAt: 1000,
      task: {
        subagent: { transcriptIds: ['member-a', 'member-b'] },
      },
    } as unknown as ReadTool;
    const fetcher = async (_msgId: string, agentId: string) => ({
      entries: [
        { seq: 1, kind: 'tool_call' as const, toolCallId: 'lb1', toolKind: 'read' as const, toolName: 'read', text: `${agentId}-file-1.ts`, output: 'ok', ts: 1 },
        { seq: 2, kind: 'tool_call' as const, toolCallId: 'lb2', toolKind: 'read' as const, toolName: 'read', text: `${agentId}-file-2.ts`, output: 'ok', ts: 2 },
        { seq: 3, kind: 'text' as const, text: `${agentId} done`, ts: 3 },
      ],
    });

    const { container } = await mount(
      <SessionIdContext.Provider value="m-legacy-sess">
        <WorkflowTranscriptFetcherContext.Provider value={fetcher}>
          <ToolStandalone msg={batchMsg} />
        </WorkflowTranscriptFetcherContext.Provider>
      </SessionIdContext.Provider>,
    );
    // 展开批量 TaskCard 看到成员列表并打开 member-a 抽屉
    const cardBtn = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      cardBtn.click();
    });
    const memberABtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.includes('member-a') && !b.textContent?.includes('member-b'),
    );
    const memberBBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.includes('member-b') && !b.textContent?.includes('member-a'),
    );
    expect(memberABtn).toBeTruthy();
    expect(memberBBtn).toBeTruthy();

    await act(async () => {
      memberABtn!.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('member-a done');
    clickButtonWithText(document.body, 'Worked');
    clickButtonWithText(document.body, 'Read 2 files');
    expect(document.body.textContent).toContain('member-a-file-1.ts');

    // 关闭 member-a 抽屉并切到 member-b：member-b 的 Worked for 与工具组不得被 member-a 串成展开
    const closeBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.querySelector('[data-ic="x"]'),
    );
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.click();
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      memberBBtn!.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('member-b done');
    expect(document.body.textContent).not.toContain('member-b-file-1.ts');

    // 切回 member-a：member-a 刚才展开的现场仍然保留
    const closeBtn2 = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.querySelector('[data-ic="x"]'),
    );
    await act(async () => {
      closeBtn2!.click();
      vi.advanceTimersByTime(300);
    });
    await act(async () => {
      memberABtn!.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('member-a-file-1.ts');
  });

  it('移动端运行中活动窗命中 jumpTarget 仅局部展开不写穿全局缓存，且详细档滞留信号切回标准档不误展开', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => readTool(`mjump-${i}`, 'completed', 1000 + i));
    const g = group(tools);
    const { container, root } = await mount(
      <StreamFoldContext.Provider value={foldDefaults('standard', 'mobile')}>
        <SessionIdContext.Provider value="m-jump-live">
          <ActivityGroup group={g} holdOpen />
        </SessionIdContext.Provider>
      </StreamFoldContext.Provider>,
    );
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');

    // 定位窗外首条：局部展开，但全局 streamExpansionStore 保持 null
    act(() => {
      setJumpTarget('mjump-0', 'default', 'm-jump-live');
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');
    expect(getStreamExpansion('m-jump-live', 'group', g.id)).toBeNull();

    // 定位清空后活动窗封口：走正常收拢（不锁死为永久展开）
    act(() => {
      setJumpTarget(null, 'default', 'm-jump-live');
    });
    await act(async () => {
      root.render(
        <StreamFoldContext.Provider value={foldDefaults('standard', 'mobile')}>
          <SessionIdContext.Provider value="m-jump-live">
            <ActivityGroup group={g} holdOpen={false} />
          </SessionIdContext.Provider>
        </StreamFoldContext.Provider>,
      );
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(container.querySelector('.collapsible.open')).toBeNull();

    // 详细档下命中 jumpTarget 且信号未清空前切回标准档：不得误触展开或写缓存
    const verboseLive = await mount(
      <StreamFoldContext.Provider value={foldDefaults('verbose', 'mobile')}>
        <SessionIdContext.Provider value="m-jump-verbose">
          <ActivityGroup group={g} holdOpen />
        </SessionIdContext.Provider>
      </StreamFoldContext.Provider>,
    );
    act(() => {
      setJumpTarget('mjump-0', 'default', 'm-jump-verbose');
    });
    await act(async () => {
      verboseLive.root.render(
        <StreamFoldContext.Provider value={foldDefaults('standard', 'mobile')}>
          <SessionIdContext.Provider value="m-jump-verbose">
            <ActivityGroup group={g} holdOpen />
          </SessionIdContext.Provider>
        </StreamFoldContext.Provider>,
      );
    });
    expect(verboseLive.container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');
    expect(getStreamExpansion('m-jump-verbose', 'group', g.id)).toBeNull();
    act(() => {
      setJumpTarget(null, 'default', 'm-jump-verbose');
    });
  });

  it('移动端定位临时展开合上不写 false 锁死详细档，切档往返不残留 locateOpen，且旧 false 被窗内思考覆盖', async () => {
    const tools = [readTool('mcl-1', 'completed', 1000), readTool('mcl-2', 'completed', 1100)];
    const finished: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 900 } as RemoteMessage,
      ...tools,
      { kind: 'text', id: 'mcl-txt', turnId: 1, text: '完成', streaming: false, createdAt: 1300 } as RemoteMessage,
      { kind: 'turn_end', id: 'mcl-te', turnId: 1, stopReason: 'end_turn', durationMs: 1000, createdAt: 1400 } as RemoteMessage,
    ];
    const renderMode = (verbose: boolean): JSX.Element => {
      const items = buildRenderItems(finished, { turnActive: false, allowTaskRunFold: false });
      const ctx: StreamRenderContext = {
        hideUndo: true,
        busy: false,
        fold: foldDefaults(verbose ? 'verbose' : 'standard', 'mobile'),
      };
      return (
        <SessionIdContext.Provider value="m-relocate-s1">
          {items.map((it) => (
            <RenderItemNode key={it.type === 'worked' ? `w-${it.key}` : it.type === 'tools' ? it.id : it.msg.id} it={it} ctx={ctx} />
          ))}
        </SessionIdContext.Provider>
      );
    };

    const mounted = await mount(renderMode(false));
    act(() => {
      setJumpTarget('mcl-1', 'default', 'm-relocate-s1');
    });
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    act(() => {
      setJumpTarget(null, 'default', 'm-relocate-s1');
    });

    // 合上定位临时展开项不写穿全局 false → 切详细档应正常展开，再切回标准档正常收起
    clickButtonWithText(mounted.container, 'Read 2 files');
    clickButtonWithText(mounted.container, 'Worked for');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();

    await act(async () => {
      mounted.root.render(renderMode(true));
    });
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      mounted.root.render(renderMode(false));
    });
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();

    // 未手动合上定位临时展开项时直接做「标准 → 详细 → 标准」往返：
    // 详细档接管展开并清空局部 locateOpen，切回标准档必须正常收起不残留
    act(() => {
      setJumpTarget('mcl-1', 'default', 'm-relocate-s1');
    });
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    act(() => {
      setJumpTarget(null, 'default', 'm-relocate-s1');
    });
    await act(async () => {
      mounted.root.render(renderMode(true));
    });
    expect(mounted.container.querySelectorAll('.collapsible.open').length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      mounted.root.render(renderMode(false));
    });
    expect(mounted.container.querySelector('.collapsible.open')).toBeNull();

    // 先手动合上摘要(false) → 迟到流式重开活动窗并展开思考 → 封口保持展开
    const th = thinking('mre-th', false, 'MOBILE REOPEN THINK', 1150);
    const settledGroup = group([readTool('mre-1', 'completed', 1000), readTool('mre-2', 'completed', 1100), th]);
    const reopen = await mount(
      <SessionIdContext.Provider value="m-reopen-think">
        <ActivityGroup group={settledGroup} holdOpen={false} />
      </SessionIdContext.Provider>,
    );
    clickButtonWithText(reopen.container, 'Read 2 files');
    clickButtonWithText(reopen.container, 'Read 2 files');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(reopen.container.querySelector('.collapsible.open')).toBeNull();

    const reopenedGroup = group([
      readTool('mre-1', 'completed', 1000),
      readTool('mre-2', 'completed', 1100),
      th,
      thinking('mre-th2', true, 'LATE STREAM', 1200),
    ]);
    await act(async () => {
      reopen.root.render(
        <SessionIdContext.Provider value="m-reopen-think">
          <ActivityGroup group={reopenedGroup} holdOpen />
        </SessionIdContext.Provider>,
      );
    });
    clickButtonWithText(reopen.container, 'Thought for 1s');
    expect(reopen.container.textContent).toContain('MOBILE REOPEN THINK');

    const sealedGroup = group([
      readTool('mre-1', 'completed', 1000),
      readTool('mre-2', 'completed', 1100),
      th,
      thinking('mre-th2', false, 'LATE STREAM', 1200),
    ]);
    await act(async () => {
      reopen.root.render(
        <SessionIdContext.Provider value="m-reopen-think">
          <ActivityGroup group={sealedGroup} holdOpen={false} />
        </SessionIdContext.Provider>,
      );
    });
    expect(reopen.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(reopen.container.querySelector('.collapsible.open')).toBeTruthy();
    expect(reopen.container.textContent).toContain('MOBILE REOPEN THINK');

    // summaryUserOpen=false 且组内保留已展开思考：迟到活动窗封口仍应走阻尼收拢，不硬切消失
    const dampedTh = thinking('mdamp-th', false, 'MOBILE DAMPED THINK', 1150);
    const dampedSettled = group([readTool('mdamp-1', 'completed', 1000), readTool('mdamp-2', 'completed', 1100), dampedTh]);
    const damped = await mount(
      <SessionIdContext.Provider value="m-damped-false">
        <ActivityGroup group={dampedSettled} holdOpen={false} />
      </SessionIdContext.Provider>,
    );
    clickButtonWithText(damped.container, 'Read 2 files');
    clickButtonWithText(damped.container, 'Thought for 1s');
    expect(damped.container.textContent).toContain('MOBILE DAMPED THINK');
    clickButtonWithText(damped.container, 'Read 2 files');
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(damped.container.querySelector('.collapsible.open')).toBeNull();

    await act(async () => {
      damped.root.render(
        <SessionIdContext.Provider value="m-damped-false">
          <ActivityGroup
            group={group([
              readTool('mdamp-1', 'completed', 1000),
              readTool('mdamp-2', 'completed', 1100),
              dampedTh,
              thinking('mdamp-th2', true, 'LATE', 1200),
            ])}
            holdOpen
          />
        </SessionIdContext.Provider>,
      );
    });
    await act(async () => {
      damped.root.render(
        <SessionIdContext.Provider value="m-damped-false">
          <ActivityGroup
            group={group([
              readTool('mdamp-1', 'completed', 1000),
              readTool('mdamp-2', 'completed', 1100),
              dampedTh,
              thinking('mdamp-th2', false, 'LATE', 1200),
            ])}
            holdOpen={false}
          />
        </SessionIdContext.Provider>,
      );
    });
    expect(damped.container.querySelector('[data-damped-collapse]')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(damped.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(damped.container.querySelector('.collapsible.open')).toBeNull();
  });
});
