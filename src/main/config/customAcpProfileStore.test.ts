import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CUSTOM_ACP_CHAT_ONLY_CWD } from '@shared/customAcp';
import {
  CUSTOM_ACP_STORE_FILENAME,
  CustomAcpProfileStore,
  rebaseCustomAcpProfilesFile,
  type SafeStoragePort,
} from './customAcpProfileStore';

function createMockSafeStorage(initialAvailable = true): SafeStoragePort & {
  available: boolean;
  encryptCalls: number;
  decryptCalls: number;
} {
  const port = {
    available: initialAvailable,
    encryptCalls: 0,
    decryptCalls: 0,
    isEncryptionAvailable() {
      return port.available;
    },
    encryptString(plainText: string) {
      port.encryptCalls += 1;
      return Buffer.from(`enc:${plainText}`, 'utf8');
    },
    decryptString(encrypted: Buffer) {
      port.decryptCalls += 1;
      const raw = encrypted.toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return raw.slice(4);
    },
  };
  return port;
}

function makeDummyExe(dir: string, name: string): string {
  const p = join(dir, name);
  writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(p, 0o755);
  return p;
}

describe('CustomAcpProfileStore', () => {
  let rootDir: string;
  let exeA: string;
  let exeB: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cyberslots-acp-store-'));
    exeA = makeDummyExe(rootDir, 'mock-cli-a.sh');
    exeB = makeDummyExe(rootDir, 'mock-cli-b.sh');
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('CRUD + 公开脱敏投影 + POSIX 0600 原子写 + 排序与锚点', async () => {
    const ss = createMockSafeStorage(true);
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss });

    const snap1 = await store.upsert({
      label: 'QoderCN',
      command: exeA,
      args: ['--acp'],
      envPatch: { set: { MY_TOKEN: 'super-secret-value-12345' } },
      enabled: true,
    });
    expect(snap1.profiles).toHaveLength(1);
    const p1 = snap1.profiles[0]!;
    expect(p1.label).toBe('QoderCN');
    expect(p1.envMeta).toEqual([{ key: 'MY_TOKEN', isSet: true }]);
    expect(JSON.stringify(snap1)).not.toContain('super-secret-value-12345');

    // Public 投影绝不泄露本地路径 / 参数 / envMeta
    const pub = store.getPublicProfiles();
    expect(pub).toHaveLength(1);
    expect('command' in pub[0]!).toBe(false);
    expect('args' in pub[0]!).toBe(false);
    expect('envMeta' in pub[0]!).toBe(false);

    // 落盘文件不得含明文密钥，POSIX 权限严格 0600
    const rawFile = readFileSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME), 'utf8');
    expect(rawFile).not.toContain('super-secret-value-12345');
    if (process.platform !== 'win32') {
      const mode = statSync(join(rootDir, CUSTOM_ACP_STORE_FILENAME)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 新增第二个配置、排序与锚点
    const snap2 = await store.upsert({ label: 'CodeBuddy', command: exeB, args: ['--acp'], enabled: true });
    expect(snap2.profiles).toHaveLength(2);
    const id2 = snap2.profiles[1]!.id;

    const reordered = await store.reorder([id2, p1.id]);
    expect(reordered.profiles.map((p) => p.id)).toEqual([id2, p1.id]);

    const anchored = await store.setGroupAnchor({ afterBuiltin: 'codex' });
    expect(anchored.groupAnchor).toEqual({ afterBuiltin: 'codex' });

    const afterDelete = await store.delete(p1.id);
    expect(afterDelete.profiles.map((p) => p.id)).toEqual([id2]);
    expect(store.getTargetState(p1.id)).toBe('deleted');
  });

  it('安全校验：拒绝含密钥的参数、高危加载器环境变量与 UNC 路径', async () => {
    const ss = createMockSafeStorage(true);
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss });

    await expect(
      store.upsert({ label: 'BadArg', command: exeA, args: ['--api-key=sk-1234567890'], enabled: true }),
    ).rejects.toThrow();

    await expect(
      store.upsert({
        label: 'BadEnvLoader',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { NODE_OPTIONS: '--require /evil.js' } },
        enabled: true,
      }),
    ).rejects.toThrow();

    await expect(
      store.upsert({
        label: 'BadElectronEnv',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { ELECTRON_RUN_AS_NODE: '1' } },
        enabled: true,
      }),
    ).rejects.toThrow();

    await expect(
      store.upsert({ label: 'BadUnc', command: '\\\\evil-server\\share\\cli.exe', args: ['--acp'], enabled: true }),
    ).rejects.toThrow();
  });

  it('惰性 safeStorage 解密：load() 零解密调用，spawn 时按需解密，不可用时 fail-closed', async () => {
    const ss1 = createMockSafeStorage(true);
    const store1 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss1 });
    const snap = await store1.upsert({
      label: 'LazyTest',
      command: exeA,
      args: ['--acp'],
      envPatch: { set: { API_SECRET: 'token-999888777' } },
      enabled: true,
    });
    const profileId = snap.profiles[0]!.id;

    // 新实例 load() 不得触发 safeStorage.decryptString
    const ss2 = createMockSafeStorage(true);
    const store2 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ss2 });
    store2.load();
    expect(ss2.decryptCalls).toBe(0);
    expect(store2.getAdminSnapshot().profiles).toHaveLength(1);
    expect(ss2.decryptCalls).toBe(0);

    // 仅在 resolveForSpawn() 时惰性解密
    const resolved = store2.resolveForSpawn(profileId);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.decryptedEnv.API_SECRET).toBe('token-999888777');
    }
    expect(ss2.decryptCalls).toBeGreaterThan(0);

    // safeStorage 不可用时 fail-closed（既有加密 env 禁止启动，新增 env 禁止保存）
    const ssUnavailable = createMockSafeStorage(false);
    const store3 = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: ssUnavailable });
    store3.load();
    const failResolved = store3.resolveForSpawn(profileId);
    expect(failResolved.ok).toBe(false);
    await expect(
      store3.upsert({
        label: 'NoSS',
        command: exeA,
        args: ['--acp'],
        envPatch: { set: { FOO: 'bar' } },
        enabled: true,
      }),
    ).rejects.toThrow();
  });

  it('损坏或来自更新版本的 JSON 只读保护原文件且拒绝覆写', async () => {
    const filePath = join(rootDir, CUSTOM_ACP_STORE_FILENAME);
    const futurePayload = JSON.stringify({ version: 99, profiles: [{ id: 'future' }] });
    writeFileSync(filePath, futurePayload, 'utf8');

    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    store.load();
    const snap = store.getAdminSnapshot();
    expect(snap.storeCorrupt).toBe(true);

    await expect(store.upsert({ label: 'Blocked', command: exeA, args: [], enabled: true })).rejects.toThrow();
    expect(readFileSync(filePath, 'utf8')).toBe(futurePayload);
  });

  it('信任记录按 (profileId, realPath, cwdKey) 隔离，含纯聊天键且换路径自动失效', async () => {
    const store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: createMockSafeStorage(true) });
    const snap = await store.upsert({ label: 'TrustOne', command: exeA, args: ['--acp'], enabled: true });
    const id = snap.profiles[0]!.id;
    const wsDir = join(rootDir, 'project-a');

    expect(store.isTrustedGrant(id, wsDir)).toBe(false);
    expect(store.isTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);

    await store.addTrustedGrant(id, wsDir);
    expect(store.isTrustedGrant(id, wsDir)).toBe(true);
    expect(store.isTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);

    await store.addTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD);
    expect(store.isTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);

    // 修改可执行文件路径 → 自动吊销旧路径的信任授权
    await store.upsert({ id, label: 'TrustOne', command: exeB, args: ['--acp'], enabled: true });
    expect(store.isTrustedGrant(id, wsDir)).toBe(false);
    expect(store.isTrustedGrant(id, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);
  });

  it('数据目录迁移 rebaseCustomAcpProfilesFile：位于旧目录内的配置置 needsRebind 并吊销信任', async () => {
    const oldDataDir = join(rootDir, 'old-data');
    const newDataDir = join(rootDir, 'new-data');
    const externalDir = join(rootDir, 'external-bin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(oldDataDir, { recursive: true });
    mkdirSync(newDataDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    const insideOldExe = makeDummyExe(oldDataDir, 'inside-cli.sh');
    const outsideExe = makeDummyExe(externalDir, 'outside-cli.sh');

    const store = new CustomAcpProfileStore({ dataDir: () => newDataDir, safeStorage: createMockSafeStorage(true) });
    const s1 = await store.upsert({ label: 'Inside', command: insideOldExe, args: ['--acp'], enabled: true });
    const insideId = s1.profiles[0]!.id;
    const s2 = await store.upsert({ label: 'Outside', command: outsideExe, args: ['--acp'], enabled: true });
    const outsideId = s2.profiles[1]!.id;
    await store.addTrustedGrant(insideId, CUSTOM_ACP_CHAT_ONLY_CWD);
    await store.addTrustedGrant(outsideId, CUSTOM_ACP_CHAT_ONLY_CWD);

    const changed = rebaseCustomAcpProfilesFile(newDataDir, oldDataDir);
    expect(changed).toBe(true);

    const reloaded = new CustomAcpProfileStore({ dataDir: () => newDataDir, safeStorage: createMockSafeStorage(true) });
    reloaded.load();
    expect(reloaded.getTargetState(insideId)).toBe('needs-rebind');
    expect(reloaded.isTrustedGrant(insideId, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(false);
    expect(reloaded.getTargetState(outsideId)).toBe('active');
    expect(reloaded.isTrustedGrant(outsideId, CUSTOM_ACP_CHAT_ONLY_CWD)).toBe(true);
  });
});
