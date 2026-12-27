import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CustomAcpProfileStore, type SafeStoragePort } from '../../config/customAcpProfileStore';
import { ACP_CUSTOM_WIRE_DECODER } from './acpWireDecoder';
import { CustomAcpAdapter } from './CustomAcpAdapter';
import { probeCustomAcpProfile } from './probeCustomAcp';

function createMockSafeStorage(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('bad ciphertext');
      return s.slice(4);
    },
  };
}

/**
 * 写入一个真实可执行的 Node mock ACP v1 CLI 脚本：
 * 通过环境变量 `MOCK_ACP_MODE` 控制各类协议行为（正常流式 / 权限审批 / 取消 / 恢复失败 / 鉴权报错 / 版本不匹配 / 噪声明文）。
 */
function writeMockAcpCli(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-cli.mjs');
  const script = `
import readline from 'node:readline';

const mode = process.env.MOCK_ACP_MODE || 'standard';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextSess = 1;
let turnCounter = 0;
let pendingPrompt = null;
let permSeq = 1;
const permResolvers = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

if (mode === 'banner-noise') {
  process.stdout.write('MockCLI v0.1 warming up... (non-JSON stdout banner)\\n');
}

if (mode === 'auth-error') {
  process.stderr.write('Auth failed for token=' + (process.env.MOCK_SECRET_TOKEN || 'none') + '\\n');
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  // 响应客户端回传的 permission 结果
  if (msg.id !== undefined && !msg.method && permResolvers.has(String(msg.id))) {
    const resolve = permResolvers.get(String(msg.id));
    permResolvers.delete(String(msg.id));
    resolve(msg.result);
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    if (mode === 'bad-version') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: 99, agentInfo: { name: 'FutureCLI', version: '9.0' } } });
      return;
    }
    const loadSession = mode === 'load-ok' || mode === 'load-partial-fail';
    const imageCap = mode === 'image-cap';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'MockAcpCLI', version: '1.2.3' },
        agentCapabilities: {
          loadSession,
          promptCapabilities: { image: imageCap },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    if (mode === 'auth-error') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'Authentication required (secret=' + (process.env.MOCK_SECRET_TOKEN || '') + ')' },
      });
      return;
    }
    const sid = 'mock-sess-' + (nextSess++);
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }

  if (method === 'session/load') {
    const sid = params?.sessionId || 'loaded-sess';
    if (mode === 'load-partial-fail') {
      // 模拟降级前吐出部分回放内容再报错（验证 P1-4 竞态定时器清理）
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAY_NOISE' } },
        },
      });
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: 'Session not found' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_HISTORY' } },
      },
    });
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }

  if (method === 'session/cancel') {
    if (pendingPrompt) {
      const p = pendingPrompt;
      pendingPrompt = null;
      // 模拟取消后的尾帧（应被 post-cancel 抑制）
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE_AFTER_CANCEL' } },
        },
      });
      send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    turnCounter += 1;
    const sid = params?.sessionId || 'mock-sess-1';
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    const textJoined = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
    const hasImageBlock = blocks.some((b) => b.type === 'image');

    if (mode === 'cancel-turn' && turnCounter === 1) {
      pendingPrompt = { id, sessionId: sid };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STARTED_TURN_1' } },
        },
      });
      return;
    }

    if (mode === 'perm-allow-once' || mode === 'perm-allow-always' || mode === 'perm-readonly') {
      const reqId = 'perm-req-' + (permSeq++);
      const options =
        mode === 'perm-allow-once'
          ? [
              { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
            ]
          : [
              { optionId: 'opt-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
            ];
      const outcomePromise = new Promise((resolve) => {
        permResolvers.set(reqId, resolve);
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-perm-1', title: 'Run shell command', kind: 'execute' },
          options,
        },
      });
      const res = await outcomePromise;
      const summary = JSON.stringify(res?.outcome ?? {});
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM_RESULT:' + summary } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    // 标准流式：thinking + tool_call(new file diff & rawOutput) + agent_message_chunk
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-step-' + turnCounter } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-' + turnCounter,
          title: 'Write hello.txt',
          kind: 'edit',
          status: 'in_progress',
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-' + turnCounter,
          status: 'completed',
          content: [{ type: 'diff', path: 'hello.txt', oldText: '', newText: 'hello world' }],
          rawOutput: { output: 'wrote 11 bytes' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'ECHO[' + turnCounter + '|img=' + hasImageBlock + ']:' + textJoined,
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

describe('Custom ACP v1 适配栈（纯解码器 + 探针 + 真实子进程 E2E）', () => {
  let rootDir: string;
  let mockScript: string;
  let store: CustomAcpProfileStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cyberslots-acp-e2e-'));
    mockScript = writeMockAcpCli(rootDir);
    store = new CustomAcpProfileStore({
      dataDir: () => rootDir,
      safeStorage: createMockSafeStorage(),
    });
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  async function registerProfile(
    label: string,
    mode: string,
    extra?: { envPatch?: Record<string, string>; systemPrompt?: string },
  ): Promise<string> {
    const snap = await store.upsert({
      label,
      command: process.execPath,
      args: [mockScript],
      envPatch: { set: { MOCK_ACP_MODE: mode, ...(extra?.envPatch ?? {}) } },
      systemPrompt: extra?.systemPrompt,
      enabled: true,
    });
    return snap.profiles[snap.profiles.length - 1]!.id;
  }

  it('纯解码器 ACP_CUSTOM_WIRE_DECODER：解码文本/思考/diff（含新建与删除）/rawOutput 并显式上报未知帧', () => {
    const res1 = ACP_CUSTOM_WIRE_DECODER(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-del',
            status: 'completed',
            content: [{ type: 'diff', path: 'old.ts', oldText: 'bye', newText: '' }],
            rawOutput: 'deleted ok',
          },
        },
      },
      {},
    );
    expect(res1.issues).toEqual([]);
    expect(res1.intents).toHaveLength(1);
    const frame = res1.intents[0]!;
    expect(frame.kind).toBe('tool.upsert');

    const resUnknown = ACP_CUSTOM_WIRE_DECODER(
      {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'vendor_custom_event', foo: 1 } },
      },
      {},
    );
    expect(resUnknown.issues.length).toBeGreaterThan(0);
    expect(resUnknown.issues[0]?.kind).toBe('unknown');
  });

  it('双模式探针：handshake / session / -32000 鉴权脱敏 / 协议版本不兼容', async () => {
    const okId = await registerProfile('ProbeOk', 'standard');
    const hs = await probeCustomAcpProfile(okId, 'handshake', { store, cwd: rootDir });
    expect(hs.status).toBe('initialized');
    expect(hs.protocolVersion).toBe(1);
    expect(hs.agentName).toBe('MockAcpCLI');

    const sess = await probeCustomAcpProfile(okId, 'session', { store, cwd: rootDir });
    expect(sess.status).toBe('session-ready');

    const authId = await registerProfile('ProbeAuth', 'auth-error', {
      envPatch: { MOCK_SECRET_TOKEN: 'SECRET-TOKEN-XYZZY-99' },
    });
    const authRes = await probeCustomAcpProfile(authId, 'session', { store, cwd: rootDir });
    expect(authRes.status).toBe('auth-required');
    expect(authRes.error ?? '').not.toContain('SECRET-TOKEN-XYZZY-99');
    expect(authRes.stderrSummary ?? '').not.toContain('SECRET-TOKEN-XYZZY-99');

    const badVerId = await registerProfile('ProbeBadVer', 'bad-version');
    const badVer = await probeCustomAcpProfile(badVerId, 'handshake', { store, cwd: rootDir });
    expect(badVer.status).toBe('unsupported');
  }, 60_000);

  it('真实子进程 E2E：忽略非 JSON stdout 噪声明文、多轮流式、工具卡 diff/rawOutput 与首轮 systemPrompt', async () => {
    const profileId = await registerProfile('BannerStream', 'banner-noise', {
      systemPrompt: '[SYS_RULES]',
    });
    const events: EngineEvent[] = [];
    const adapter = new CustomAcpAdapter(
      {
        profileId,
        cwd: rootDir,
        store,
        permissionMode: 'default',
        replayQuietMs: { initialQuietMs: 20, activeQuietMs: 40, maxSettleMs: 80 },
      },
      (ev) => events.push(ev),
    );
    try {
      const { engineSessionId } = await adapter.start();
      expect(engineSessionId).toBe('mock-sess-1');

      await adapter.prompt('hello turn 1');
      const turn1Text = events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn1Text).toContain('[SYS_RULES]');
      expect(turn1Text).toContain('hello turn 1');
      expect(events.some((e) => e.type === 'thinking.delta' && e.text.includes('thinking-step-1'))).toBe(true);
      expect(events.some((e) => e.type === 'tool.upsert' && e.status === 'completed')).toBe(true);
      expect(events.some((e) => e.type === 'turn.ended')).toBe(true);

      // 第 2 轮复用活进程且不再重复注入 systemPrompt
      const beforeTurn2 = events.length;
      await adapter.prompt('hello turn 2');
      const turn2Text = events
        .slice(beforeTurn2)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn2Text).toContain('ECHO[2|img=false]:hello turn 2');
      expect(turn2Text).not.toContain('[SYS_RULES]');
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it('诚实权限两档：yolo 仅对 rawKind===allow_once 自动放行，allow_always 交用户确认；readOnly 强制否决', async () => {
    // 1) yolo + allow_once -> 自动放行，不弹 permission.request
    const onceId = await registerProfile('PermOnce', 'perm-allow-once');
    const onceEvents: EngineEvent[] = [];
    const onceAdapter = new CustomAcpAdapter(
      { profileId: onceId, cwd: rootDir, store, permissionMode: 'yolo' },
      (ev) => onceEvents.push(ev),
    );
    try {
      await onceAdapter.start();
      await onceAdapter.prompt('run tool');
      expect(onceEvents.some((e) => e.type === 'permission.request')).toBe(false);
      const txt = onceEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"optionId":"opt-once"');
    } finally {
      await onceAdapter.dispose();
    }

    // 2) yolo + 仅 allow_always -> 不得自动放行，必须弹 permission.request 由用户确认
    const alwaysId = await registerProfile('PermAlways', 'perm-allow-always');
    const alwaysEvents: EngineEvent[] = [];
    let resolvedManual = false;
    const alwaysAdapter = new CustomAcpAdapter(
      { profileId: alwaysId, cwd: rootDir, store, permissionMode: 'yolo' },
      (ev) => {
        alwaysEvents.push(ev);
        if (ev.type === 'permission.request' && !resolvedManual) {
          resolvedManual = true;
          queueMicrotask(() => alwaysAdapter.answerPermission(ev.requestId, 'opt-always'));
        }
      },
    );
    try {
      await alwaysAdapter.start();
      await alwaysAdapter.prompt('run persistent tool');
      expect(resolvedManual).toBe(true);
      const txt = alwaysEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"optionId":"opt-always"');
    } finally {
      await alwaysAdapter.dispose();
    }

    // 3) readOnly: true -> approval-veto 自动取消，且 assertReadOnlyEnforced 证明有效
    const roId = await registerProfile('PermReadOnly', 'perm-readonly');
    const roEvents: EngineEvent[] = [];
    const roAdapter = new CustomAcpAdapter(
      { profileId: roId, cwd: rootDir, store, permissionMode: 'yolo', readOnly: true },
      (ev) => roEvents.push(ev),
    );
    try {
      const att = await roAdapter.assertReadOnlyEnforced();
      expect(att.enforcement).toBe('approval-veto');
      await roAdapter.start();
      await roAdapter.prompt('attempt write');
      expect(roEvents.some((e) => e.type === 'permission.request')).toBe(false);
      const txt = roEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(txt).toContain('"outcome":"cancelled"');
    } finally {
      await roAdapter.dispose();
    }
  }, 60_000);

  it('统一取消状态机：cancel() 抑制尾帧并正常收尾，下一轮恢复正常', async () => {
    const profileId = await registerProfile('CancelTest', 'cancel-turn');
    const events: EngineEvent[] = [];
    const adapter = new CustomAcpAdapter(
      { profileId, cwd: rootDir, store, permissionMode: 'default', cancelGraceMs: 1_500 },
      (ev) => events.push(ev),
    );
    try {
      await adapter.start();
      const turn1 = adapter.prompt('long running');
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (events.some((e) => e.type === 'text.delta' && e.text.includes('STARTED_TURN_1'))) {
            clearInterval(check);
            resolve();
          }
        }, 15);
      });
      await adapter.cancel();
      await turn1;

      const allAfterCancel = events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(allAfterCancel).not.toContain('LATE_AFTER_CANCEL');

      const beforeTurn2 = events.length;
      await adapter.prompt('after cancel');
      const turn2Text = events
        .slice(beforeTurn2)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(turn2Text).toContain('after cancel');
    } finally {
      await adapter.dispose();
    }
  }, 60_000);

  it('恢复契约 653/587 与 P1-4 降级定时器清理 + 附件退化 465', async () => {
    // 1) loadSession 失败且带部分回放：必须清定时器 + 降级 session/new + 发出 session.contextLost + 后续轮正常输出
    const failLoadId = await registerProfile('LoadFail', 'load-partial-fail');
    const failEvents: EngineEvent[] = [];
    const failAdapter = new CustomAcpAdapter(
      {
        profileId: failLoadId,
        cwd: rootDir,
        store,
        resumeSessionId: 'stale-session-id',
        replayQuietMs: { initialQuietMs: 25, activeQuietMs: 50, maxSettleMs: 100 },
      },
      (ev) => failEvents.push(ev),
    );
    try {
      const { engineSessionId } = await failAdapter.start();
      expect(engineSessionId).toBe('mock-sess-1');
      expect(failEvents.some((e) => e.type === 'session.contextLost')).toBe(true);
      const replayed = failEvents
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      expect(replayed).not.toContain('REPLAY_NOISE');

      // 超过 replay quiet 窗口后发消息：绝不能被滞后定时器重新置回 idleSuppressed
      await new Promise((r) => setTimeout(r, 140));
      const before = failEvents.length;
      const dummyImg = join(rootDir, 'sample.png');
      writeFileSync(dummyImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await failAdapter.prompt('check attachment fallback', [dummyImg]);
      const liveTxt = failEvents
        .slice(before)
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.text)
        .join('');
      // 附件退化（465）：agent 未声明 image 能力 → img=false + [Attached file: ...]
      expect(liveTxt).toContain('img=false');
      expect(liveTxt).toContain('[Attached file:');
    } finally {
      await failAdapter.dispose();
    }

    // 2) configFingerprint 不一致：强制跳过 resume，新开会话并发出 custom-acp-config-changed
    const okLoadId = await registerProfile('LoadFpMismatch', 'load-ok');
    const fpEvents: EngineEvent[] = [];
    const fpAdapter = new CustomAcpAdapter(
      {
        profileId: okLoadId,
        cwd: rootDir,
        store,
        resumeSessionId: 'prev-sess-99',
        expectedConfigFingerprint: { version: 1, mode: 'keyed', hash: 'deadbeef-mismatch' },
        replayQuietMs: { initialQuietMs: 20, activeQuietMs: 40, maxSettleMs: 80 },
      },
      (ev) => fpEvents.push(ev),
    );
    try {
      const { engineSessionId } = await fpAdapter.start();
      expect(engineSessionId).toBe('mock-sess-1');
      expect(
        fpEvents.some(
          (e) => e.type === 'session.contextLost' && e.reason === 'custom-acp-config-changed',
        ),
      ).toBe(true);
    } finally {
      await fpAdapter.dispose();
    }
  }, 60_000);
});
