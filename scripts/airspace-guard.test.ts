/**
 * airspace-guard 契约测试（契约 445 / 877）。
 *
 * 两层判据：
 * 1. AST 规则本身：Rule A（fixed + inset-0）、Rule B（createPortal → document.body）、
 *    Rule C（停靠 WebContentsView 单一 IPC 写者 webSetBounds / webFreezeFrame）、
 *    safe 豁免、嵌套 JSX 不继承 className；
 * 2. 守卫真的接上了：`--selftest` 能跑通（内含默认门禁、棘轮拒绝/接受、allowlist
 *    失效、空扫描面、同签名重复计数与 Rule C 报错分流等 16 条自检），且 `typecheck:web`
 *    与 `ci-static` 都挂了它 —— 实现正确但没接线的门禁等于没做（契约 205④）。
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { scanRoot, scanSource } from './airspace-guard.mjs';

const GUARD = fileURLToPath(new URL('./airspace-guard.mjs', import.meta.url));

function rulesOf(source: string): string[] {
  return scanSource(source, 'fixture.tsx')
    .map((v) => v.rule)
    .sort();
}

describe('airspace-guard Rule A：fixed inset-0', () => {
  it('字面量 className 同时含 fixed 与 inset-0 → 报 A', () => {
    expect(rulesOf(`export const A = () => <div className="fixed inset-0 z-50" />;`)).toEqual(['A']);
  });

  it('模板字面量里的静态片段也能识别', () => {
    expect(rulesOf('export const A = () => <div className={`fixed inset-0 ${x ? "a" : "b"}`} />;')).toEqual(['A']);
  });

  it('条件分支里的类名也能识别', () => {
    expect(rulesOf(`export const A = () => <div className={x ? 'fixed' : 'inset-0'} />;`)).toEqual(['A']);
  });

  it('只有 fixed 或只有 inset-0 不报', () => {
    expect(rulesOf(`export const A = () => <div className="fixed z-10" />;`)).toEqual([]);
    expect(rulesOf(`export const A = () => <div className="absolute inset-0" />;`)).toEqual([]);
  });

  it('data-airspace-safe 非空理由豁免；空理由不豁免', () => {
    expect(rulesOf(`export const A = () => <div data-airspace-safe="boot" className="fixed inset-0" />;`)).toEqual([]);
    expect(rulesOf(`export const A = () => <div data-airspace-safe="" className="fixed inset-0" />;`)).toEqual(['A']);
  });

  it('嵌套 JSX 的 className 不被父元素继承（防重复/误报）', () => {
    const src = `export const A = () => <section className="p-2"><div className="fixed inset-0" /></section>;`;
    expect(rulesOf(src)).toEqual(['A']);
  });
});

describe('airspace-guard Rule B：createPortal → document.body', () => {
  it('portal 到 document.body → 报 B', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = () => createPortal(<div />, document.body);`;
    expect(rulesOf(src)).toEqual(['B']);
  });

  it('portal 到普通 host 不报', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = (host) => createPortal(<div />, host);`;
    expect(rulesOf(src)).toEqual([]);
  });

  it('第一个参数子树含 data-airspace-safe → 豁免', () => {
    const src = `import { createPortal } from 'react-dom'; export const P = () => createPortal(<div data-airspace-safe="settings" />, document.body);`;
    expect(rulesOf(src)).toEqual([]);
  });
});

describe('airspace-guard Rule C：停靠 WebContentsView 单一 IPC 写者（契约 877）', () => {
  it('点访问 / ?. / 下标（含反引号、as/satisfies/!、拼接、模板插值）/ 解构声明与解构赋值 / 值导入 / 括弧直调均报 C', () => {
    expect(rulesOf(`export const f = () => window.cyberslots.webSetBounds('s1', null);`)).toEqual(['C']);
    expect(rulesOf(`export const f = () => window.cyberslots?.webSetBounds('s1', null);`)).toEqual(['C']);
    expect(rulesOf(`export const f = () => window.cyberslots?.['webFreezeFrame']('s1');`)).toEqual(['C']);
    expect(rulesOf('export const f = () => window.cyberslots[`webSetBounds`]("s1", null);')).toEqual(['C']);
    expect(rulesOf(`export const f = () => window.cyberslots['webSetBounds' as const]('s1', null);`)).toEqual(['C']);
    expect(rulesOf(`export const f = () => window.cyberslots['webSetBounds' satisfies string]('s1', null);`)).toEqual(['C']);
    expect(rulesOf(`export const f = () => window.cyberslots['web' + 'SetBounds']('s1', null);`)).toEqual(['C']);
    expect(rulesOf('export const f = () => window.cyberslots[`web${"FreezeFrame"}`]("s1");')).toEqual(['C']);
    expect(
      scanSource(
        `export const f = () => { const { webSetBounds: sb } = window.cyberslots; return (webSetBounds)('s1', null); };`,
        'fixture.ts',
      ).map((v) => v.rule),
    ).toEqual(['C', 'C']);
    expect(
      scanSource(
        `export const f = () => { let fn: any; ({ webSetBounds: fn } = window.cyberslots); for ({ webFreezeFrame: fn } of [window.cyberslots]) {} };`,
        'fixture.ts',
      ).map((v) => v.rule),
    ).toEqual(['C', 'C']);
    expect(
      scanSource(
        `import { webSetBounds as sb } from './bridge'; export const f = () => sb('s1', null);`,
        'fixture.ts',
      ).map((v) => v.rule),
    ).toEqual(['C']);
    // 桶文件值重导出（含别名）必须报 C；嵌套带默认值的解构赋值精确计 1 次不随深度翻倍
    expect(
      scanSource(`export { webSetBounds as sb } from './bridge';`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`export { webFreezeFrame } from './bridge';`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`let f: any; ({ a: { b: { webSetBounds: f } = {} } = {} } = obj);`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`let f: any; [{ webSetBounds: f } = {}] = arr;`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    // 三元 / 逻辑 / 空值合并 / 逗号下标与 Reflect.get 动态键提取必须命中 Rule C
    expect(
      scanSource(`export const f = (c: boolean) => window.cyberslots[c ? 'webSetBounds' : 'webFreezeFrame']('s1');`, 'fixture.ts').map(
        (v) => v.rule,
      ),
    ).toEqual(['C', 'C']);
    expect(
      scanSource(`export const f = (k: string) => window.cyberslots[k || 'webSetBounds']('s1', null);`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`export const f = () => window.cyberslots[(0, 'webSetBounds')]('s1', null);`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`export const f = () => Reflect.get(window.cyberslots, 'webSetBounds');`, 'fixture.ts').map((v) => v.rule),
    ).toEqual(['C']);
    expect(
      scanSource(`export const f = (c: boolean) => { const { [c ? 'webSetBounds' : 'other']: sb } = window.cyberslots; return sb; };`, 'fixture.ts').map(
        (v) => v.rule,
      ),
    ).toEqual(['C']);
  });

  it('纯注释、类型导入/导出、类型签名解构形参、类型接口、数组/rest 局部解构、普通对象字面量、in 检查或无关方法名不误报', () => {
    expect(
      scanSource(
        `// webSetBounds & webFreezeFrame
import type { webSetBounds } from './bridge';
export type { webSetBounds as sb } from './bridge';
export { type webFreezeFrame } from './bridge';
type FnSig = ({ webSetBounds }: { webSetBounds: () => void }) => void;
interface Foo { webSetBounds(): void; m({ webFreezeFrame }: { webFreezeFrame: () => void }): void }
declare function ambient({ webSetBounds }: { webSetBounds: () => void }): void;
export const obj = { webSetBounds: () => undefined };
export const arr = (xs: number[]) => { const [webSetBounds] = xs; return webSetBounds; };
export const rest = (x: Record<string, unknown>) => { const { a, ...webSetBounds } = x; return [a, webSetBounds]; };
export const has = 'webSetBounds' in window.cyberslots;
export const x = window.cyberslots?.webPopToggle('s1');`,
        'fixture.ts',
      ),
    ).toEqual([]);
  });

  it('popup/** 仍跳过 Rule A/B，但执行 Rule C 纵深静态检查', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'airspace-guard-popup-'));
    try {
      const root = join(tmp, 'src', 'renderer', 'src');
      mkdirSync(join(root, 'popup'), { recursive: true });
      writeFileSync(
        join(root, 'popup', 'Chrome.tsx'),
        `export function C(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`,
      );
      writeFileSync(
        join(root, 'popup', 'Leak.ts'),
        `export function leak(): void { (window as any).cyberslots.webSetBounds('s1', null); }\n`,
      );
      const res = scanRoot({ root, base: tmp, allowlist: [] });
      expect(res.skippedPopup).toBe(2);
      expect(res.violations.filter((v) => v.file.endsWith('popup/Chrome.tsx'))).toEqual([]);
      expect(res.violations.filter((v) => v.file.endsWith('popup/Leak.ts')).map((v) => v.rule)).toEqual(['C']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('airspace-guard 接线', () => {
  it('--selftest 通过（16 条正/反例含规则 A/B/C、默认门禁、棘轮、allowlist 失效与同签名重复计数）', () => {
    const out = execFileSync(process.execPath, [GUARD, '--selftest'], { encoding: 'utf8' });
    expect(out).toContain('--selftest 通过');
  });

  it('typecheck:web 与 ci-static 都挂上了守卫', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts['typecheck:web']).toContain('node scripts/airspace-guard.mjs');

    const gates = readFileSync(new URL('../scripts/run-gates.mjs', import.meta.url), 'utf8');
    const start = gates.indexOf("'ci-static': [");
    const end = gates.indexOf("'ci-behavior'");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const ciStatic = gates.slice(start, end);
    expect(ciStatic).toContain("'airspace:selftest'");
    expect(ciStatic).toContain("'airspace:allowlist'");
  });
});
