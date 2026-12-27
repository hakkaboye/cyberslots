/**
 * @vitest-environment jsdom
 *
 * 手机端 RpcClient 的跨端同步通道回归：
 * - `attachRpcSync` / `readRpcSync` 把响应级 sync 元数据挂在 Promise 上供拉取方读取；
 * - `readClientResumeEpoch` 暴露 auth/ping 捕获的宿主 epoch，并在 clear/reset 后失效；
 * - `device.revoked` 必须清 token/deviceId 并通知 onRevoked 监听器；
 * - 业务推送与 auth `replayed` 恢复事件都必须把第 3 个 `sync` 参数原样透传。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import { RpcClient, attachRpcSync, readClientResumeEpoch, readRpcSync } from './client';

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {}
}

interface WireFrame {
  v?: number;
  relay?: boolean;
  rpc?: {
    jsonrpc?: string;
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
    sync?: unknown;
  };
}

const live = (): FakeWS => FakeWS.instances[FakeWS.instances.length - 1]!;
const parse = (raw: string): WireFrame => JSON.parse(raw) as WireFrame;
const frames = (ws: FakeWS): WireFrame[] => ws.sent.map(parse);

function lastFrame(ws: FakeWS, method: string): WireFrame {
  const matches = frames(ws).filter((frame) => frame.rpc?.method === method);
  expect(matches.length, `${method} frame`).toBeGreaterThan(0);
  return matches[matches.length - 1]!;
}

function respond(ws: FakeWS, id: number, result: unknown, sync?: RemoteSyncEnvelopeMeta): void {
  ws.onmessage!({
    data: JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', id, result, ...(sync ? { sync } : {}) },
    }),
  });
}

function respondError(ws: FakeWS, id: number, code: number, message: string): void {
  ws.onmessage!({
    data: JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', id, error: { code, message } },
    }),
  });
}

function push(ws: FakeWS, method: string, params: unknown, sync?: RemoteSyncEnvelopeMeta): void {
  ws.onmessage!({
    data: JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', method, params, ...(sync ? { sync } : {}) },
    }),
  });
}

function pushRelay(ws: FakeWS, method: string, params: unknown): void {
  ws.onmessage!({ data: JSON.stringify({ v: 1, relay: true, rpc: { method, params } }) });
}

const clients: RpcClient[] = [];

function makeClient(token = 'device-token-1'): RpcClient {
  const client = new RpcClient();
  client.configure('wss://relay.example.com/ws', 'host-1', token, 'device-1');
  clients.push(client);
  client.connect();
  return client;
}

function sync(over: Partial<RemoteSyncEnvelopeMeta> = {}): RemoteSyncEnvelopeMeta {
  return { lane: 'approvals', producerEpoch: 'epoch-1', revision: 1, key: 's1\nr1', ...over };
}

beforeEach(() => {
  FakeWS.instances = [];
  vi.stubGlobal('WebSocket', FakeWS);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
  vi.unstubAllGlobals();
});

describe('attachRpcSync / readRpcSync', () => {
  it('把 sync 元数据挂到同一 Promise 上；无 sync 时不写、未知 Promise 读 undefined', async () => {
    const promise = Promise.resolve(1);
    expect(readRpcSync(promise)).toBeUndefined();

    const meta = sync({ revision: 7 });
    expect(attachRpcSync(promise, meta)).toBe(promise);
    expect(readRpcSync(promise)).toBe(meta);
    await expect(promise).resolves.toBe(1);

    const withoutSync = Promise.resolve(2);
    expect(attachRpcSync(withoutSync, undefined)).toBe(withoutSync);
    expect(readRpcSync(withoutSync)).toBeUndefined();
    await expect(withoutSync).resolves.toBe(2);

    expect(readRpcSync(Promise.resolve(3))).toBeUndefined();
  });

  it('call 的响应级 sync 也能经 readRpcSync 读取（与 pull 侧同一通道）', async () => {
    const client = makeClient();
    const ws = live();
    const promise = client.call('settings.get');
    const request = lastFrame(ws, 'settings.get');
    const meta = sync({ lane: 'settings', key: '*', revision: 9, authoritative: true });

    respond(ws, request.rpc!.id!, { language: 'zh' }, meta);

    await expect(promise).resolves.toEqual({ language: 'zh' });
    expect(readRpcSync(promise)).toEqual(meta);
  });
});

describe('readClientResumeEpoch', () => {
  it('ping 回包携带 hostEpoch/seq 时捕获 epoch；非法形状不污染，resetResumeCursor 清除', async () => {
    const client = makeClient();
    const ws = live();
    expect(readClientResumeEpoch(client)).toBeUndefined();

    const ping = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-1', seq: 7 });
    await ping;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    const malformed = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-2', seq: -1 });
    await malformed;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    client.resetResumeCursor();
    expect(readClientResumeEpoch(client)).toBeUndefined();
  });
});

describe('device.revoked', () => {
  it('清空 token/deviceId、通知 onRevoked，且不再走业务事件通道；退订后不再通知', () => {
    const client = makeClient();
    const ws = live();
    const revoked = vi.fn();
    const events = vi.fn();
    const off = client.onRevoked(revoked);
    client.onEvent(events);

    push(ws, 'device.revoked', {});
    expect(client.token).toBe('');
    expect(client.deviceId).toBe('');
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(events).not.toHaveBeenCalled();

    off();
    push(ws, 'device.revoked', {});
    expect(revoked).toHaveBeenCalledTimes(1);
  });
});

describe('handleMessage · sync 透传', () => {
  it('实时业务事件把 rpc.sync 作为第 3 个参数转发；无 sync 时为 undefined', () => {
    const client = makeClient();
    const ws = live();
    const events = vi.fn();
    client.onEvent(events);

    const meta = sync({ lane: 'approvals', revision: 4, key: 's1\nr1' });
    push(ws, 'approval.new', { sessionId: 's1', requestId: 'r1' }, meta);
    expect(events).toHaveBeenLastCalledWith(
      'approval.new',
      { sessionId: 's1', requestId: 'r1' },
      meta,
    );

    push(ws, 'session.turnEnded', { sessionId: 's1', turnId: 3 });
    expect(events).toHaveBeenLastCalledWith(
      'session.turnEnded',
      { sessionId: 's1', turnId: 3 },
      undefined,
    );
  });

  it('auth replayed 的恢复事件逐条透传 sync，并更新 resume epoch/ready 状态', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    expect(client.state).toBe('connecting');

    // 先经 ping 捕获可恢复游标。
    const ping = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-1', seq: 3 });
    await ping;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    // 注入允许 1-RTT 恢复的判据，并用 relay 控制帧触发重新 auth。
    client.setCanResume(() => true);
    client.token = 'device-token-1';
    const events = vi.fn();
    const refresh = vi.fn();
    client.onEvent(events);
    client.onRefresh(refresh);

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const authRequest = lastFrame(ws, 'auth');
    expect(authRequest.rpc!.params).toMatchObject({
      token: 'device-token-1',
      type: 'device',
      resume: { hostEpoch: 'epoch-1', seq: 3 },
    });

    const replaySync = sync({
      lane: 'approvals',
      producerEpoch: 'epoch-2',
      revision: 9,
      key: 's1\nr1',
    });
    respond(ws, authRequest.rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-1',
      appVersion: '1.0.0',
      resume: {
        status: 'replayed',
        hostEpoch: 'epoch-2',
        seq: 5,
        events: [
          {
            method: 'approval.new',
            params: { sessionId: 's1', requestId: 'r1' },
            sync: replaySync,
          },
        ],
      },
    });

    await actMicrotasks();

    expect(readClientResumeEpoch(client)).toBe('epoch-2');
    expect(client.state).toBe('ready');
    expect(events).toHaveBeenCalledWith(
      'approval.new',
      { sessionId: 's1', requestId: 'r1' },
      replaySync,
    );
    // replayed 分支不触发全量刷新。
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('auth · 主机信息', () => {
  it('每次 auth 成功都把主机名/版本/构建时间/构建来源推给 onHostInfo；旧桌面缺省字段不伪造', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';
    const hostInfo = vi.fn();
    client.onHostInfo(hostInfo);

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-1',
      appVersion: '1.3.3',
      buildAt: '2026-12-25T07:24:22.000Z',
      channel: 'release',
    });
    await actMicrotasks();
    expect(hostInfo).toHaveBeenLastCalledWith({
      hostName: 'host-1',
      appVersion: '1.3.3',
      buildAt: '2026-12-25T07:24:22.000Z',
      channel: 'release',
    });

    // 桌面升级 / 换主机后重认证：不必重新配对即可拿到新版本。
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-2',
      appVersion: '1.3.4',
      buildAt: '2026-12-26T01:00:00.000Z',
      channel: 'local',
    });
    await actMicrotasks();
    expect(hostInfo).toHaveBeenLastCalledWith({
      hostName: 'host-2',
      appVersion: '1.3.4',
      buildAt: '2026-12-26T01:00:00.000Z',
      channel: 'local',
    });

    // 旧桌面不下发 buildAt / channel；非法通道值同样不伪造（宁可少一个徽标，绝不猜）。
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-3',
      appVersion: '1.3.2',
      buildAt: '99',
      channel: 'beta',
    });
    await actMicrotasks();
    // buildAt 非 ISO（Date.parse('99') 会误解析成 1999 年）与非法 channel 一并丢弃，绝不伪造。
    expect(hostInfo).toHaveBeenLastCalledWith({ hostName: 'host-3', appVersion: '1.3.2' });
    expect(hostInfo).toHaveBeenCalledTimes(3);
  });

  it('配对/迁移成功（pairWithAuthToken）也立即广播归一化主机信息，不等下一次重连', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    const hostInfo = vi.fn();
    client.onHostInfo(hostInfo);

    const pending = client.pairWithInvite('inv-1', 'MyPhone');
    const req = lastFrame(ws, 'auth');
    expect(req.rpc!.params).toMatchObject({ token: 'inv-1', type: 'invite' });
    respond(ws, req.rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-pair',
      deviceToken: 'secret-new-token',
      deviceName: 'MyPhone',
      hostName: 'pair-host',
      appVersion: '1.3.3',
      buildAt: 'not-a-date',
      channel: 'beta',
      resume: { status: 'stale', hostEpoch: 'e', seq: 0 },
    });
    const res = await pending;
    expect(res.deviceToken).toBe('secret-new-token');
    expect(hostInfo).toHaveBeenCalledTimes(1);
    expect(hostInfo).toHaveBeenLastCalledWith({ hostName: 'pair-host', appVersion: '1.3.3' });
  });

  it('作废的慢 auth 响应（authGeneration 已递增）不得覆盖新主机信息', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';
    const hostInfo = vi.fn();
    client.onHostInfo(hostInfo);

    // 第一次 peerConnected 发出 auth（gen=1），尚未回包就再来一次 peerConnected（gen=2 作废 gen=1）。
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const firstReq = lastFrame(ws, 'auth');
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const secondReq = lastFrame(ws, 'auth');
    expect(secondReq.rpc!.id).not.toBe(firstReq.rpc!.id);

    respond(ws, firstReq.rpc!.id!, {
      ok: true, protocolVersion: 1, deviceId: 'd1', deviceName: 'B', hostName: 'stale-host', appVersion: '1.0.0',
    });
    respond(ws, secondReq.rpc!.id!, {
      ok: true, protocolVersion: 1, deviceId: 'd1', deviceName: 'B', hostName: 'fresh-host', appVersion: '1.3.3',
    });
    await actMicrotasks();

    expect(hostInfo).toHaveBeenCalledTimes(1);
    expect(hostInfo).toHaveBeenLastCalledWith({ hostName: 'fresh-host', appVersion: '1.3.3' });
  });

  it('退订后不再收到主机信息', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';
    const hostInfo = vi.fn();
    const off = client.onHostInfo(hostInfo);
    off();

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-1',
      appVersion: '1.3.3',
    });
    await actMicrotasks();
    expect(hostInfo).not.toHaveBeenCalled();
  });

  it('迟到订阅者立即回放最近一次已认证主机信息（堵住冷启动首帧 effect 晚于 auth 的时序洞）；clearToken 后不再回放', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';

    // 首次 auth 在任何订阅者挂载前完成（模拟 App passive effect 尚未执行）。
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'early-host',
      appVersion: '1.3.3',
      buildAt: '2026-12-25T07:24:22.000Z',
      channel: 'release',
    });
    await actMicrotasks();

    const late = vi.fn();
    client.onHostInfo(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith({
      hostName: 'early-host',
      appVersion: '1.3.3',
      buildAt: '2026-12-25T07:24:22.000Z',
      channel: 'release',
    });

    // 解绑 / 切主机 / 撤销（clearToken）后，缓存必须清空：新订阅者不得拿到旧主机信息。
    client.clearToken();
    const afterClear = vi.fn();
    client.onHostInfo(afterClear);
    expect(afterClear).not.toHaveBeenCalled();
  });

  it('auth 在途时设备被撤销（device.revoked）：晚到的 auth ok 不得写回 hostInfo / 置 ready（authGeneration 作废）', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';
    const hostInfo = vi.fn();
    client.onHostInfo(hostInfo);

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const authReq = lastFrame(ws, 'auth');

    // 认证回包尚未到，设备被桌面撤销：client 清 token + 通知 revoked。
    push(ws, 'device.revoked', {});
    expect(client.token).toBe('');

    // 随后旧 auth ok 帧才到（同一 socket 上已排队）：必须被作废，不得复活 ready / hostInfo。
    respond(ws, authReq.rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'revoked-host',
      appVersion: '1.3.3',
    });
    await actMicrotasks();

    expect(client.token).toBe('');
    expect(client.state).not.toBe('ready');
    expect(hostInfo).not.toHaveBeenCalled();
  });

  it('已作废旧 auth 的 4001 错误不得清掉新一轮 auth 的 token / 触发 revoked', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';
    const revoked = vi.fn();
    client.onRevoked(revoked);
    const hostInfo = vi.fn();
    client.onHostInfo(hostInfo);

    // 第一轮 peerConnected 发出 auth（gen=1），未回包即再来一轮（gen=2 作废 gen=1）。
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const firstReq = lastFrame(ws, 'auth');
    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const secondReq = lastFrame(ws, 'auth');
    expect(secondReq.rpc!.id).not.toBe(firstReq.rpc!.id);

    // 旧 auth 迟到的 4001 不得把新 auth 的 token 清空或触发 revoked。
    respondError(ws, firstReq.rpc!.id!, 4001, 'invalid_token');
    await actMicrotasks();
    expect(revoked).not.toHaveBeenCalled();
    expect(client.token).toBe('device-token-1');

    // 新 auth 正常回包 → ready + 主机信息。
    respond(ws, secondReq.rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'fresh-host',
      appVersion: '1.3.3',
    });
    await actMicrotasks();
    expect(client.state).toBe('ready');
    expect(hostInfo).toHaveBeenLastCalledWith({ hostName: 'fresh-host', appVersion: '1.3.3' });
  });

  it('configure 切到不同 hostId 时清空 lastHostInfo 回放缓存（不向新主机回放旧主机信息）', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    client.token = 'device-token-1';

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    respond(ws, lastFrame(ws, 'auth').rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-A',
      appVersion: '1.3.3',
    });
    await actMicrotasks();
    const early = vi.fn();
    client.onHostInfo(early);
    expect(early).toHaveBeenCalledTimes(1); // 验证已有缓存能被回放
    expect(early).toHaveBeenCalledWith({ hostName: 'host-A', appVersion: '1.3.3' });

    // 换主机配置（即使调用方未先 clearToken，也绝不能再回放旧主机的信息）。
    client.configure('wss://relay2.example.com/ws', 'host-B', 'device-token-2', 'device-2');
    const late = vi.fn();
    client.onHostInfo(late);
    expect(late).not.toHaveBeenCalled();
  });
});

async function actMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}
