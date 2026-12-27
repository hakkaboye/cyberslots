import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { applyCiPolicy } from '../scripts/ci-guard.mjs';

/**
 * ci-guard 契约：只剥「开发壳注入的假 CI」，真 CI 必须原样保留。
 *
 * 为什么值得一测：判据的两种失败模式都不报错，只静默改语义 ——
 * 真 CI 被判成假的 → 构建工具切回本机分支（electron-builder 不再认发布态、
 * vitest 放开快照写入）；假 CI 被判成真的 → 本机打包走发布分支并跳过写
 * dist/builder-effective-config.yaml，且 vitest 把快照更新锁成只读。
 *
 * 决策部分（applyCiPolicy）是纯函数，直接覆盖两个分支；真探针依赖 `is-ci` 对**当下
 * 进程环境**的一次性求值并缓存，同进程内改 process.env 测不出第二种结论，故单独起
 * 子进程验一次接线（默认环境必然无 vendor 变量 → harness 注入的 CI 应被判假）。
 */

const GUARD_URL = new URL('../scripts/ci-guard.mjs', import.meta.url).href;
const PROBE = `const m = await import(${JSON.stringify(GUARD_URL)}); process.stdout.write(String(m.stillCiWithoutCi()))`;

describe('ci-guard：假 CI 识别与剥离', () => {
  it('只有 CI、无 vendor 变量（开发壳注入）→ 剥掉，其余字段原样保留', () => {
    const input = { CI: 'true', ELECTRON_MIRROR: 'https://example.invalid/electron/' };
    const { env, stripped } = applyCiPolicy(input, false);
    expect(stripped).toBe('true');
    expect(env.CI).toBeUndefined();
    expect(env.ELECTRON_MIRROR).toBe('https://example.invalid/electron/');
    // 剥离只作用于交给子进程的副本：入参本身不能被改写。
    expect(input.CI).toBe('true');
  });

  it('摘掉 CI 后仍判 CI（自带 vendor 变量的真 CI）→ 原样保留', () => {
    const { env, stripped } = applyCiPolicy({ CI: 'true', GITHUB_ACTIONS: 'true' }, true);
    expect(stripped).toBeNull();
    expect(env.CI).toBe('true');
  });

  it('环境里本就没有 CI（用户自己的终端）→ 不新增也不删除字段', () => {
    const { env, stripped } = applyCiPolicy({ PATH: '/usr/bin' }, false);
    expect(stripped).toBeNull();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.CI).toBeUndefined();
  });

  it('探针不可用时保守不剥（判据缺失不得误伤真 CI）', () => {
    // stillCiWithoutCi 在依赖缺失/导出形态变化时返回 true（保守 = 无法排除真 CI），
    // 此处锁定该语义契约：这种输入必须原样保留，绝不剥。
    expect(applyCiPolicy({ CI: 'true' }, true).stripped).toBeNull();
  });

  it('脚本入口（dist.mjs）真的接上了该策略', () => {
    // 提取物必须被接入才生效：实现正确但没接线的公共件等于没做。
    const source = readFileSync(new URL('../scripts/dist.mjs', import.meta.url), 'utf8');
    expect(source).toContain("from './ci-guard.mjs'");
    expect(source).toContain('applyCiPolicyForProcess');
  });

  it('真探针在当前环境（开发壳注入 CI=true）判为假 CI', () => {
    // 子进程默认环境：即使宿主跑在真 CI（含 GITHUB_ACTIONS 等 vendor 变量），此处只注 CI=true
    // 不带 vendor 变量，证明「仅有假 CI」时仍被正确识别并剥离。
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        CI: 'true',
      },
    });
    expect(out).toBe('false');
  });

  it('引擎兼容性/录制器入口与 ci-static 自检门禁已接线', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['engine:record']).toBe('node scripts/engine-wire-recorder.mjs');
    expect(pkg.scripts?.['engine:compat:guard']).toBe('node scripts/engine-compatibility-guard.mjs');

    const gates = readFileSync(new URL('../scripts/run-gates.mjs', import.meta.url), 'utf8');
    const ciStatic = /'ci-static': \[([\s\S]*?)\n  \],/u.exec(gates)?.[1] ?? '';
    expect(ciStatic).toContain("'engine-compatibility:selftest'");
    expect(ciStatic).toContain("'engine-wire-recorder:selftest'");
  });

  it('全量 engine 单测旁路有独立基线（一次性扩面债务，只减不增）', () => {
    const baseline = JSON.parse(
      readFileSync(
        new URL('../scripts/engine-compatibility-engine-tests-baseline.json', import.meta.url),
        'utf8',
      ),
    ) as { version?: number; identities?: unknown[] };
    expect(baseline.version).toBe(1);
    expect(Array.isArray(baseline.identities)).toBe(true);
    expect(baseline.identities?.length).toBeGreaterThan(0);
  });

  it('真实引擎兼容性门禁（非 selftest）与来源保鲜已接进 ci-static', () => {
    // 只接 selftest 的 lane 是假绿：判据自检通过，但仓库从未被真实扫描。
    const gates = readFileSync(new URL('../scripts/run-gates.mjs', import.meta.url), 'utf8');
    const ciStatic = /'ci-static': \[([\s\S]*?)\n  \],/u.exec(gates)?.[1] ?? '';
    expect(ciStatic).toContain("'engine-compatibility-guard'");
    expect(ciStatic).toContain("'conformance-provenance'");
    expect(ciStatic).toContain("'conformance-provenance:selftest'");
    expect(ciStatic).toContain("'engine-coverage-truth'");
    expect(ciStatic).toContain("'engine-coverage-truth:selftest'");
    expect(ciStatic).toContain("'engine-doctor:selftest'");
    expect(ciStatic).toContain("'ci-rolling-push:selftest'");
  });

  it('release.yml 的 CS_BUILD_CHANNEL=release 仅下沉到三个打包 job，不污染 workflow 顶层与 verify 单测', () => {
    const yml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');

    const topEnvBlock = /^env:\n([\s\S]*?)(?=^\S)/mu.exec(yml)?.[1] ?? '';
    expect(topEnvBlock).not.toContain('CS_BUILD_CHANNEL');

    const jobBlock = (name: string): string => {
      const lines = yml.split('\n');
      const start = lines.findIndex((l) => new RegExp(`^  ${name}:\\s*$`, 'u').test(l));
      if (start < 0) return '';
      let end = lines.length;
      for (let i = start + 1; i < lines.length; i += 1) {
        if (/^  [A-Za-z0-9_-]+:\s*$/u.test(lines[i]) || /^\S/u.test(lines[i])) {
          end = i;
          break;
        }
      }
      return lines.slice(start, end).join('\n');
    };

    expect(jobBlock('verify')).not.toContain('CS_BUILD_CHANNEL');
    for (const buildJob of ['build-win', 'build-linux', 'build-mac']) {
      expect(jobBlock(buildJob)).toMatch(/^\s+CS_BUILD_CHANNEL:\s*['"]?release['"]?\s*$/mu);
    }
  });

  it('ci.yml 将活体 Electron E2E 拆为独立并行 job，且由 all-checks-passed 强制聚合', () => {
    const yml = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(yml).toMatch(/^  e2e:\s*$/mu);
    expect(yml).toContain('npm run check:ci:e2e');
    expect(yml).toMatch(/needs:\s*\[[^\]]*\be2e\b[^\]]*\]/u);
    expect(yml).toContain("needs.e2e.result != 'success'");
  });

  it('本地 typecheck:web 已内联关键纯静态真扫描门禁，避免拖到云端 ci-static 才爆', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const tcWeb = pkg.scripts?.['typecheck:web'] ?? '';
    for (const guard of [
      'scripts/engine-compatibility-guard.mjs',
      'scripts/engine-contract-binding-guard.mjs',
      'scripts/engine-coverage-truth.mjs',
      'scripts/engine-scenario-coverage.mjs',
      'scripts/engine-capability-evidence.mjs',
      'scripts/engine-onboard-inventory.mjs',
      'scripts/conformance-provenance.mjs',
      'scripts/verify-tracked-artifacts.mjs',
      'scripts/precommit-guard.mjs',
      'scripts/run-seam-tests.mjs --validate-only',
    ]) {
      expect(tcWeb).toContain(guard);
    }
  });
});
