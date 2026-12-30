/**
 * BuiltinBridgeModel 纯状态机单测（Step 2.5a，零 WS / HTTP / Electron 依赖）。
 *
 * 重点覆盖：
 * 1. Target diff 幂等去重与跨进程 target swap（先 settle 在途再 detachedFromTarget）
 * 2. 契约 772：`Page.bringToFront` 在 page 与 OOPIF 会话上均本地拦截 ack，绝不转发后端
 * 3. 契约 606：会话 detach / dispose 时自动通过 `CdpSessionLedger` 回滚 Fetch/CPU/Focus 等有状态域，
 *    且多连接共享 screencast 引用计数不误停对方推流
 * 4. OOPIF 子会话挂接、事件路由与父会话 drop 级联清理
 * 5. `Runtime.enable` 上下文缓存重放去重与错误白名单（绝不透传 err.message）
 */

import { describe, expect, it, vi } from 'vitest';

import { SecretContextRegistry } from '../infra/secretContextRegistry';
import {
  BuiltinBridgeModel,
  BuiltinBridgeSharedState,
  ERR_COMMAND_FAILED,
  ERR_CONTEXT_DESTROYED,
  ERR_TAINTED_BLOCKED,
  ERR_TARGET_CLOSED,
  filterTaintedCdpEvent,
  isTaintedBlockedCdpMethod,
  type BuiltinBridgeModelHost,
  type BuiltinBridgeTarget,
  type BuiltinOopifBridgeEvent,
  type BuiltinOopifTargetInfo,
  type CdpError,
} from './builtinBridgeModel';

function makeTarget(wc: number, url = 'https://a.example/', title = 'A'): BuiltinBridgeTarget {
  return {
    targetId: `frame-${wc}`,
    sessionId: 's1',
    webContentsId: wc,
    url,
    title,
    tabId: `tab-${wc}`,
    owner: 'agent',
    active: true,
  };
}

function makeHarness(initial: BuiltinBridgeTarget[] = []) {
  const shared = new BuiltinBridgeSharedState();
  let targets = [...initial];
  const forwarded: Array<{ wc: number; method: string; params: Record<string, unknown>; targetSessionId?: string }> = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const responses: Array<{ id: number; result?: Record<string, unknown>; error?: CdpError; sessionId?: string }> = [];
  const settled: Array<{ sessionId: string; message: string }> = [];
  const oopifListeners = new Map<number, Set<(ev: BuiltinOopifBridgeEvent) => void>>();
  let oopifs: BuiltinOopifTargetInfo[] = [];
  let contexts: Array<{ id: number; origin: string; name: string }> = [];
  let failMethod: { method: string; error: Error } | undefined;

  const host: BuiltinBridgeModelHost = {
    currentTargets: () => targets,
    markTargetsKnown: (list) => shared.markTargetsKnown(list),
    forward: vi.fn(async (wc, method, params, targetSessionId) => {
      forwarded.push({ wc, method, params, targetSessionId });
      if (failMethod && failMethod.method === method) throw failMethod.error;
      return { ok: true };
    }),
    subscribe: vi.fn(() => () => undefined),
    executionContexts: () => contexts,
    listOopifTargets: () => oopifs,
    subscribeOopif: vi.fn((wc, cb) => {
      let set = oopifListeners.get(wc);
      if (!set) oopifListeners.set(wc, (set = new Set()));
      set.add(cb);
      return () => { set?.delete(cb); };
    }),
    capture: vi.fn(async () => 'YWJj'),
    userAgent: () => 'TestUA/1.0',
    markScreencastActive: (wc, k) => shared.markScreencastActive(wc, k),
    releaseScreencastAndCheckHeld: (wc, k) => shared.releaseScreencastAndCheckHeld(wc, k),
    hasActiveScreencast: (wc) => shared.hasActiveScreencast(wc),
    clearScreencastsForWc: (wc) => shared.clearScreencastsForWc(wc),
    clearScreencastKey: (k) => shared.clearScreencastKey(k),
  };

  let accepting = true;
  let sendable = true;
  const transport = {
    isAccepting: () => accepting,
    isSendable: () => sendable,
    send: (payload: Record<string, unknown>) => { sentFrames.push(payload); },
    respond: (id: number, result?: Record<string, unknown>, error?: CdpError, sessionId?: string) => {
      responses.push({ id, result, error, sessionId });
    },
    settleSession: (sessionId: string, message: string) => {
      settled.push({ sessionId, message });
    },
  };

  const model = new BuiltinBridgeModel(1, host, transport);
  return {
    shared,
    model,
    host,
    forwarded,
    sentFrames,
    responses,
    settled,
    setTargets: (next: BuiltinBridgeTarget[]) => { targets = next; },
    setOopifs: (next: BuiltinOopifTargetInfo[]) => { oopifs = next; },
    setContexts: (next: Array<{ id: number; origin: string; name: string }>) => { contexts = next; },
    setFailMethod: (m?: { method: string; error: Error }) => { failMethod = m; },
    emitOopif: (wc: number, ev: BuiltinOopifBridgeEvent) => {
      for (const cb of oopifListeners.get(wc) ?? []) cb(ev);
    },
    closeTransport: () => { accepting = false; sendable = false; },
  };
}

describe('BuiltinBridgeModel 纯状态机（Step 2.5a）', () => {
  it('契约 772：page 与 OOPIF 会话的 Page.bringToFront 均拦截 ack，绝不转发到底层 debugger', async () => {
    const t = makeTarget(10);
    const h = makeHarness([t]);
    h.setOopifs([{ sessionId: 'child-1', targetId: 'iframe-1', type: 'iframe', url: 'https://sub.example/', title: 'sub' }]);

    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;
    expect(pageSes).toBeTruthy();

    await h.model.dispatchCommand(2, 'Page.bringToFront', {}, pageSes);
    expect(h.forwarded.some((f) => f.method === 'Page.bringToFront')).toBe(false);
    expect(h.responses.find((r) => r.id === 2)).toEqual({ id: 2, result: {}, error: undefined, sessionId: pageSes });

    // 开启 OOPIF auto-attach 并向 iframe 子会话发 Page.bringToFront
    await h.model.dispatchCommand(3, 'Target.setAutoAttach', { autoAttach: true }, pageSes);
    const attachEvt = h.sentFrames.find(
      (f) => f.method === 'Target.attachedToTarget' && f.sessionId === pageSes,
    );
    const oopifSes = (attachEvt?.params as { sessionId?: string } | undefined)?.sessionId!;
    expect(oopifSes).toBeTruthy();

    await h.model.dispatchCommand(4, 'Page.bringToFront', {}, oopifSes);
    expect(h.forwarded.some((f) => f.method === 'Page.bringToFront')).toBe(false);
    expect(h.responses.find((r) => r.id === 4)).toEqual({ id: 4, result: {}, error: undefined, sessionId: oopifSes });
  });

  it('契约 606：会话主动 detach 与 dispose 触发 CdpSessionLedger 回滚，且共享 screencast 计数不误停他连接', async () => {
    const t = makeTarget(20);
    const h = makeHarness([t]);
    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;

    // 另一连接持有同一 wc 的 screencast
    h.shared.markScreencastActive(20, '2:cs-other');

    await h.model.dispatchCommand(2, 'Fetch.enable', {}, pageSes);
    await h.model.dispatchCommand(3, 'Emulation.setCPUThrottlingRate', { rate: 4 }, pageSes);
    await h.model.dispatchCommand(4, 'Page.startScreencast', {}, pageSes);

    // 主动 detach 必须回滚 Fetch.disable 与 CPU rate=1，但不应下发 Page.stopScreencast（因另一连接仍持有）
    await h.model.dispatchCommand(5, 'Target.detachFromTarget', { sessionId: pageSes });
    await vi.waitFor(() => {
      const methods = h.forwarded.map((f) => f.method);
      expect(methods).toContain('Fetch.disable');
      expect(methods).toContain('Emulation.setCPUThrottlingRate');
    });
    expect(h.forwarded.some((f) => f.method === 'Page.stopScreencast')).toBe(false);
    expect(h.shared.hasActiveScreencast(20)).toBe(true);
  });

  it('目标移除先结算在途再发 detachedFromTarget，且级联清理 OOPIF 子会话', async () => {
    const t = makeTarget(30);
    const h = makeHarness([t]);
    h.setOopifs([{ sessionId: 'child-30', targetId: 'iframe-30', type: 'iframe', url: 'https://sub.example/', title: 'sub' }]);

    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;
    await h.model.dispatchCommand(2, 'Target.setAutoAttach', { autoAttach: true }, pageSes);
    expect(h.model.sessionCount()).toBe(2);

    h.setTargets([]);
    const diff = h.shared.diffTargets([]);
    h.model.onTargets(diff.added, diff.removed, diff.infoChanged);

    expect(h.model.sessionCount()).toBe(0);
    expect(h.settled.some((s) => s.sessionId === pageSes && s.message === ERR_TARGET_CLOSED)).toBe(true);
    expect(
      h.sentFrames.some(
        (f) => f.method === 'Target.detachedFromTarget' && (f.params as { targetId?: string }).targetId === t.targetId,
      ),
    ).toBe(true);
  });

  it('Runtime.enable 有缓存上下文时跳过破坏性 disable 且去重重放；后端错误走白名单不泄漏原文', async () => {
    const t = makeTarget(40);
    const h = makeHarness([t]);
    h.setContexts([{ id: 7, origin: 'https://a.example', name: '' }]);

    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;

    await h.model.dispatchCommand(2, 'Runtime.enable', {}, pageSes);
    expect(h.forwarded.some((f) => f.method === 'Runtime.disable')).toBe(false);
    const ctxEvents = h.sentFrames.filter((f) => f.method === 'Runtime.executionContextCreated');
    expect(ctxEvents).toHaveLength(1);

    // 后端敏感错误绝不透传
    h.setFailMethod({ method: 'DOM.getDocument', error: new Error('secret /home/user/token=abc123') });
    await h.model.dispatchCommand(3, 'DOM.getDocument', {}, pageSes);
    const errResp = h.responses.find((r) => r.id === 3);
    expect(errResp?.error?.message).toBe(ERR_COMMAND_FAILED);

    // 导航上下文销毁归类为固定协议常量
    h.setFailMethod({ method: 'Runtime.evaluate', error: new Error('Execution context was destroyed. url=https://secret/?t=1') });
    await h.model.dispatchCommand(4, 'Runtime.evaluate', { expression: '1' }, pageSes);
    expect(h.responses.find((r) => r.id === 4)?.error?.message).toBe(ERR_CONTEXT_DESTROYED);

    // 重复 Runtime.enable 去重：已发过的 ExecutionContext 不得重复发射
    await h.model.dispatchCommand(5, 'Runtime.enable', {}, pageSes);
    expect(h.sentFrames.filter((f) => f.method === 'Runtime.executionContextCreated')).toHaveLength(1);
  });

  it('Wave 2 回归：目标跨进程替换先 settle 旧在途再发 detach/attach；dispose 触发全账本回滚（含 Focus/CPU/Fetch）；模型源码零 Electron 传递依赖', async () => {
    const tOld = makeTarget(50);
    const h = makeHarness([tOld]);
    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const oldSes = h.model.autoAttachedSessionId(tOld.targetId)!;

    // 1) target swap：构造真实在途 pending 命令，断言统一事件严格顺序 [settle → detachedFromTarget → attachedToTarget]，且迟到 resolve 绝不补发成功响应
    const timeline: string[] = [];
    let resolveInFlight!: (val: unknown) => void;
    const origForward = h.model['host'].forward.bind(h.model['host']);
    h.model['host'].forward = async (wcId, method, params, childSessionId) => {
      if (wcId === 50 && method === 'Runtime.evaluate') {
        return new Promise((r) => { resolveInFlight = r; });
      }
      return origForward(wcId, method, params, childSessionId);
    };
    const origSettle = h.model['transport'].settleSession.bind(h.model['transport']);
    h.model['transport'].settleSession = (sid, msg) => {
      timeline.push(`settle:${sid}`);
      origSettle(sid, msg);
    };
    const origSend = h.model['transport'].send.bind(h.model['transport']);
    h.model['transport'].send = (frame) => {
      if (frame.method === 'Target.detachedFromTarget' || frame.method === 'Target.attachedToTarget') {
        timeline.push(`${frame.method}:${String((frame.params as { targetId?: string; targetInfo?: { targetId?: string } })?.targetId ?? (frame.params as { targetInfo?: { targetId?: string } })?.targetInfo?.targetId ?? '')}`);
      }
      origSend(frame);
    };

    const inFlightCmd = h.model.dispatchCommand(99, 'Runtime.evaluate', { expression: '1+1' }, oldSes);
    await vi.waitFor(() => expect(resolveInFlight).toBeDefined());

    const tNew = makeTarget(51);
    h.setTargets([tNew]);
    const diff = h.shared.diffTargets([tNew]);
    h.model.onTargets(diff.added, diff.removed, diff.infoChanged);

    expect(timeline).toEqual([
      `settle:${oldSes}`,
      `Target.detachedFromTarget:${tOld.targetId}`,
      `Target.attachedToTarget:${tNew.targetId}`,
    ]);
    // 迟到 resolve 不得在旧会话已 detach 后再补发成功响应
    const respBefore = h.responses.filter((r) => r.id === 99).length;
    resolveInFlight({ result: { value: 2 } });
    await inFlightCmd;
    expect(h.responses.filter((r) => r.id === 99 && r.result !== undefined)).toHaveLength(respBefore);
    const newSes = h.model.autoAttachedSessionId(tNew.targetId);
    expect(newSes).toBeTruthy();

    // 2) 直接 dispose：对活跃会话登记的 Fetch / CPU / Focus 全部回滚
    await h.model.dispatchCommand(10, 'Fetch.enable', {}, newSes!);
    await h.model.dispatchCommand(11, 'Emulation.setCPUThrottlingRate', { rate: 3 }, newSes!);
    await h.model.dispatchCommand(12, 'Emulation.setFocusEmulationEnabled', { enabled: true }, newSes!);
    h.forwarded.length = 0;
    h.model.dispose();
    await vi.waitFor(() => {
      const methods = h.forwarded.map((f) => f.method);
      expect(methods).toContain('Fetch.disable');
      expect(methods).toContain('Emulation.setCPUThrottlingRate');
      expect(methods).toContain('Emulation.setFocusEmulationEnabled');
    });
    expect(h.model.sessionCount()).toBe(0);

    // 3) 纯度静态检查：builtinBridgeModel.ts 零静态导入 log/logger 或 electron
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./builtinBridgeModel.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"]\.\.\/log\/logger['"]/);
    expect(src).not.toMatch(/from\s+['"]electron['"]/);
  });
});

describe('BuiltinBridgeModel · Wave 4 Step 4.1b Channel F 污点门控', () => {
  function makeTaintHarness(
    initial: BuiltinBridgeTarget[],
    opts: { diagnosticTcp?: boolean } = {},
  ) {
    const registry = new SecretContextRegistry();
    const shared = new BuiltinBridgeSharedState();
    let targets = [...initial];
    const forwarded: Array<{ wc: number; method: string; params: Record<string, unknown>; targetSessionId?: string }> = [];
    const sentFrames: Array<Record<string, unknown>> = [];
    const responses: Array<{ id: number; result?: Record<string, unknown>; error?: CdpError; sessionId?: string }> = [];
    const settled: Array<{ sessionId: string; message: string }> = [];
    const cdpListeners = new Map<number, Set<(method: string, params: unknown) => void>>();
    const oopifListeners = new Map<number, Set<(ev: BuiltinOopifBridgeEvent) => void>>();
    let oopifs: BuiltinOopifTargetInfo[] = [];
    let holdMethod: string | undefined;
    let releaseHeld: ((v: unknown) => void) | undefined;

    const host: BuiltinBridgeModelHost = {
      currentTargets: () => targets,
      markTargetsKnown: (list) => shared.markTargetsKnown(list),
      forward: vi.fn(async (wc, method, params, targetSessionId) => {
        forwarded.push({ wc, method, params, targetSessionId });
        if (holdMethod === method) {
          return new Promise((resolve) => {
            releaseHeld = resolve;
          });
        }
        return { ok: true };
      }),
      subscribe: vi.fn((wc, cb) => {
        let set = cdpListeners.get(wc);
        if (!set) cdpListeners.set(wc, (set = new Set()));
        set.add(cb);
        return () => { set?.delete(cb); };
      }),
      executionContexts: () => [],
      listOopifTargets: () => oopifs,
      subscribeOopif: vi.fn((wc, cb) => {
        let set = oopifListeners.get(wc);
        if (!set) oopifListeners.set(wc, (set = new Set()));
        set.add(cb);
        return () => { set?.delete(cb); };
      }),
      capture: vi.fn(async () => 'YWJj'),
      userAgent: () => 'TestUA/1.0',
      markScreencastActive: (wc, k) => shared.markScreencastActive(wc, k),
      releaseScreencastAndCheckHeld: (wc, k) => shared.releaseScreencastAndCheckHeld(wc, k),
      hasActiveScreencast: (wc) => shared.hasActiveScreencast(wc),
      clearScreencastsForWc: (wc) => shared.clearScreencastsForWc(wc),
      clearScreencastKey: (k) => shared.clearScreencastKey(k),
    };

    const transport = {
      isAccepting: () => true,
      isSendable: () => true,
      send: (payload: Record<string, unknown>) => { sentFrames.push(payload); },
      respond: (id: number, result?: Record<string, unknown>, error?: CdpError, sessionId?: string) => {
        responses.push({ id, result, error, sessionId });
      },
      settleSession: (sessionId: string, message: string) => {
        settled.push({ sessionId, message });
      },
    };

    const model = new BuiltinBridgeModel(2, host, transport, {
      secretRegistry: registry,
      diagnosticTcp: opts.diagnosticTcp,
    });
    return {
      registry,
      model,
      host,
      forwarded,
      sentFrames,
      responses,
      settled,
      setTargets: (next: BuiltinBridgeTarget[]) => { targets = next; },
      setOopifs: (next: BuiltinOopifTargetInfo[]) => { oopifs = next; },
      setHoldMethod: (m?: string) => { holdMethod = m; releaseHeld = undefined; },
      releaseHeld: (v: unknown) => releaseHeld?.(v),
      emitCdp: (wc: number, method: string, params: unknown) => {
        for (const cb of cdpListeners.get(wc) ?? []) cb(method, params);
      },
    };
  }

  it('in-process 污点目标阻断全量观测/查询 CDP 命令（不写状态账本）、脱敏 targetInfo 并压制出站事件与弹窗正文', async () => {
    const t: BuiltinBridgeTarget = {
      ...makeTarget(60, 'https://secret.example/login?tok=1', 'Secret Title'),
      secretContextId: 'builtin:iso-agent-e:s1:1',
    };
    const h = makeTaintHarness([t]);
    h.setOopifs([
      {
        sessionId: 'child-60',
        targetId: 'iframe-60',
        type: 'iframe',
        url: 'https://iframe.secret.example/',
        title: 'Secret Iframe',
        secretContextId: 'builtin:iso-agent-e:s1:1',
      },
    ]);

    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;
    h.registry.markTainted('builtin:iso-agent-e:s1:1', { sessionId: 's1', origin: 'https://secret.example', reason: 'secret-fill' });

    // 被阻断的方法矩阵覆盖关键观测/截图/搜索/跟踪/存储/网络/无障碍原语（盲态所需的 Input.*/Page.navigate/Runtime.* 在进程内由上层盲态闸门控制，诊断 TCP 全拒）
    for (const m of [
      'DOM.getOuterHTML',
      'DOM.performSearch',
      'DOM.getSearchResults',
      'Page.captureScreenshot',
      'Page.getResourceContent',
      'Page.startScreencast',
      'Page.printToPDF',
      'Accessibility.getFullAXTree',
      'Network.getResponseBody',
      'Network.getCookies',
      'Storage.getCookies',
      'Fetch.enable',
      'Fetch.getResponseBody',
      'Tracing.start',
      'Debugger.enable',
      'Debugger.getScriptSource',
      'Profiler.start',
      'HeapProfiler.takeHeapSnapshot',
    ]) {
      expect(isTaintedBlockedCdpMethod(m)).toBe(true);
    }

    h.forwarded.length = 0;
    await h.model.dispatchCommand(2, 'DOM.getOuterHTML', { nodeId: 1 }, pageSes);
    await h.model.dispatchCommand(3, 'DOM.performSearch', { query: 'secret' }, pageSes);
    await h.model.dispatchCommand(4, 'Page.captureScreenshot', {}, pageSes);
    await h.model.dispatchCommand(5, 'Fetch.enable', {}, pageSes);
    expect(h.forwarded).toHaveLength(0);
    expect(h.host.capture).not.toHaveBeenCalled();
    for (const id of [2, 3, 4, 5]) {
      expect(h.responses.find((r) => r.id === id)?.error?.message).toBe(ERR_TAINTED_BLOCKED);
    }

    // Fetch.enable 被阻断后不得写入 stateLedger：dispose 不得发 Fetch.disable
    // 先检查 Target.getTargetInfo 脱敏（url/title 均置空）
    await h.model.dispatchCommand(6, 'Target.getTargetInfo', {}, pageSes);
    const infoResp = h.responses.find((r) => r.id === 6)?.result as { targetInfo?: { url: string; title: string } };
    expect(infoResp?.targetInfo?.url).toBe('');
    expect(infoResp?.targetInfo?.title).toBe('');

    // 出站观测事件全部压制；弹窗事件保留结构但清空 message/defaultPrompt/url
    h.sentFrames.length = 0;
    h.emitCdp(60, 'Runtime.consoleAPICalled', { args: [{ value: 'SUPERSECRET' }] });
    h.emitCdp(60, 'Network.responseReceivedExtraInfo', { headers: { 'set-cookie': 'sid=SECRET' } });
    h.emitCdp(60, 'Page.screencastFrame', { data: 'base64' });
    h.emitCdp(60, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Enter secret token',
      defaultPrompt: 'SUPERSECRET',
      url: 'https://secret.example',
    });
    expect(h.sentFrames).toHaveLength(1);
    expect(h.sentFrames[0]?.method).toBe('Page.javascriptDialogOpening');
    expect(h.sentFrames[0]?.params).toMatchObject({
      type: 'prompt',
      message: '',
      defaultPrompt: '',
      url: '',
    });

    h.model.dispose();
    expect(h.forwarded.some((f) => f.method === 'Fetch.disable')).toBe(false);
  });

  it('在途 CDP 命令遭遇并发 taint→releaseContext 仍被 taintedGeneration 双检拦截（in-process 观测命令 + diagnosticTcp Runtime.evaluate），绝不吐回明文', async () => {
    // 1) in-process：在途 Network.getResponseBody 遭遇 taint→releaseContext
    const t: BuiltinBridgeTarget = {
      ...makeTarget(61),
      secretContextId: 'builtin:iso-agent-e:s1:2',
    };
    const h = makeTaintHarness([t]);
    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;

    h.setHoldMethod('Network.getResponseBody');
    const pending = h.model.dispatchCommand(2, 'Network.getResponseBody', { requestId: 'r1' }, pageSes);
    await vi.waitFor(() => expect(h.forwarded.some((f) => f.method === 'Network.getResponseBody')).toBe(true));

    h.registry.markTainted('builtin:iso-agent-e:s1:2', { sessionId: 's1', origin: 'https://a.example', reason: 'secret-fill' });
    h.registry.releaseContext('builtin:iso-agent-e:s1:2');

    h.releaseHeld({ body: 'LEAKED_SECRET', base64Encoded: false });
    await pending;

    const resp = h.responses.find((r) => r.id === 2);
    expect(resp?.result).toBeUndefined();
    expect(resp?.error?.message).toBe(ERR_TAINTED_BLOCKED);

    // 2) diagnosticTcp：在途 Runtime.evaluate 遭遇 taint→releaseContext
    const tDiag: BuiltinBridgeTarget = {
      ...makeTarget(63),
      secretContextId: 'builtin:iso-agent-e:s1:4',
    };
    const hd = makeTaintHarness([tDiag], { diagnosticTcp: true });
    await hd.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const diagSes = hd.model.autoAttachedSessionId(tDiag.targetId)!;

    hd.setHoldMethod('Runtime.evaluate');
    const pendingDiag = hd.model.dispatchCommand(2, 'Runtime.evaluate', { expression: 'document.cookie' }, diagSes);
    await vi.waitFor(() => expect(hd.forwarded.some((f) => f.method === 'Runtime.evaluate')).toBe(true));

    hd.registry.markTainted('builtin:iso-agent-e:s1:4', { sessionId: 's1', origin: 'https://a.example', reason: 'secret-fill' });
    hd.registry.releaseContext('builtin:iso-agent-e:s1:4');

    hd.releaseHeld({ result: { value: 'LEAKED_DIAG_SECRET' } });
    await pendingDiag;

    const respDiag = hd.responses.find((r) => r.id === 2);
    expect(respDiag?.result).toBeUndefined();
    expect(respDiag?.error?.message).toBe(ERR_TAINTED_BLOCKED);
  });

  it('diagnosticTcp 模式下对 tainted 目标与 OOPIF 严格 fail-closed（隐藏目标、拒绝全部命令、taint 即刻 detach）', async () => {
    const t: BuiltinBridgeTarget = {
      ...makeTarget(62),
      secretContextId: 'builtin:iso-agent-e:s1:3',
    };
    const h = makeTaintHarness([t], { diagnosticTcp: true });
    await h.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const pageSes = h.model.autoAttachedSessionId(t.targetId)!;
    expect(pageSes).toBeTruthy();

    // 标污后立即可见：旧会话立即 settle + detachedFromTarget，且 getTargets 不再暴露
    h.registry.markTainted('builtin:iso-agent-e:s1:3', { sessionId: 's1', origin: 'https://a.example', reason: 'secret-fill' });
    h.model.onContextTainted('builtin:iso-agent-e:s1:3');

    expect(h.settled.some((s) => s.sessionId === pageSes && s.message === ERR_TAINTED_BLOCKED)).toBe(true);
    expect(
      h.sentFrames.some(
        (f) => f.method === 'Target.detachedFromTarget' && (f.params as { sessionId?: string }).sessionId === pageSes,
      ),
    ).toBe(true);

    await h.model.dispatchCommand(2, 'Target.getTargets', {});
    const targetsResp = h.responses.find((r) => r.id === 2)?.result as { targetInfos?: unknown[] };
    expect(targetsResp?.targetInfos).toEqual([]);

    // 尝试手动 attach 已被标污的目标亦必须拒绝
    await h.model.dispatchCommand(3, 'Target.attachToTarget', { targetId: t.targetId, flatten: true });
    expect(h.responses.find((r) => r.id === 3)?.error?.message).toBe(ERR_TAINTED_BLOCKED);
  });

  it('Runtime.enable 跨 taint 代次：diagnosticTcp 必须丢弃并拒包，进程内盲态放行但对 executionContextCreated.origin 脱敏', async () => {
    const filtered = filterTaintedCdpEvent('Runtime.executionContextCreated', {
      context: { id: 1, origin: 'https://secret.corp', name: '__playwright_utility', auxData: { isDefault: true } },
    });
    expect(filtered.drop).toBe(false);
    if (!filtered.drop) {
      expect((filtered.params as { context: { origin: string; name: string } }).context.origin).toBe('');
      expect((filtered.params as { context: { origin: string; name: string } }).context.name).toBe('__playwright_utility');
    }

    const tDiag: BuiltinBridgeTarget = { ...makeTarget(64), secretContextId: 'builtin:iso-agent-e:s1:5' };
    const hd = makeTaintHarness([tDiag], { diagnosticTcp: true });
    await hd.model.dispatchCommand(1, 'Target.setAutoAttach', { autoAttach: true });
    const diagSes = hd.model.autoAttachedSessionId(tDiag.targetId)!;
    hd.setHoldMethod('Runtime.enable');
    const pending = hd.model.dispatchCommand(2, 'Runtime.enable', {}, diagSes);
    await vi.waitFor(() => expect(hd.forwarded.some((f) => f.method === 'Runtime.enable')).toBe(true));
    hd.registry.markTainted('builtin:iso-agent-e:s1:5', { sessionId: 's1', origin: 'https://a.example', reason: 'secret-fill' });
    hd.releaseHeld({});
    await pending;
    expect(hd.responses.find((r) => r.id === 2)?.error?.message).toBe(ERR_TAINTED_BLOCKED);
  });

  it('Round-2 A-P3-9：DOMSnapshot.* 纳入 tainted 阻断列表，且 diagnosticTcp onContextTainted 级联清理页签与 OOPIF 时绝不重复发射 Target.detachedFromTarget', async () => {
    expect(isTaintedBlockedCdpMethod('DOMSnapshot.captureSnapshot')).toBe(true);
    expect(isTaintedBlockedCdpMethod('DOMSnapshot.getSnapshot')).toBe(true);

    const ctxId = 'builtin:iso-agent-e:s1:99';
    const t: BuiltinBridgeTarget = { ...makeTarget(65), secretContextId: ctxId };
    const h = makeTaintHarness([t], { diagnosticTcp: true });
    h.setOopifs([
      {
        sessionId: 'child-65',
        targetId: 'iframe-65',
        type: 'iframe',
        url: 'https://sub.example/frame',
        title: 'Sub',
        secretContextId: ctxId,
      },
    ]);

    await h.model.dispatchCommand(1, 'Target.attachToTarget', { targetId: t.targetId, flatten: true });
    const pageSes = (h.responses.find((r) => r.id === 1)?.result as { sessionId?: string } | undefined)?.sessionId!;
    expect(pageSes).toBeTruthy();
    await h.model.dispatchCommand(2, 'Target.setAutoAttach', { autoAttach: true }, pageSes);
    const oopifAttach = h.sentFrames.find(
      (f) => f.method === 'Target.attachedToTarget' && f.sessionId === pageSes,
    );
    const oopifSes = (oopifAttach?.params as { sessionId?: string } | undefined)?.sessionId!;
    expect(oopifSes).toBeTruthy();

    h.sentFrames.length = 0;
    h.settled.length = 0;
    h.registry.markTainted(ctxId, { sessionId: 's1', origin: 'https://a.example', reason: 'secret-fill' });
    h.model.onContextTainted(ctxId);

    // 父会话 detach 级联清理子 OOPIF 会话后，不得在已死父会话上对子 OOPIF 补发多余/陈旧的 detachedFromTarget
    const detachFrames = h.sentFrames.filter((f) => f.method === 'Target.detachedFromTarget');
    expect(detachFrames).toHaveLength(1);
    expect((detachFrames[0]?.params as { sessionId?: string } | undefined)?.sessionId).toBe(pageSes);
    expect(h.settled.some((s) => s.sessionId === pageSes && s.message === ERR_TAINTED_BLOCKED)).toBe(true);
    expect(h.settled.some((s) => s.sessionId === oopifSes && s.message === ERR_TAINTED_BLOCKED)).toBe(true);
    expect(h.model.sessionCount()).toBe(0);
  });
});
