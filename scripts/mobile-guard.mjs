/**
 * 移动端产物新鲜度判定（纯决策 + FS 采集分离）。
 *
 * 背景：electron-builder.yml 的 extraResources 把 `mobile/dist` 拷进产物的
 * `relay-server/mobile`（局域网直连 Web 访问），但 mobile/dist 是**未跟踪的构建
 * 产物**（.gitignore 的 `dist/`），dist.mjs 自己也不构建它。于是「改了 mobile/src
 * 却没重跑 build:mobile」会静默打出旧手机端 —— 产物看着一切正常，错误无声无息。
 *
 * 判据是 mtime 比较 + `version.json` 指纹（version / channel）对账，坑都在采集侧：
 *   1. **构建时刻不能取 `mobile/dist` 的目录 mtime** —— 目录 mtime 只在增删条目时
 *      更新，vite 重写已有文件不动它。实测重建后目录 mtime 仍是旧值，会把「刚构建
 *      完」误判成落后。必须取目录内**最新文件**的时间。
 *   2. **输入时刻要含构建配置** —— 只盯 src 会漏掉 vite.config.ts / index.html /
 *      tsconfig.json 这类改了就影响产物的文件。
 *   3. **mtime 不感知环境变量与「内容回退」** —— 切分支/切 `CS_BUILD_CHANNEL` 不会改
 *      源码 mtime（git checkout 把文件 mtime 刷成现在反而太新，`npm version` 改根
 *      `package.json` 后旧 `version.json` 的 version 也不等于新值），故必须读
 *      `mobile/dist/version.json` 与当前根 `package.json.version` / `resolveBuildChannel()` 比对。
 *
 * 决策部分（decideMobileStaleness）是纯函数，直接覆盖各分支；采集部分
 * （collectMobileStaleness）只做 FS 读取，不含判断。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { resolveBuildChannel } from './lib/buildChannel.mjs';

/** 源码输入目录（递归取最新 mtime）。 */
export const MOBILE_INPUT_DIRS = [
  'mobile/src',
  'src/shared',
  // 跨端共享表现层：共享组件的任何改动都会进移动端产物（vite 打包），漏登记等于
  // 「改了 shared-ui 却静默打出旧手机端」。
  'src/shared-ui',
  // vite 把 public/ 原样拷进 dist（manifest.json、sw.js、全部 icon/splash）。
  // 这是移动端最高频的编辑面之一，漏掉它等于「改了图标/SW 却静默打出旧产物」。
  'mobile/public',
  // build 的第一步就是 node scripts/gen-icons.mjs，它会重写 public/*.png。
  'mobile/scripts',
];

/** 构建配置输入（改了同样影响产物，取文件自身 mtime）。 */
export const MOBILE_INPUT_FILES = [
  // 手机端版本号真源是仓库根 package.json（不是 mobile/package.json 的 1.0.0 占位）。
  'package.json',
  'mobile/package.json',
  'mobile/index.html',
  'mobile/vite.config.ts',
  'mobile/tsconfig.json',
  // tailwind 主题令牌决定全部 CSS 产物；postcss 被 vite 自动加载，影响同样面。
  'mobile/tailwind.config.ts',
  'mobile/postcss.config.js',
  // 构建来源通道判据（缺省 local / release 流水线 release）变了，产物内 __BUILD_CHANNEL__ 也变。
  'scripts/lib/buildChannel.mjs',
];

/** 递归取目录内最新 mtime（毫秒）；目录不存在返回 0。跳过嵌套产物目录。 */
export function newestMtime(root, relDir) {
  let newest = 0;
  const walk = (p) => {
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(p, e.name);
      if (e.isDirectory()) {
        // node_modules 是依赖（时间与产物无关），dist 是产物自身（会自我比较）。
        if (e.name === 'node_modules' || e.name === 'dist') continue;
        walk(full);
        continue;
      }
      try {
        const m = statSync(full).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* 读取竞态（文件被并发删除）：忽略该条目 */
      }
    }
  };
  walk(resolve(root, relDir));
  return newest;
}

/**
 * 纯决策：产物是否落后。
 * @param {{ outIndexExists: boolean, builtMs: number, inputs: { path: string, mtimeMs: number }[], expected?: { version?: string | null, channel?: string | null }, actual?: { version?: string | null, channel?: string | null } | null }} facts
 * @returns {string | null} 落后原因（人话，含具体路径与时间）；新鲜返回 null
 */
export function decideMobileStaleness({ outIndexExists, builtMs, inputs, expected, actual }) {
  if (!outIndexExists) return '缺 mobile/dist（从未构建）';
  if (!builtMs) return 'mobile/dist 为空或不可读';
  // 只有显式传入 expected（调用方关心版本/通道对账，如 collectMobileStaleness）才启用指纹校验：
  // 纯 mtime 单测与只看文件时间的调用方传 expected 即可，老调用不传 expected 保持纯 mtime 语义。
  if (expected) {
    if (!actual) return '缺 mobile/dist/version.json 或内容不可解析（无法核对版本与构建来源）';
    const mismatches = [];
    if (expected.version != null && actual.version !== expected.version) {
      mismatches.push(`version=${JSON.stringify(actual.version ?? null)} ≠ 期望 ${JSON.stringify(expected.version)}`);
    }
    if (expected.channel != null && actual.channel !== expected.channel) {
      mismatches.push(`channel=${JSON.stringify(actual.channel ?? null)} ≠ 期望 ${JSON.stringify(expected.channel)}`);
    }
    if (mismatches.length > 0) {
      return `mobile/dist 版本/构建来源与当前构建目标不符（${mismatches.join('，')}）`;
    }
  }
  let newest = 0;
  let newestPath = '';
  for (const { path: p, mtimeMs } of inputs) {
    if (mtimeMs > newest) {
      newest = mtimeMs;
      newestPath = p;
    }
  }
  if (newest > builtMs) {
    return `mobile/dist 落后于 ${newestPath}（产物 ${new Date(builtMs).toISOString()} < 源 ${new Date(newest).toISOString()}）`;
  }
  return null;
}

/**
 * 采集真实仓库事实并决策。返回落后原因或 null。
 * @param {string} root 仓库根目录
 * @param {{ env?: NodeJS.ProcessEnv }} [options] 可注入 env（测试 `CS_BUILD_CHANNEL` 切换，不污染进程环境）
 */
export function collectMobileStaleness(root, options = {}) {
  const env = options.env ?? process.env;
  const outDir = resolve(root, 'mobile/dist');
  const outIndexExists = existsSync(resolve(outDir, 'index.html'));
  const builtMs = outIndexExists ? newestMtime(root, 'mobile/dist') : 0;
  const inputs = [];
  for (const rel of [...MOBILE_INPUT_DIRS, ...MOBILE_INPUT_FILES]) {
    const full = resolve(root, rel);
    try {
      const st = statSync(full);
      inputs.push({ path: rel, mtimeMs: st.isDirectory() ? newestMtime(root, rel) : st.mtimeMs });
    } catch {
      /* 输入缺失（如精简检出）：跳过该条，不影响其余判定 */
    }
  }

  let expectedVersion = null;
  try {
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version) expectedVersion = pkg.version;
  } catch {
    /* 根 package.json 读不到时退回纯 mtime 判定（最小化精简环境） */
  }

  let actual = null;
  try {
    const verRaw = JSON.parse(readFileSync(resolve(outDir, 'version.json'), 'utf8'));
    if (verRaw && typeof verRaw === 'object') actual = verRaw;
  } catch {
    /* version.json 缺失/损坏 → actual=null，交由 decide 判落后 */
  }

  return decideMobileStaleness({
    outIndexExists,
    builtMs,
    inputs,
    expected: { version: expectedVersion, channel: resolveBuildChannel(env) },
    actual,
  });
}
