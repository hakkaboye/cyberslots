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

  it('单向超集（source ⊇ checkout）：源仓纯新增独立依赖（含其自有嵌套子依赖）允许共享；反向（检出新增而源仓缺失）判漂移', () => {
    const checkoutBuf = Buffer.from(JSON.stringify(baseV3));
    const sourceAddedBuf = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          '': {
            ...baseV3.packages[''],
            devDependencies: {
              ...baseV3.packages[''].devDependencies,
              '@xterm/addon-webgl': '0.18.0',
            },
          },
          'node_modules/@xterm/addon-webgl': {
            version: '0.18.0',
            dev: true,
            integrity: 'sha512-webgl',
          },
          'node_modules/@xterm/addon-webgl/node_modules/helper': {
            version: '1.0.0',
            dev: true,
          },
        },
      }),
    );
    // 源仓多了 @xterm/addon-webgl，但检出所需包全在且未改版 → 允许共享
    expect(lockfilesMatch(checkoutBuf, sourceAddedBuf)).toBe(true);
    // 反向：检出需要 @xterm/addon-webgl 而源仓没装 → 必须判漂移
    expect(lockfilesMatch(sourceAddedBuf, checkoutBuf)).toBe(false);
  });

  it('源仓新增依赖但遮蔽检出已有包的嵌套 node_modules / 改版共享传递依赖 / 新增 overrides / 新增 workspace 条目均判漂移', () => {
    const checkoutBuf = Buffer.from(JSON.stringify(baseV3));

    // 在检出已用的 node_modules/zod 下注入嵌套 node_modules → 遮蔽风险，拒链
    const shadowed = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          'node_modules/zod/node_modules/sub': { version: '1.0.0' },
        },
      }),
    );
    expect(lockfilesMatch(checkoutBuf, shadowed)).toBe(false);

    // 源仓新增 overrides → 可能改写传递解析，拒链
    const addedOverrides = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          '': { ...baseV3.packages[''], overrides: { zod: '4.4.3' } },
        },
      }),
    );
    expect(lockfilesMatch(checkoutBuf, addedOverrides)).toBe(false);

    // 源仓新增非 node_modules/ 下的 workspace 条目 → 拒链
    const addedWs = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          'packages/extra': { version: '1.0.0' },
        },
      }),
    );
    expect(lockfilesMatch(checkoutBuf, addedWs)).toBe(false);

    // 源仓把检出必需包降级为 optional: true → 拒链（磁盘可能未安装）
    const demotedOptional = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          'node_modules/zod': { ...baseV3.packages['node_modules/zod'], optional: true },
        },
      }),
    );
    expect(lockfilesMatch(checkoutBuf, demotedOptional)).toBe(false);
  });

  it('既有 dev 依赖被源仓新生产依赖共享而摘去 dev 标记时仍允许共享', () => {
    const checkoutBuf = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          'node_modules/vitest': { version: '4.1.11', dev: true, integrity: 'sha512-v' },
        },
      }),
    );
    const sourcePromotedBuf = Buffer.from(
      JSON.stringify({
        ...baseV3,
        packages: {
          ...baseV3.packages,
          '': {
            ...baseV3.packages[''],
            dependencies: { ...baseV3.packages[''].dependencies, extra: '1.0.0' },
          },
          'node_modules/vitest': { version: '4.1.11', integrity: 'sha512-v' },
          'node_modules/extra': { version: '1.0.0', integrity: 'sha512-e' },
        },
      }),
    );
    expect(lockfilesMatch(checkoutBuf, sourcePromotedBuf)).toBe(true);
  });

  it('lockfile v1 源仓新增顶层依赖允许共享，反向缺失或向已有包注入嵌套依赖判漂移', () => {
    const v1Checkout = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        lockfileVersion: 1,
        dependencies: { foo: { version: '2.0.0', integrity: 'sha512-x' } },
      }),
    );
    const v1SourceSuperset = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        lockfileVersion: 1,
        dependencies: {
          foo: { version: '2.0.0', integrity: 'sha512-x' },
          bar: { version: '1.0.0', integrity: 'sha512-y' },
        },
      }),
    );
    const v1SourceShadowed = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        lockfileVersion: 1,
        dependencies: {
          foo: {
            version: '2.0.0',
            integrity: 'sha512-x',
            dependencies: { nested: { version: '1.0.0' } },
          },
        },
      }),
    );
    expect(lockfilesMatch(v1Checkout, v1SourceSuperset)).toBe(true);
    expect(lockfilesMatch(v1SourceSuperset, v1Checkout)).toBe(false);
    expect(lockfilesMatch(v1Checkout, v1SourceShadowed)).toBe(false);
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

    // 源仓纯新增依赖允许共享；反向（检出有而源仓缺）判漂移
    const sourceAddedDep = Buffer.from(
      JSON.stringify({
        name: 'demo',
        version: '1.3.3',
        dependencies: { zod: '4.4.3' },
        devDependencies: { typescript: '5.8.0', '@xterm/addon-webgl': '0.18.0' },
      }),
    );
    expect(packageManifestsMatch(a, sourceAddedDep)).toBe(true);
    expect(packageManifestsMatch(sourceAddedDep, a)).toBe(false);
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
