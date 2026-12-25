import { existsSync, lstatSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  isUnderSharedDepLinks,
  linkSharedDeps,
  lockfilesMatch,
  packageManifestsMatch,
} from './sharedDeps';

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('lockfilesMatch（package-lock.json 依赖语义比对）', () => {
  const baseV3 = {
    name: 'cyberslots',
    version: '1.3.2',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'cyberslots',
        version: '1.3.2',
        license: 'MIT',
        dependencies: { zod: '4.4.3' },
        devDependencies: { vitest: '4.1.11' },
      },
      'node_modules/zod': {
        version: '4.4.3',
        resolved: 'https://registry.npmjs.org/zod/-/zod-4.4.3.tgz',
        integrity: 'sha512-aaa',
      },
    },
  };

  it('字节完全一致走快路径返回 true', () => {
    const buf = Buffer.from(JSON.stringify(baseV3, null, 2));
    expect(lockfilesMatch(buf, Buffer.from(buf))).toBe(true);
  });

  it('仅根包自身 version / license / funding 或换行格式变化仍判一致（v1.3.2 -> v1.3.3 回归）', () => {
    const bumped = {
      ...baseV3,
      version: '1.3.3',
      packages: {
        ...baseV3.packages,
        '': {
          ...baseV3.packages[''],
          version: '1.3.3',
          license: 'Apache-2.0',
          funding: 'https://example.com',
        },
      },
    };
    const left = Buffer.from(JSON.stringify(baseV3, null, 2), 'utf8');
    const right = Buffer.from(JSON.stringify(bumped, null, 2).replace(/\n/g, '\r\n'), 'utf8');
    expect(lockfilesMatch(left, right)).toBe(true);
  });

  it('lockfile v1 仅顶层 version 变化仍判一致，依赖版本号变化判漂移', () => {
    const v1a = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        lockfileVersion: 1,
        dependencies: { foo: { version: '2.0.0', integrity: 'sha512-x' } },
      }),
    );
    const v1b = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.1',
        lockfileVersion: 1,
        dependencies: { foo: { version: '2.0.0', integrity: 'sha512-x' } },
      }),
    );
    const v1Drifted = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.1',
        lockfileVersion: 1,
        dependencies: { foo: { version: '2.0.1', integrity: 'sha512-y' } },
      }),
    );
    expect(lockfilesMatch(v1a, v1b)).toBe(true);
    expect(lockfilesMatch(v1a, v1Drifted)).toBe(false);
  });

  it('第三方依赖条目、根包依赖声明、workspace 成员版本或 lockfileVersion 任一变动均判漂移', () => {
    const base = Buffer.from(JSON.stringify(baseV3));

    const depEntryChanged = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          'node_modules/zod': { ...baseV3.packages['node_modules/zod'], version: '4.4.4' },
        },
      }),
    );
    expect(lockfilesMatch(base, depEntryChanged)).toBe(false);

    const rootDepDeclChanged = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          '': { ...baseV3.packages[''], dependencies: { zod: '^4.4.3' } },
        },
      }),
    );
    expect(lockfilesMatch(base, rootDepDeclChanged)).toBe(false);

    const lockVersionChanged = Buffer.from(JSON.stringify({ ...baseV3, lockfileVersion: 2 }));
    expect(lockfilesMatch(base, lockVersionChanged)).toBe(false);

    const wsA = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: { ...baseV3.packages, 'packages/sub': { version: '1.0.0' } },
      }),
    );
    const wsB = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: { ...baseV3.packages, 'packages/sub': { version: '2.0.0' } },
      }),
    );
    expect(lockfilesMatch(wsA, wsB)).toBe(false);
  });

  it('损坏 JSON 或非对象内容 fail-closed 返回 false', () => {
    const valid = Buffer.from(JSON.stringify(baseV3));
    const conflict = Buffer.from('<<<<<<< HEAD\n{"name":"cyberslots"}\n=======\n');
    const arr = Buffer.from('[]');
    expect(lockfilesMatch(valid, conflict)).toBe(false);
    expect(lockfilesMatch(conflict, valid)).toBe(false);
    expect(lockfilesMatch(valid, arr)).toBe(false);
  });
});

describe('packageManifestsMatch（无 lockfile 时退比 package.json）', () => {
  it('仅 version / scripts / description 等非依赖字段变化返回 true；依赖相关字段变化返回 false', () => {
    const a = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.3.2',
        scripts: { test: 'vitest' },
        dependencies: { zod: '4.4.3' },
        devDependencies: { typescript: '5.8.0' },
      }),
    );
    const metaOnly = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.3.3',
        description: 'updated',
        scripts: { test: 'vitest run', build: 'tsc' },
        dependencies: { zod: '4.4.3' },
        devDependencies: { typescript: '5.8.0' },
      }),
    );
    const depChanged = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.3.3',
        dependencies: { zod: '4.5.0' },
        devDependencies: { typescript: '5.8.0' },
      }),
    );
    const overrideChanged = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.3.3',
        dependencies: { zod: '4.4.3' },
        devDependencies: { typescript: '5.8.0' },
        overrides: { undici: '7.0.0' },
      }),
    );
    expect(packageManifestsMatch(a, metaOnly)).toBe(true);
    expect(packageManifestsMatch(a, depChanged)).toBe(false);
    expect(packageManifestsMatch(a, overrideChanged)).toBe(false);
    expect(packageManifestsMatch(a, Buffer.from('{bad json'))).toBe(false);
  });
});

describe('isUnderSharedDepLinks', () => {
  it('精确匹配软链本体、尾斜杠形态及软链内部路径，不误伤前缀近似的普通文件', () => {
    const links = ['node_modules', 'mobile/node_modules', 'resources/relay-server/node_modules/'];
    expect(isUnderSharedDepLinks('node_modules', links)).toBe(true);
    expect(isUnderSharedDepLinks('node_modules/', links)).toBe(true);
    expect(isUnderSharedDepLinks('node_modules/zod/index.js', links)).toBe(true);
    expect(isUnderSharedDepLinks('mobile/node_modules', links)).toBe(true);
    expect(isUnderSharedDepLinks('resources/relay-server/node_modules', links)).toBe(true);
    expect(isUnderSharedDepLinks('node_modules_backup.txt', links)).toBe(false);
    expect(isUnderSharedDepLinks('src/node_modules/file.ts', links)).toBe(false);
    expect(isUnderSharedDepLinks('node_modules', [])).toBe(false);
  });
});

describe('linkSharedDeps 端到端软链判定', () => {
  it('源仓仅 bump 根 version 后，旧版本检出仍能自动共享 node_modules', async () => {
    const src = makeTempDir('cs-sdeps-src-');
    const co = makeTempDir('cs-sdeps-co-');
    mkdirSync(join(src, 'node_modules'));
    writeFileSync(join(src, 'node_modules', 'marker.txt'), 'ok');
    writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'app', version: '1.3.3' }));
    writeFileSync(
      join(src, 'package-lock.json'),
      JSON.stringify({
        name: 'app',
        version: '1.3.3',
        lockfileVersion: 3,
        packages: { '': { name: 'app', version: '1.3.3', dependencies: { a: '1.0.0' } }, 'node_modules/a': { version: '1.0.0' } },
      }),
    );
    writeFileSync(join(co, 'package.json'), JSON.stringify({ name: 'app', version: '1.3.2' }));
    writeFileSync(
      join(co, 'package-lock.json'),
      JSON.stringify({
        name: 'app',
        version: '1.3.2',
        lockfileVersion: 3,
        packages: { '': { name: 'app', version: '1.3.2', dependencies: { a: '1.0.0' } }, 'node_modules/a': { version: '1.0.0' } },
      }),
    );

    const res = await linkSharedDeps(co, src);
    expect(res).toEqual({ linked: [''], drifted: [] });
    expect(lstatSync(join(co, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(co, 'node_modules', 'marker.txt'))).toBe(true);
  });
});
