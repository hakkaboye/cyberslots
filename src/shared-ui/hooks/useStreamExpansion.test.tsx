// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearStreamExpansion,
  forgetStreamExpansionForSession,
  getStreamExpansion,
  listStreamExpansionSessionIds,
  resolveWorkedExpansionId,
  setStreamExpansion,
  StreamExpansionScopeContext,
  subagentExpansionScopeKey,
  useStreamExpansion,
  useStreamExpansionScope,
  useThinkingOverrides,
} from './useStreamExpansion';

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
  clearStreamExpansion();
});

describe('useStreamExpansion', () => {
  it('按作用域跨卸载保留 true / false 与清除(null)，且不同会话与子代理作用域互不串态', async () => {
    let toggleA: ((v: boolean | null) => void) | null = null;
    function Probe({ scope, id }: { scope: string; id: string }): JSX.Element {
      const [open, setOpen] = useStreamExpansion(scope, 'group', id);
      toggleA = setOpen;
      return <div data-open={String(open)} />;
    }

    const first = await mount(<Probe scope="s1" id="tools-1" />);
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');

    await act(async () => {
      toggleA?.(true);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');

    // 卸载再重新挂载同会话同组：保留展开现场
    await unmountOne(first.root);
    const remount = await mount(<Probe scope="s1" id="tools-1" />);
    expect(remount.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');

    // 显式收起（false）也会跨卸载保留（用于详细过程档记住用户手动折叠）
    await act(async () => {
      toggleA?.(false);
    });
    await unmountOne(remount.root);
    const remountFalse = await mount(<Probe scope="s1" id="tools-1" />);
    expect(remountFalse.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('false');

    // 写回 null 清除覆盖，恢复跟随档位默认
    await act(async () => {
      toggleA?.(null);
    });
    expect(remountFalse.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    expect(getStreamExpansion('s1', 'group', 'tools-1')).toBeNull();

    // 不同会话 / 子代理作用域互不串态
    act(() => {
      setStreamExpansion('s1', 'group', 'tools-1', true);
    });
    const otherSession = await mount(<Probe scope="s2" id="tools-1" />);
    expect(otherSession.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    const subKey = subagentExpansionScopeKey('s1', 'task-1');
    const subProbe = await mount(<Probe scope={subKey} id="tools-1" />);
    expect(subProbe.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
  });

  it('空作用域降级为组件局部态，卸载、换 itemId/kind 或经非空作用域往返后不串态', async () => {
    let setOpenRef: ((v: boolean | null) => void) | null = null;
    function LocalProbe({ scope, kind, id }: { scope: string; kind: 'group' | 'thinking' | 'worked'; id: string }): JSX.Element {
      const [open, setOpen] = useStreamExpansion(scope, kind, id);
      setOpenRef = setOpen;
      return <div data-open={String(open)} />;
    }

    const first = await mount(<LocalProbe scope="" kind="group" id="tools-1" />);
    await act(async () => {
      setOpenRef?.(true);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');

    // 同一实例更换 itemId 后再切回 tools-1：旧局部态已被清空，不得复活 true
    await act(async () => {
      first.root.render(<LocalProbe scope="" kind="group" id="tools-2" />);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    await act(async () => {
      first.root.render(<LocalProbe scope="" kind="group" id="tools-1" />);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');

    // 重新展开 tools-1 后更换 kind：不得把 group 的局部态串给 worked
    await act(async () => {
      setOpenRef?.(true);
    });
    await act(async () => {
      first.root.render(<LocalProbe scope="" kind="worked" id="tools-1" />);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');

    // 经非空作用域往返 '' → 's1' → ''：旧局部态必须清空不复活
    await act(async () => {
      first.root.render(<LocalProbe scope="" kind="group" id="tools-1" />);
    });
    await act(async () => {
      setOpenRef?.(true);
    });
    await act(async () => {
      first.root.render(<LocalProbe scope="s1" kind="group" id="tools-1" />);
    });
    await act(async () => {
      first.root.render(<LocalProbe scope="" kind="group" id="tools-1" />);
    });
    expect(first.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');

    await unmountOne(first.root);

    const second = await mount(<LocalProbe scope="" kind="group" id="tools-1" />);
    expect(second.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
  });

  it('StreamExpansionScopeContext 覆盖为空串时屏蔽父 sessionId，防止未命名子代理串到父会话', async () => {
    function ScopeProbe(): JSX.Element {
      const resolved = useStreamExpansionScope('parent-session');
      return <div data-scope={resolved} />;
    }

    const inherited = await mount(<ScopeProbe />);
    expect(inherited.container.querySelector('[data-scope]')?.getAttribute('data-scope')).toBe('parent-session');

    const isolated = await mount(
      <StreamExpansionScopeContext.Provider value="">
        <ScopeProbe />
      </StreamExpansionScopeContext.Provider>,
    );
    expect(isolated.container.querySelector('[data-scope]')?.getAttribute('data-scope')).toBe('');
  });

  it('useThinkingOverrides 按组内思考 ID 精确订阅、跨卸载保留、空作用域隔离且对重复/原型键名安全', async () => {
    let renders = 0;
    let setThink: ((id: string, open: boolean) => void) | null = null;
    function ThinkProbe({ scope, ids }: { scope: string; ids: string[] }): JSX.Element {
      renders += 1;
      const [overrides, setOverride] = useThinkingOverrides(scope, ids);
      setThink = setOverride;
      return <div data-json={JSON.stringify(overrides)} />;
    }

    // 含重复 ID 与原型属性名：不得触发 useSyncExternalStore 无限重渲染（React #185）
    const mounted = await mount(<ThinkProbe scope="s1" ids={['th1', 'th1', 'toString', '__proto__', 'th2']} />);
    expect(mounted.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{}');
    const rendersAfterMount = renders;

    // 无关思考 ID 变更不触发本组重渲染
    await act(async () => {
      setStreamExpansion('s1', 'thinking', 'th-other', true);
    });
    expect(renders).toBe(rendersAfterMount);

    // 重复 ID 命中缓存时快照仍保持稳定，不陷入死循环
    await act(async () => {
      setThink?.('th1', true);
      setThink?.('toString', true);
      setThink?.('__proto__', false);
    });
    expect(mounted.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe(
      '{"th1":true,"toString":true,"__proto__":false}',
    );
    expect(renders - rendersAfterMount).toBeLessThanOrEqual(4);

    // 组内新到思考条目不丢失旧条目展开态
    await act(async () => {
      mounted.root.render(<ThinkProbe scope="s1" ids={['th1', 'th2', 'th3']} />);
    });
    expect(mounted.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{"th1":true}');

    // 真卸载再重新挂载：展开态仍保留
    await unmountOne(mounted.root);
    const remounted = await mount(<ThinkProbe scope="s1" ids={['th1', 'th2', 'th3']} />);
    expect(remounted.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{"th1":true}');

    // 空作用域降级为局部态，不读也不污染全局缓存；不在当前 ids 列表的键自动过滤，经非空作用域往返后清零
    const local = await mount(<ThinkProbe scope="" ids={['th1', 'th2']} />);
    expect(local.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{}');
    await act(async () => {
      setThink?.('th2', true);
    });
    expect(local.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{"th2":true}');
    expect(getStreamExpansion('', 'thinking', 'th2')).toBeNull();
    await act(async () => {
      local.root.render(<ThinkProbe scope="" ids={['th3']} />);
    });
    expect(local.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{}');
    await act(async () => {
      local.root.render(<ThinkProbe scope="s1" ids={['th2']} />);
    });
    await act(async () => {
      local.root.render(<ThinkProbe scope="" ids={['th2']} />);
    });
    expect(local.container.querySelector('[data-json]')?.getAttribute('data-json')).toBe('{}');
  });

  it('超过 2000 条 LRU 上限时淘汰最冷项、热点刷新免淘汰，并实时通知活跃订阅者', async () => {
    function SubProbe({ scope, id }: { scope: string; id: string }): JSX.Element {
      const [open] = useStreamExpansion(scope, 'group', id);
      return <div data-open={String(open)} />;
    }

    // 先写入 g-hot（队首第 1 位）再写入 g-0（第 2 位）：
    // 若无 LRU 热点刷新（退化成纯 FIFO），写满 2001 条时会淘汰第 1 位 g-hot 而保留 g-0。
    setStreamExpansion('s-hot', 'group', 'g-hot', true);
    setStreamExpansion('s-cold', 'group', 'g-0', true);
    const coldView = await mount(<SubProbe scope="s-cold" id="g-0" />);
    const hotView = await mount(<SubProbe scope="s-hot" id="g-hot" />);
    expect(coldView.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');
    expect(hotView.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');

    // 先写入 1998 条（总计 2000 尚未淘汰），刷新队首 g-hot 移到队尾，再写入 1 条触发淘汰现队首 g-0
    await act(async () => {
      for (let i = 1; i <= 1998; i += 1) {
        setStreamExpansion('s-fill', 'group', `g-${i}`, true);
      }
      setStreamExpansion('s-hot', 'group', 'g-hot', true);
      setStreamExpansion('s-fill', 'group', 'g-1999', true);
    });

    expect(getStreamExpansion('s-cold', 'group', 'g-0')).toBeNull();
    expect(coldView.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    expect(getStreamExpansion('s-hot', 'group', 'g-hot')).toBe(true);
    expect(hotView.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');
  });

  it('forgetStreamExpansionForSession 清理目标会话及旗下子代理，并通知订阅者且不波及兄弟会话', async () => {
    function Probe({ scope, id }: { scope: string; id: string }): JSX.Element {
      const [open] = useStreamExpansion(scope, 'worked', id);
      return <div data-open={String(open)} />;
    }

    const subA = subagentExpansionScopeKey('sess-a', 'task-1');
    setStreamExpansion('sess-a', 'worked', 'turn:m1', true);
    setStreamExpansion(subA, 'worked', 'turn:st-5', true);
    setStreamExpansion('sess-a-sibling', 'worked', 'turn:m1', true);

    expect(listStreamExpansionSessionIds().sort()).toEqual(['sess-a', 'sess-a-sibling']);

    const viewMain = await mount(<Probe scope="sess-a" id="turn:m1" />);
    const viewSub = await mount(<Probe scope={subA} id="turn:st-5" />);
    const viewSib = await mount(<Probe scope="sess-a-sibling" id="turn:m1" />);

    await act(async () => {
      forgetStreamExpansionForSession('sess-a');
    });

    expect(viewMain.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    expect(viewSub.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('null');
    expect(viewSib.container.querySelector('[data-open]')?.getAttribute('data-open')).toBe('true');
    expect(listStreamExpansionSessionIds()).toEqual(['sess-a-sibling']);
  });

  it('resolveWorkedExpansionId 优先取 turn_end 稳定 anchorId（抗切片偏移与异步卡并入），外层任务链沿用 task-* 唯一键', () => {
    expect(resolveWorkedExpansionId('1#0', undefined, 'm-last-1', 'te-1')).toBe('turn-end:te-1');
    expect(resolveWorkedExpansionId('1#1', undefined, 'm-last-2', 'te-1')).toBe('turn-end:te-1');
    expect(resolveWorkedExpansionId('1#0', undefined, 'm-last')).toBe('turn:m-last');
    expect(resolveWorkedExpansionId('1#1', undefined, 'm-last')).toBe('turn:m-last');
    expect(resolveWorkedExpansionId('task-te-9', 3, 'm-last', 'te-9')).toBe('task-te-9');
    expect(resolveWorkedExpansionId('1#0', undefined, undefined)).toBe('1#0');
  });
});
