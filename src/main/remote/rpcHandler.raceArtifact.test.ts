/**
 * race.artifact 契约单测：审计只回「正文本身」——主进程不合成用户可见文案
 * （手机端 locale 由设备决定，摘要/空态一律由客户端按自身语言生成）；
 * 纯空白正文归一为空串，好让客户端走摘要/空态分支而不是渲染空白。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RpcHandler } from './rpcHandler';

function callArtifact(group: unknown, params: Record<string, unknown>): Promise<unknown> {
  const deps = {
    race: { get: (id: string) => (id === 'race-1' ? group : null) },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceArtifact(p: Record<string, unknown>): Promise<unknown>;
  };
  return handler.raceArtifact(params);
}

const base = { id: 'race-1', artifacts: { planA: '# 方案 A' } };

describe('race.artifact · 审计正文契约', () => {
  it('有正文时原样返回（不裁剪、不合成）', async () => {
    await expect(callArtifact({ ...base, audit: { passed: false, issues: ['x'], body: '# 审计\n\n正文' } }, {
      raceId: 'race-1',
      kind: 'audit',
    })).resolves.toEqual({ kind: 'audit', text: '# 审计\n\n正文' });
  });

  it('纯空白正文归一为空串（交给客户端摘要/空态）', async () => {
    await expect(callArtifact({ ...base, audit: { passed: true, issues: [], body: '   \n  ' } }, {
      raceId: 'race-1',
      kind: 'audit',
    })).resolves.toEqual({ kind: 'audit', text: '' });
  });

  it('审计未有正文时不合成 passed/issues 文案，只回空串', async () => {
    await expect(callArtifact({ ...base, audit: { passed: false, issues: ['问题一', '问题二'], body: '' } }, {
      raceId: 'race-1',
      kind: 'audit',
    })).resolves.toEqual({ kind: 'audit', text: '' });
    await expect(callArtifact({ ...base }, { raceId: 'race-1', kind: 'audit' })).resolves.toEqual({ kind: 'audit', text: '' });
  });

  it('其它产物类别仍按位图取值', async () => {
    await expect(callArtifact({ ...base }, { raceId: 'race-1', kind: 'planA' })).resolves.toEqual({ kind: 'planA', text: '# 方案 A' });
  });

  it('非法 kind 直接拒绝', async () => {
    await expect(callArtifact({ ...base }, { raceId: 'race-1', kind: 'nope' })).rejects.toThrow();
  });
});
