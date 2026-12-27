import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cyberslots-race-messages', on: () => undefined, whenReady: () => Promise.resolve() }, BrowserWindow: class {}, powerMonitor: { on: () => undefined }, safeStorage: { isEncryptionAvailable: () => false } }));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { RpcHandler } from './rpcHandler';
import { raceSubscribeLane } from './rpcRaceHandlers';

const messages = [
  { kind: 'user', id: 'host-u', turnId: -1, text: 'host request', createdAt: 1 },
  { kind: 'tool_call', id: 'host-tool', turnId: -1, toolCallId: 'host-call', title: 'Read host', status: 'completed', content: { text: 'hidden body' }, createdAt: 2 },
  { kind: 'user', id: 'task', turnId: 1, text: 'race task', createdAt: 3 },
  { kind: 'text', id: 'answer', turnId: 1, text: 'new answer', streaming: false, createdAt: 4 },
  { kind: 'tool_call', id: 'tool', turnId: 1, toolCallId: 'call', title: 'Read', status: 'completed', content: { text: 'visible body' }, createdAt: 5 },
];
const receipt = { channel: 'native' as const, turns: 1, seedCount: 2, chars: 100 };
function handler() {
  const group = { id: 'r1', cwd: '/group/repo', sessions: { racerA: 'role-a' }, stage: 'planning', roles: {}, artifacts: {}, annotations: [], finalPlanVersion: 1, repairRound: 0, maxRepairRounds: 3, createdAt: 1, updatedAt: 1 };
  const deps = {
    sessions: { list: () => [{ id: 'role-a', raceId: 'r1', cwd: '/role/worktree', forkSeedCount: 2, raceHandoverReceipt: receipt }], metaOf: () => ({ id: 'role-a', raceId: 'r1', cwd: '/role/worktree', forkSeedCount: 2, raceHandoverReceipt: receipt }), getMessages: () => messages, workflowAgentTranscript: async () => ({ ok: true }) },
    settings: { get: () => ({ language: 'zh' }) },
    race: { get: () => group },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const h = new RpcHandler(deps) as unknown as {
    raceMessages(p: Record<string, unknown>): Promise<{
      total: number;
      sessionId?: string;
      cwd?: string;
      items: Array<{ id: string }>;
      refreshed?: Array<{ id: string }>;
    }>;
    raceMessageBody(p: Record<string, unknown>): unknown;
    raceWorkflowTranscript(p: Record<string, unknown>): Promise<unknown>;
    raceHost(): Parameters<typeof raceSubscribeLane>[0];
  };
  return Object.assign(h, {
    subscribeLane: (p: Record<string, unknown>) => raceSubscribeLane(h.raceHost(), p),
  });
}

describe('race.messages · 继承边界', () => {
  it('tail 只返回真实任务消息（客户端无需二次切片）', async () => {
    const out = await handler().raceMessages({ raceId: 'r1', role: 'racerA', tail: true, limit: 120 });
    expect(out.total).toBe(3);
    expect(out.sessionId).toBe('role-a');
    expect(out.cwd).toBe('/role/worktree');
    expect(out.items.map((m) => m.id)).toEqual(['task', 'answer', 'tool']);
  });

  it('race.subscribeLane 与分页 race.messages 同样透传角色 cwd', async () => {
    const h = handler();
    expect(await h.raceMessages({ raceId: 'r1', role: 'racerA', offset: 0, limit: 1 })).toMatchObject({
      sessionId: 'role-a',
      cwd: '/role/worktree',
    });
    expect(h.subscribeLane({ raceId: 'r1', role: 'racerA' })).toMatchObject({
      ok: true,
      sessionId: 'role-a',
      cwd: '/role/worktree',
    });
  });

  it('offset 在继承切片之后分页，隐藏正文不可按 id 绕过取回', async () => {
    const h = handler();
    expect((await h.raceMessages({ raceId: 'r1', role: 'racerA', offset: 0, limit: 1 })).items.map((m) => m.id)).toEqual(['task']);
    expect((await h.raceMessages({ raceId: 'r1', role: 'racerA', offset: 1, limit: 1 })).items.map((m) => m.id)).toEqual(['answer']);
    expect(() => h.raceMessageBody({ raceId: 'r1', role: 'racerA', messageId: 'host-tool' })).toThrow('message_not_found');
    expect(h.raceMessageBody({ raceId: 'r1', role: 'racerA', messageId: 'tool' })).toBeDefined();
  });

  it('workflowTranscript 同样拒绝继承消息 id，只放行角色新产出', async () => {
    const h = handler();
    await expect(h.raceWorkflowTranscript({ raceId: 'r1', role: 'racerA', messageId: 'host-tool', agentId: 'agent' })).rejects.toThrow('message_not_found');
    await expect(h.raceWorkflowTranscript({ raceId: 'r1', role: 'racerA', messageId: 'tool', agentId: 'agent' })).resolves.toEqual({ ok: true });
  });

  it('tail + refreshIds 仅定向回传窗外角色消息，绝不泄漏继承宿主消息（host-tool）', async () => {
    const out = await handler().raceMessages({
      raceId: 'r1',
      role: 'racerA',
      tail: true,
      limit: 1,
      refreshIds: ['task', 'host-tool', 'tool'],
      refreshSettledOnly: true,
    });
    expect(out.items.map((m) => m.id)).toEqual(['tool']);
    expect(out.refreshed?.map((m) => m.id)).toEqual(['task']);
  });
});
