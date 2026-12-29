// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RaceDistillEvent, RaceDistillJobSnapshot, RaceDistillStartRequest } from '@shared/raceDistill';
import {
  advanceDistillAnchor,
  extractUserPrefixForDistill,
  spliceDistilledSpec,
  useRaceDistillController,
  type RaceDistillControllerResult,
  type RaceDistillTransport,
} from './useRaceDistillController';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('advanceDistillAnchor（双段 Diff 锚点纯核）', () => {
  const baseSpec = '## 目标\n完成 A';

  it('前缀插入（含同字符 # 在 start 边界不滑移）、后缀追加、块内编辑、跨界失效', () => {
    const spliced = spliceDistilledSpec('前置', baseSpec, null, true, 'conversation', ['u1']);
    expect(spliced.anchor).toMatchObject({ start: 4, end: 4 + baseSpec.length, leadingSepLen: 2, editedInBlock: false });

    // 1a. 恰好在 start 边界插入普通文本 → 严格归属块外前缀，整体平移
    const atStart = spliced.nextPrompt.slice(0, spliced.anchor.start) + '补充：' + spliced.nextPrompt.slice(spliced.anchor.start);
    const shifted = advanceDistillAnchor(spliced.nextPrompt, atStart, spliced.anchor);
    expect(shifted).toMatchObject({ start: 7, end: 7 + baseSpec.length, editedInBlock: false });

    // 1b. 恰好在 `## 目标` 的 start 边界插入同字符 `#` → 纯前缀分支命中，绝不滑移进块内
    const sameCharAtStart = spliced.nextPrompt.slice(0, spliced.anchor.start) + '#' + spliced.nextPrompt.slice(spliced.anchor.start);
    const shiftedSameChar = advanceDistillAnchor(spliced.nextPrompt, sameCharAtStart, spliced.anchor);
    expect(shiftedSameChar).toMatchObject({ start: 5, end: 5 + baseSpec.length, editedInBlock: false });

    // 2. 恰好在 end 边界追加 → 严格归属块外后缀，锚点不变
    const atEnd = spliced.nextPrompt + '\n附言';
    const stayed = advanceDistillAnchor(spliced.nextPrompt, atEnd, spliced.anchor);
    expect(stayed).toEqual(spliced.anchor);

    // 3. 严格块内编辑（不触碰首尾边界）→ editedInBlock=true，仅调整 end
    const innerNext = spliced.nextPrompt.replace('完成', '实现并验证');
    const inner = advanceDistillAnchor(spliced.nextPrompt, innerNext, spliced.anchor);
    expect(inner?.editedInBlock).toBe(true);
    expect(inner?.start).toBe(spliced.anchor.start);
    expect(inner?.end).toBe(spliced.anchor.end + 3);

    // 4. 跨边界删除（替换块前分隔符与块首字符）→ 安全失效
    const crossed = spliced.nextPrompt.slice(0, spliced.anchor.start - 1) + 'X' + spliced.nextPrompt.slice(spliced.anchor.start + 1);
    expect(advanceDistillAnchor(spliced.nextPrompt, crossed, spliced.anchor)).toBeNull();

    // 5. 纯用户前缀不含系统插入块
    expect(extractUserPrefixForDistill(atEnd, stayed)).toBe('前置\n附言');
  });
});

describe('useRaceDistillController', () => {
  it('提炼写入自动收起原对话上下文并保留随行图轮次，支持手改确认与撤销恢复，按键不重发 distillGet', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    const startMock = vi.fn(async (_req: RaceDistillStartRequest) => ({ taskId: 't-1' }));
    const getMock = vi.fn(async (): Promise<RaceDistillJobSnapshot | null> => null);
    const subscribeMock = vi.fn((cb: (ev: RaceDistillEvent) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    });
    const transport: RaceDistillTransport = {
      start: startMock,
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: getMock,
      subscribe: subscribeMock,
    };

    let prompt = '我的前缀';
    let withCtx = true;
    let seedMode: 'conversation' | 'user-only' = 'conversation';
    let latest!: RaceDistillControllerResult;

    function Harness({ runId, hostId, open = true }: { runId: number; hostId: string; open?: boolean }) {
      latest = useRaceDistillController({
        open,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: runId,
        hasSourcePlan: false,
        prompt,
        // 故意传内联箭头函数验证 ref 化稳定性
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => JSON.stringify({ version: 1, mode: 'conversation', includedIds: ['u1', 'u2'] }),
        getWithContext: () => withCtx,
        getSeedMode: () => seedMode,
        getCheckedTurnIds: () => ['u1', 'u2'],
        setContextState: (s) => {
          withCtx = s.withContext;
          seedMode = s.seedMode;
        },
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    // 用户连续打字重渲染：绝不重发 distillGet 或重建订阅
    await act(async () => {
      latest.handlePromptChange('我的前缀1');
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    await act(async () => {
      latest.handlePromptChange('我的前缀12');
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    // 发起提炼并收到完成事件 → 自动收起 withContext=false 且保留 inheritedAttachmentTurnIds
    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    await act(async () => {
      for (const cb of listeners) {
        cb({
          hostSessionId: 'h1',
          taskId: 't-1',
          launchRunId: '1',
          mode: 'build_audit',
          status: 'done',
          snapshot: {
            taskId: 't-1',
            hostSessionId: 'h1',
            mode: 'build_audit',
            launchRunId: '1',
            status: 'done',
            spec: '## 目标\n完成 A\n\n## 待确认项\n- [ ] 端口？',
            startedAt: 1,
            endedAt: 2,
          },
          ts: 2,
        });
      }
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(withCtx).toBe(false);
    expect(latest.inheritedAttachmentTurnIds).toEqual(['u1', 'u2']);
    expect(latest.pendingConfirmCount).toBe(1);
    expect(latest.userAuthoredPrefix).toBe('我的前缀12');

    // 在提炼块内勾选 `- [x]` → 待确认归零，仍保留撤销能力；点重提炼先弹确认而不直接覆写
    await act(async () => {
      latest.handlePromptChange(prompt.replace('- [ ] 端口？', '- [x] 端口？'));
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(latest.pendingConfirmCount).toBe(0);
    expect(latest.editedInBlock).toBe(true);
    expect(latest.canUndo).toBe(true);

    await act(async () => {
      await latest.startDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(latest.confirmRedistillPending).toBe(true);
    expect(startMock).toHaveBeenCalledTimes(1);

    // 确认重提炼后携带 userEdits 与 previousDraft
    await act(async () => {
      await latest.startDistill({ confirmOverwrite: true });
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(startMock.mock.calls[1]![0]).toMatchObject({
      userPrefix: '我的前缀12',
      userEdits: '## 目标\n完成 A\n\n## 待确认项\n- [x] 端口？',
      previousDraft: '## 目标\n完成 A\n\n## 待确认项\n- [ ] 端口？',
    });

    // 撤销 → 干净还原主框、恢复 withContext=true 且清空 inheritedAttachmentTurnIds
    await act(async () => {
      latest.undoDistill();
      mountedRoot!.render(<Harness runId={1} hostId="h1" />);
    });
    expect(prompt).toBe('我的前缀12');
    expect(withCtx).toBe(true);
    expect(latest.inheritedAttachmentTurnIds).toBeUndefined();
  });

  it('切宿主彻底复位隔离；关重开可原地接续 running 且完成时因 runId 不同退化为 offer；IME 与 invalidateAnchor 生效', async () => {
    const listeners = new Set<(ev: RaceDistillEvent) => void>();
    const jobsByHost: Record<string, RaceDistillJobSnapshot | null> = {
      h1: {
        taskId: 't-run-1',
        hostSessionId: 'h1',
        mode: 'build_audit',
        launchRunId: '1',
        status: 'running',
        startedAt: 1,
      },
      h2: null,
    };
    const transport: RaceDistillTransport = {
      start: vi.fn(async () => ({ taskId: 't-new' })),
      cancel: vi.fn(async () => ({ cancelled: true })),
      get: vi.fn(async (hostId) => jobsByHost[hostId] ?? null),
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };

    let prompt = '重开后的新输入';
    let latest!: RaceDistillControllerResult;

    function Harness({ runId, hostId, open = true, resyncToken = 0 }: { runId: number; hostId: string; open?: boolean; resyncToken?: number }) {
      latest = useRaceDistillController({
        open,
        resyncToken,
        hostSessionId: hostId,
        mode: 'build_audit',
        launchRunId: runId,
        hasSourcePlan: false,
        prompt,
        onPromptChange: (next) => {
          prompt = next;
        },
        getContextRecipe: () => undefined,
        getWithContext: () => true,
        getSeedMode: () => 'conversation',
        transport,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    // 面板以新 runId=2 重开：即使 launchRunId 不同也能接续 h1 仍在跑的 running 状态
    await act(async () => {
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.status).toBe('running');
    expect(latest.snapshot?.taskId).toBe('t-run-1');

    // 在途任务跑完：因 launchRunId('1') !== '2'，不自动覆写主框，而是展示 pendingOffer
    await act(async () => {
      for (const cb of listeners) {
        cb({
          hostSessionId: 'h1',
          taskId: 't-run-1',
          launchRunId: '1',
          mode: 'build_audit',
          status: 'done',
          snapshot: {
            taskId: 't-run-1',
            hostSessionId: 'h1',
            mode: 'build_audit',
            launchRunId: '1',
            status: 'done',
            spec: '## 目标\n后台完成的结果',
            startedAt: 1,
            endedAt: 5,
          },
          ts: 5,
        });
      }
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(prompt).toBe('重开后的新输入');
    expect(latest.pendingOffer?.taskId).toBe('t-run-1');

    // 采用 offer 后切换到宿主 h2（无提炼记录）→ 状态完全清零，不残留 h1 的 done/anchor
    await act(async () => {
      latest.applyOffer();
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.status).toBe('done');
    expect(latest.anchorValid).toBe(true);

    // 验证 IME 组合延后与 invalidateAnchor
    await act(async () => {
      latest.onCompositionStart();
      latest.handlePromptChange(prompt + '拼音');
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    await act(async () => {
      latest.onCompositionEnd(prompt);
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.anchorValid).toBe(true);

    await act(async () => {
      latest.invalidateAnchor();
      mountedRoot!.render(<Harness runId={2} hostId="h1" />);
    });
    expect(latest.anchorValid).toBe(false);
    expect(latest.status).toBe('idle');

    // 切换到 h2：彻底清空
    await act(async () => {
      prompt = 'B宿主手写';
      mountedRoot!.render(<Harness runId={3} hostId="h2" />);
    });
    expect(latest.status).toBe('idle');
    expect(latest.snapshot).toBeNull();
    expect(latest.pendingOffer).toBeNull();
    expect(latest.canUndo).toBe(false);
  });
});
