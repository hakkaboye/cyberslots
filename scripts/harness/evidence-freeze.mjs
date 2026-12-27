#!/usr/bin/env node
/**
 * evidence-freeze.mjs — 在 CS_DEV_HOME 被门禁清理前冻结最小必要诊断日志，
 * 原地补齐 perf-summary.json（消除 CS_DEV_HOME 删除导致的 strictViolationsSource=unavailable），
 * 并可导出脱敏、可移植、带 SHA-256 索引的上传 bundle。
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeRun } from './analyze.mjs';
import {
  EVIDENCE_SENSITIVE_KEY_RE,
  HOST_ABS_PATH_RE,
  JWT_TOKEN_RE,
  PAIRING_TICKET_RE,
  PLATFORM_API_KEY_RE,
  PRIVATE_KEY_HEADER_RE,
  readJson,
  ROOT,
  scanAuthSchemeHeaders,
  scanKvSecrets,
  URL_SECRET_QUERY_RE,
  writeJsonAtomic,
} from './common.mjs';

const ALLOW_LOG_RE = /^(?:main|renderer)-\d{4}-\d{2}-\d{2}\.jsonl$/;
const ALLOW_RUN_ROOT_FILES = new Set([
  'manifest.json',
  'actions.ndjson',
  'errors.ndjson',
  'perf.ndjson',
  'timeline.jsonl',
  'perf-summary.json',
  'report.md',
]);
const ALLOW_BUNDLE_ROOT_FILES = new Set(['history.jsonl', 'plan.json']);

function replaceAllInsensitive(text, target, replacement) {
  if (!target) return text;
  const cleaned = target.replace(/[\\/]+$/, '');
  if (!cleaned) return text;
  const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${escaped}(?=$|[\\\\/\\s"'}\\]),;:])`, 'gi'), replacement);
}

function uniqueObjectKey(out, rawKey) {
  if (!Object.prototype.hasOwnProperty.call(out, rawKey)) return rawKey;
  let seq = 2;
  while (Object.prototype.hasOwnProperty.call(out, `${rawKey}#${seq}`)) seq += 1;
  return `${rawKey}#${seq}`;
}

function redactAllLeaves(value, opts) {
  if (typeof value === 'string') return value.length > 0 && value !== '<redacted>' ? '<redacted>' : value;
  if (typeof value === 'number') return '<redacted>';
  if (Array.isArray(value)) return value.map((item) => redactAllLeaves(item, opts));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = uniqueObjectKey(out, redactPlainString(k, opts));
      out[safeKey] = redactAllLeaves(v, opts);
    }
    return out;
  }
  return value;
}

function redactPlainString(raw, { devHome, repoRoot = ROOT, userHome = homedir(), osTmp = tmpdir() } = {}) {
  let text = String(raw ?? '');
  for (const [value, label] of [
    [devHome, '<dev-home>'],
    [repoRoot, '<repo>'],
    [userHome, '<home>'],
    [osTmp, '<tmp>'],
  ]) {
    if (!value) continue;
    text = replaceAllInsensitive(text, value, label);
    text = replaceAllInsensitive(text, value.replace(/\\/g, '/'), label);
    text = replaceAllInsensitive(text, value.replace(/\\/g, '\\\\'), label);
  }
  text = text
    .replace(PRIVATE_KEY_HEADER_RE, '<redacted>');
  text = scanAuthSchemeHeaders(text, 'redact')
    .replace(JWT_TOKEN_RE, '<redacted>')
    .replace(PAIRING_TICKET_RE, '<redacted>')
    .replace(URL_SECRET_QUERY_RE, '$1<redacted>')
    .replace(PLATFORM_API_KEY_RE, '<redacted>');
  text = scanKvSecrets(text, { keyRe: EVIDENCE_SENSITIVE_KEY_RE, mode: 'redact' });
  return text.replace(HOST_ABS_PATH_RE, '<home>');
}

function redactJsonValue(value, opts, jsonStringDepth = 0, nodeDepth = 0) {
  if (nodeDepth > 64) return value;
  if (typeof value === 'string') {
    if (jsonStringDepth < 8) {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(value);
          const redacted = redactJsonValue(parsed, opts, jsonStringDepth + 1, nodeDepth + 1);
          // 仅在真正发生脱敏变化时才重新序列化，避免改写无关大整数精度/排版。
          if (JSON.stringify(redacted) !== JSON.stringify(parsed)) {
            return JSON.stringify(redacted);
          }
          return value;
        } catch {
          // 非合法嵌套 JSON 字符串，回落纯文本脱敏。
        }
      }
    }
    return redactPlainString(value, opts);
  }
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, opts, jsonStringDepth, nodeDepth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = uniqueObjectKey(out, redactPlainString(k, opts));
      if (EVIDENCE_SENSITIVE_KEY_RE.test(k) && v !== null && typeof v !== 'boolean') {
        out[safeKey] = redactAllLeaves(v, opts);
      } else {
        out[safeKey] = redactJsonValue(v, opts, jsonStringDepth, nodeDepth + 1);
      }
    }
    return out;
  }
  return value;
}

async function readRegularUtf8(filePath) {
  const info = await lstat(filePath).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) return undefined;
  return readFile(filePath, 'utf8').catch(() => undefined);
}

async function isRealDir(dirPath) {
  const info = await lstat(dirPath).catch(() => undefined);
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function canonicalOrResolve(target) {
  let cursor = resolve(target);
  const suffix = [];
  for (;;) {
    try {
      const real = realpathSync.native(cursor);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(target);
      suffix.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

function isSameOrParentPath(parent, child) {
  const p = process.platform === 'win32' ? canonicalOrResolve(parent).toLowerCase() : canonicalOrResolve(parent);
  const c = process.platform === 'win32' ? canonicalOrResolve(child).toLowerCase() : canonicalOrResolve(child);
  const rel = relative(p, c);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

async function ensureSafeOutputDir(dirPath) {
  const info = await lstat(dirPath).catch(() => undefined);
  if (info?.isSymbolicLink()) throw new Error(`Refusing to write through symlink directory: ${dirPath}`);
  await mkdir(dirPath, { recursive: true });
}

/**
 * 脱敏文本日志/清单：JSON/JSONL 优先解析后逐字段脱敏以严格保持 JSON 合法性，
 * 非 JSON 行再走转义安全的字符串级占位替换。
 */
export function redactEvidenceText(raw, opts = {}) {
  const text = String(raw ?? '');
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const formatted = JSON.stringify(redactJsonValue(parsed, opts), null, trimmed.includes('\n') ? 2 : undefined);
      return text.endsWith('\n') ? `${formatted}\n` : formatted;
    } catch {
      // 可能是 JSONL 多行流，下面逐行解析脱敏。
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => {
      const lineTrimmed = line.trim();
      if (lineTrimmed.startsWith('{') || lineTrimmed.startsWith('[')) {
        try {
          return JSON.stringify(redactJsonValue(JSON.parse(line), opts));
        } catch {
          return redactPlainString(line, opts);
        }
      }
      return redactPlainString(line, opts);
    })
    .join('\n');
}

/**
 * 仅拷贝允许上传的日志（userdata/logs/{main,renderer}-*.jsonl 与 bootstrap.log），
 * 严禁拷贝 instance.json、settings.json、cert/key、token 或完整 userdata。
 */
export async function freezeProfileLogs({ profileDir, profile, runsDir, devHome, runDirs = [] }) {
  const copied = [];
  if (!profileDir || !runsDir || !(await isRealDir(profileDir))) return copied;
  const collectedDir = join(runsDir, 'collected-logs', profile);
  const sources = [];
  const userdataDir = join(profileDir, 'userdata');
  const logsDir = join(userdataDir, 'logs');
  if ((await isRealDir(userdataDir)) && (await isRealDir(logsDir))) {
    const logEntries = await readdir(logsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of logEntries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (ALLOW_LOG_RE.test(entry.name)) {
        sources.push({ src: join(logsDir, entry.name), name: entry.name });
      }
    }
  }
  const bootstrapFile = join(profileDir, 'bootstrap.log');
  const bootstrapInfo = await lstat(bootstrapFile).catch(() => undefined);
  if (bootstrapInfo && !bootstrapInfo.isSymbolicLink() && bootstrapInfo.isFile()) {
    sources.push({ src: bootstrapFile, name: 'bootstrap.log' });
  }
  if (sources.length === 0) return copied;
  if (!(await isRealDir(runsDir))) return copied;
  await ensureSafeOutputDir(join(runsDir, 'collected-logs'));
  await ensureSafeOutputDir(collectedDir);
  for (const item of sources) {
    const raw = await readRegularUtf8(item.src);
    if (raw === undefined) continue;
    const redacted = redactEvidenceText(raw, { devHome });
    const dest = join(collectedDir, item.name);
    await writeFile(dest, redacted, 'utf8');
    copied.push(dest);
    for (const runDir of runDirs) {
      if (!(await isRealDir(runDir))) continue;
      const targetDir = join(runDir, 'logs');
      await ensureSafeOutputDir(targetDir);
      await writeFile(join(targetDir, item.name), redacted, 'utf8');
    }
  }
  return copied;
}

async function listRunDirs(runsDir) {
  const entries = await readdir(runsDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('run-'))
    .map((entry) => join(runsDir, entry.name))
    .sort();
}

async function sha256File(filePath) {
  const bytes = await readFile(filePath);
  return { size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function collectBundleFiles(dir, rootDir = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectBundleFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (rel === 'bundle-index.json') continue;
      out.push({ full, rel });
    }
  }
  return out;
}

/**
 * 导出脱敏、可移植的上传 bundle，并生成 SHA-256 索引（bundle-index.json）。
 */
/**
 * 校验导出 bundleDir 的安全性（可单测）：
 * - 拒绝 runsDir 本身或其祖先、ROOT 本身或其祖先、devHome 重叠目录；
 * - 若 bundleDir 位于 ROOT 内部，则必须严格位于 runsDir 之下（放行本地/默认 `<ROOT>/.dev/test-runs/<run>/upload`，拒绝 `<ROOT>/src`）；
 * - 禁止覆盖 runsDir 下的受保护输入项（run-* / collected-logs / plan.json / history.jsonl / vitest-results*.json）。
 * @param {{ runsDir: string, bundleDir: string, devHome?: string }} params
 */
export function assertSafeBundleTarget({ runsDir, bundleDir, devHome }) {
  const resolvedRuns = resolve(runsDir);
  const resolvedBundle = resolve(bundleDir);
  if (
    isSameOrParentPath(resolvedBundle, resolvedRuns) ||
    isSameOrParentPath(resolvedBundle, ROOT) ||
    (devHome && (isSameOrParentPath(resolvedBundle, devHome) || isSameOrParentPath(devHome, resolvedBundle)))
  ) {
    throw new Error(`Refusing to overwrite unsafe bundleDir: ${resolvedBundle}`);
  }
  const relInsideRuns = relative(canonicalOrResolve(resolvedRuns), canonicalOrResolve(resolvedBundle));
  const insideRuns = Boolean(relInsideRuns) && relInsideRuns !== '..' && !relInsideRuns.startsWith('../') && !relInsideRuns.startsWith('..\\') && !isAbsolute(relInsideRuns);
  if (isSameOrParentPath(ROOT, resolvedBundle) && !insideRuns) {
    throw new Error(`Refusing to overwrite unsafe bundleDir inside repository outside runsDir: ${resolvedBundle}`);
  }
  if (insideRuns) {
    const topSegLower = relInsideRuns.split(/[\\/]/)[0].toLowerCase();
    if (
      topSegLower === 'collected-logs' ||
      topSegLower.startsWith('run-') ||
      ALLOW_BUNDLE_ROOT_FILES.has(topSegLower) ||
      /^vitest-results.*\.json$/i.test(topSegLower)
    ) {
      throw new Error(`Refusing to overwrite runsDir subdirectory as bundleDir: ${resolvedBundle}`);
    }
  }
  return { resolvedRuns, resolvedBundle };
}

export async function exportSanitizedBundle({ runsDir, bundleDir, devHome }) {
  if (!(await isRealDir(runsDir))) throw new Error(`Unsafe or missing runsDir: ${runsDir}`);
  const bundleStat = await lstat(bundleDir).catch(() => undefined);
  if (bundleStat?.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink bundleDir: ${bundleDir}`);
  const { resolvedBundle } = assertSafeBundleTarget({ runsDir, bundleDir, devHome });
  await rm(resolvedBundle, { recursive: true, force: true });
  await mkdir(resolvedBundle, { recursive: true });
  const entries = await readdir(runsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && !entry.isSymbolicLink() && (ALLOW_BUNDLE_ROOT_FILES.has(entry.name) || /^vitest-results.*\.json$/.test(entry.name))) {
      const raw = await readRegularUtf8(join(runsDir, entry.name));
      if (raw !== undefined) await writeFile(join(bundleDir, entry.name), redactEvidenceText(raw, { devHome }), 'utf8');
      continue;
    }
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name === 'collected-logs') {
      const profiles = await readdir(join(runsDir, 'collected-logs'), { withFileTypes: true }).catch(() => []);
      for (const pEntry of profiles) {
        if (!pEntry.isDirectory() || pEntry.isSymbolicLink()) continue;
        const srcProfileDir = join(runsDir, 'collected-logs', pEntry.name);
        const destProfileDir = join(bundleDir, 'collected-logs', pEntry.name);
        const files = await readdir(srcProfileDir, { withFileTypes: true }).catch(() => []);
        for (const fileEntry of files) {
          if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
          const fileName = fileEntry.name;
          if (!ALLOW_LOG_RE.test(fileName) && fileName !== 'bootstrap.log') continue;
          const raw = await readRegularUtf8(join(srcProfileDir, fileName));
          if (raw === undefined) continue;
          await mkdir(destProfileDir, { recursive: true });
          await writeFile(join(destProfileDir, fileName), redactEvidenceText(raw, { devHome }), 'utf8');
        }
      }
      continue;
    }
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith('run-')) {
      const srcRun = join(runsDir, entry.name);
      const destRun = join(bundleDir, entry.name);
      await mkdir(destRun, { recursive: true });
      for (const fileName of ALLOW_RUN_ROOT_FILES) {
        const srcFile = join(srcRun, fileName);
        const raw = await readRegularUtf8(srcFile);
        if (raw === undefined) continue;
        if (fileName === 'manifest.json') {
          let serialized;
          try {
            const manifest = JSON.parse(raw);
            if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
              const sanitized = {
                ...manifest,
                profileDir: '<frozen>',
                canonicalUserData: '<frozen>',
                logsBundled: true,
              };
              serialized = redactEvidenceText(JSON.stringify(sanitized, null, 2), { devHome });
            } else {
              // 合法 JSON 但非对象（[] / "str" / null）保留脱敏原文，避免静默强转成对象掩盖损坏。
              serialized = redactEvidenceText(raw, { devHome });
            }
          } catch {
            // 源 manifest.json 损坏时保留脱敏原文，交由 evidence-guard 报 manifest-invalid-json。
            serialized = redactEvidenceText(raw, { devHome });
          }
          await writeFile(join(destRun, fileName), serialized, 'utf8');
        } else {
          await writeFile(join(destRun, fileName), redactEvidenceText(raw, { devHome }), 'utf8');
        }
      }
      const artifactsDir = join(srcRun, 'artifacts');
      if (await isRealDir(artifactsDir)) {
        const copyPngs = async (fromDir, toDir) => {
          const entriesInDir = await readdir(fromDir, { withFileTypes: true }).catch(() => []);
          for (const item of entriesInDir) {
            if (item.isSymbolicLink()) continue;
            const srcItem = join(fromDir, item.name);
            const destItem = join(toDir, item.name);
            if (item.isDirectory()) {
              await copyPngs(srcItem, destItem);
            } else if (item.isFile() && extname(item.name).toLowerCase() === '.png') {
              await mkdir(toDir, { recursive: true });
              await copyFile(srcItem, destItem);
            }
          }
        };
        await copyPngs(artifactsDir, join(destRun, 'artifacts'));
      }
      const runLogsDir = join(srcRun, 'logs');
      if (await isRealDir(runLogsDir)) {
        const logEntries = await readdir(runLogsDir, { withFileTypes: true }).catch(() => []);
        for (const logEntry of logEntries) {
          if (!logEntry.isFile() || logEntry.isSymbolicLink()) continue;
          const name = logEntry.name;
          if (!ALLOW_LOG_RE.test(name) && name !== 'bootstrap.log') continue;
          const raw = await readRegularUtf8(join(runLogsDir, name));
          if (raw === undefined) continue;
          await mkdir(join(destRun, 'logs'), { recursive: true });
          await writeFile(join(destRun, 'logs', name), redactEvidenceText(raw, { devHome }), 'utf8');
        }
      }
    }
  }
  const bundleFiles = (await collectBundleFiles(bundleDir)).sort((a, b) => a.rel.localeCompare(b.rel));
  const files = [];
  for (const item of bundleFiles) {
    const digest = await sha256File(item.full);
    files.push({ file: item.rel, size: digest.size, sha256: digest.sha256 });
  }
  const index = {
    version: 1,
    generatedAt: new Date().toISOString(),
    files,
  };
  await writeJsonAtomic(join(bundleDir, 'bundle-index.json'), index);
  return index;
}

/**
 * 在 CS_DEV_HOME 删除前遍历全部 profile 冻结允许上传日志、回填分析摘要并可选导出上传 bundle。
 */
export async function freezeHarnessEvidenceFromDevHome({ devHome, runsDir, exportBundleDir } = {}) {
  const result = { frozenProfiles: 0, copiedFiles: 0, analyzedRuns: 0, bundleFiles: 0 };
  if (!runsDir) return result;
  const runDirs = await listRunDirs(runsDir);
  const runsByProfile = new Map();
  for (const runDir of runDirs) {
    const manifest = await readJson(join(runDir, 'manifest.json'), undefined);
    const profile = manifest?.profile;
    if (typeof profile === 'string' && profile) {
      const list = runsByProfile.get(profile) ?? [];
      list.push(runDir);
      runsByProfile.set(profile, list);
    }
  }
  if (devHome && (await isRealDir(devHome))) {
    const repoEntries = await readdir(devHome, { withFileTypes: true }).catch(() => []);
    for (const repoEntry of repoEntries) {
      if (!repoEntry.isDirectory()) continue;
      const repoDir = join(devHome, repoEntry.name);
      const profileEntries = await readdir(repoDir, { withFileTypes: true }).catch(() => []);
      for (const profileEntry of profileEntries) {
        if (!profileEntry.isDirectory() || profileEntry.name === 'locks' || profileEntry.name === 'backups') continue;
        const profileDir = join(repoDir, profileEntry.name);
        const copied = await freezeProfileLogs({
          profileDir,
          profile: profileEntry.name,
          runsDir,
          devHome,
          runDirs: runsByProfile.get(profileEntry.name) ?? [],
        });
        if (copied.length > 0) {
          result.frozenProfiles += 1;
          result.copiedFiles += copied.length;
        }
      }
    }
  }
  for (const runDir of runDirs) {
    await analyzeRun(runDir).catch(() => undefined);
    result.analyzedRuns += 1;
  }
  if (exportBundleDir) {
    const index = await exportSanitizedBundle({ runsDir, bundleDir: exportBundleDir, devHome });
    result.bundleFiles = index.files.length;
  }
  return result;
}

async function selftest() {
  const temp = await mkdtemp(join(tmpdir(), 'cs-evidence-freeze-'));
  try {
    const devHome = join(temp, 'dev-home');
    const runsDir = join(temp, 'runs');
    const bundleDir = join(temp, 'upload');
    const profileDir = join(devHome, 'repo-abc123', 'e2e-1');
    const runDir = join(runsDir, 'run-1');
    await mkdir(join(profileDir, 'userdata', 'logs'), { recursive: true });
    await mkdir(join(runDir, 'artifacts'), { recursive: true });
    await writeFile(join(profileDir, 'instance.json'), '{"token":"secret-token-xyz"}');
    await writeFile(join(profileDir, 'userdata', 'settings.json'), '{"apiKey":"sk-1234567890abcdef"}');
    await writeFile(
      join(profileDir, 'userdata', 'logs', 'main-2026-01-01.jsonl'),
      `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', scope: 'perf.ipc', msg: 'perf.strict', data: { path: profileDir, auth: 'Bearer abcdef123456' } })}\n`,
    );
    await writeFile(join(profileDir, 'bootstrap.log'), `starting from ${profileDir} pairingCode: "123456"\n`);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    await writeFile(join(runDir, 'artifacts', 'fail.png'), pngBytes);
    await writeFile(join(runDir, 'actions.ndjson'), '{"at":"2026-01-01T00:00:00Z","action":"a","ok":false}\n');
    await writeFile(join(runDir, 'errors.ndjson'), '{"at":"2026-01-01T00:00:00Z","action":"a","signature":"Error: boom","expected":false}\n');
    await writeFile(join(runDir, 'perf.ndjson'), '{"at":"2026-01-01T00:00:00Z","ipc":[]}\n');
    await writeFile(
      join(runDir, 'manifest.json'),
      JSON.stringify({
        runId: 'run-1',
        profile: 'e2e-1',
        startedAt: '2025-12-31T23:00:00.000Z',
        finishedAt: '2026-01-01T01:00:00.000Z',
        profileDir,
        canonicalUserData: join(profileDir, 'userdata'),
        artifacts: ['artifacts/fail.png'],
        artifactRecords: [{
          file: 'artifacts/fail.png',
          size: pngBytes.byteLength,
          sha256: createHash('sha256').update(pngBytes).digest('hex'),
        }],
      }),
    );
    const frozen = await freezeHarnessEvidenceFromDevHome({ devHome, runsDir, exportBundleDir: bundleDir });
    // 删除 devHome 模拟门禁退出，确认冻结日志与脱敏 bundle 仍可完整诊断。
    await rm(devHome, { recursive: true, force: true });
    if (frozen.frozenProfiles !== 1 || frozen.copiedFiles !== 2 || frozen.analyzedRuns !== 1) {
      throw new Error(`unexpected freeze result: ${JSON.stringify(frozen)}`);
    }
    const summary = await readJson(join(bundleDir, 'run-1', 'perf-summary.json'));
    if (summary.strictViolations !== 1 || summary.strictViolationsSource !== 'bundled-logs') {
      throw new Error(`strict violations lost after devHome deletion: ${JSON.stringify(summary)}`);
    }
    const bundledManifest = await readFile(join(bundleDir, 'run-1', 'manifest.json'), 'utf8');
    if (bundledManifest.includes(temp) || !bundledManifest.includes('<frozen>')) {
      throw new Error(`bundle manifest leaked host path: ${bundledManifest}`);
    }
    const bundledLog = await readFile(join(bundleDir, 'collected-logs', 'e2e-1', 'main-2026-01-01.jsonl'), 'utf8');
    if (bundledLog.includes('abcdef123456') || bundledLog.includes(temp)) {
      throw new Error(`bundle log leaked secret or host path: ${bundledLog}`);
    }
    const bundledBootstrap = await readFile(join(bundleDir, 'collected-logs', 'e2e-1', 'bootstrap.log'), 'utf8');
    if (!bundledBootstrap.includes('<dev-home>') || !bundledBootstrap.includes('<redacted>')) {
      throw new Error(`bundle bootstrap log was not redacted: ${bundledBootstrap}`);
    }
    const index = await readJson(join(bundleDir, 'bundle-index.json'));
    if (index.files.some((item) => item.file.includes('instance.json') || item.file.includes('settings.json'))) {
      throw new Error(`forbidden file leaked into bundle: ${JSON.stringify(index.files)}`);
    }
    const jsonSamples = [
      '{"pairingCode":null}',
      '{"msg":"pairingCode: \\"123456\\""}',
      '{"msg":"CS_HARNESS_TOKEN=\\"secret123\\""}',
      '{"msg":"\\"eyJaaaaaaaa.bbbb.cccc\\""}',
      '{"msg":"cyberslots-pair:v1:abcDEF_123-456"}',
      '{"path":"C:\\\\Users\\\\RUNNER~1\\\\AppData\\\\Local\\\\Temp\\\\x"}',
      '{"deviceToken":"dev-tok-999","secret":{"nested":"s123"}}',
      '{"msg":"{CS_HARNESS_TOKEN=secret123}"}',
    ];
    for (const sample of jsonSamples) {
      const out = redactEvidenceText(sample, { devHome });
      JSON.parse(out);
      for (const leak of ['123456', 'secret123', 'eyJaaaaaaaa', 'abcDEF_123-456', 'RUNNER~1']) {
        if (out.includes(leak)) throw new Error(`redactEvidenceText leaked ${leak}: ${out}`);
      }
    }
    console.log('evidence-freeze --selftest: OK（删除 devHome 前冻结日志 + bootstrap.log、JSONL 安全脱敏、配对码与 Windows 路径、排除敏感文件、SHA-256 索引有效）');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const readFlag = (flag) => {
    const idx = process.argv.indexOf(flag);
    if (idx < 0) return undefined;
    const val = process.argv[idx + 1];
    if (!val || val.trim() === '' || val.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return resolve(val);
  };
  const devHome = readFlag('--dev-home') ?? (process.env.CS_DEV_HOME?.trim() || undefined);
  const runsDir = readFlag('--runs-dir') ?? (process.env.CS_HARNESS_RUNS_DIR?.trim() || undefined);
  const exportBundleDir = readFlag('--bundle-dir');
  if (!runsDir) throw new Error('evidence-freeze requires --runs-dir or CS_HARNESS_RUNS_DIR');
  const result = await freezeHarnessEvidenceFromDevHome({ devHome, runsDir, exportBundleDir });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[evidence-freeze] ${error.message}`);
    process.exitCode = 1;
  });
}
