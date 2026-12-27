#!/usr/bin/env node
/**
 * evidence-guard.mjs — 上传前 E2E 证据包隐私与可移植性扫描门禁。
 * 拦截：敏感文件（instance.json / settings.json / cert / key / token）、非法扩展名、
 * 配对码 / Bearer / API key / JWT / 私钥、宿主绝对路径、以及 SHA-256 / 大小 / 索引完整性篡改。
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EVIDENCE_SENSITIVE_KEY_RE,
  HOST_ABS_PATH_RE,
  JWT_TOKEN_RE,
  PAIRING_TICKET_RE,
  PLATFORM_API_KEY_RE,
  PRIVATE_KEY_HEADER_RE,
  scanAuthSchemeHeaders,
  scanKvSecrets,
  URL_SECRET_QUERY_RE,
} from './common.mjs';

const ALLOWED_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.md', '.png', '.log']);
const TEXT_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.md', '.log']);
const FORBIDDEN_FILENAMES = [
  /^instance\.json$/i,
  /^supervisor\.json$/i,
  /^settings\.json$/i,
  /^mobile-sim\.json$/i,
  /\.lock\.json$/i,
  /\.pem$/i,
  /\.key$/i,
  /^token/i,
];

function isEscapeRelative(rel) {
  const posix = String(rel ?? '').replace(/\\/g, '/');
  return !posix || posix === '..' || posix.startsWith('../') || isAbsolute(rel) || isAbsolute(posix) || /^[A-Za-z]:/.test(posix);
}

function safeDetailPath(value) {
  return scanKvSecrets(scanAuthSchemeHeaders(String(value ?? ''), 'redact'), { keyRe: EVIDENCE_SENSITIVE_KEY_RE, mode: 'redact' })
    .replace(PRIVATE_KEY_HEADER_RE, '<redacted>')
    .replace(JWT_TOKEN_RE, '<redacted>')
    .replace(PAIRING_TICKET_RE, '<redacted>')
    .replace(PLATFORM_API_KEY_RE, '<redacted>')
    .replace(URL_SECRET_QUERY_RE, '$1<redacted>')
    .replace(HOST_ABS_PATH_RE, '<home>');
}

function detectPlainSecretRules(text, outSet) {
  if (new RegExp(PRIVATE_KEY_HEADER_RE.source).test(text)) outSet.add('private-key');
  if (scanAuthSchemeHeaders(text, 'detect')) outSet.add('bearer-token');
  if (new RegExp(JWT_TOKEN_RE.source).test(text)) outSet.add('jwt');
  if (new RegExp(PAIRING_TICKET_RE.source, 'i').test(text)) outSet.add('pairing-ticket');
  if (new RegExp(PLATFORM_API_KEY_RE.source).test(text)) outSet.add('api-key');
  const queryRe = new RegExp(URL_SECRET_QUERY_RE.source, URL_SECRET_QUERY_RE.flags);
  for (const m of text.matchAll(queryRe)) {
    if (m[2] && m[2] !== '<redacted>') {
      outSet.add('pairing-url-query');
      break;
    }
  }
  if (scanKvSecrets(text, { keyRe: EVIDENCE_SENSITIVE_KEY_RE, mode: 'detect' })) {
    outSet.add('sensitive-field');
  }
  if (new RegExp(HOST_ABS_PATH_RE.source, 'i').test(text)) outSet.add('host-absolute-path');
}

function hasUnredactedLeaf(value) {
  if (typeof value === 'string') return value.length > 0 && value !== '<redacted>';
  if (typeof value === 'number') return true;
  if (Array.isArray(value)) return value.some((item) => hasUnredactedLeaf(item));
  if (value && typeof value === 'object') return Object.values(value).some((v) => hasUnredactedLeaf(v));
  return false;
}

function checkSensitiveObjectKeys(value, outSet, nodeDepth = 0) {
  if (nodeDepth > 64) return;
  if (Array.isArray(value)) {
    for (const item of value) checkSensitiveObjectKeys(item, outSet, nodeDepth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      detectPlainSecretRules(k, outSet);
      checkSensitiveObjectKeys(v, outSet, nodeDepth + 1);
    }
  }
}

function detectJsonSecretRules(value, outSet, jsonStringDepth = 0, nodeDepth = 0) {
  if (nodeDepth > 64) return;
  if (typeof value === 'string') {
    if (jsonStringDepth < 8) {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          detectJsonSecretRules(JSON.parse(value), outSet, jsonStringDepth + 1, nodeDepth + 1);
          return;
        } catch {
          // 非合法嵌套 JSON 字符串，回落纯文本检测。
        }
      }
    }
    detectPlainSecretRules(value, outSet);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) detectJsonSecretRules(item, outSet, jsonStringDepth, nodeDepth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      detectPlainSecretRules(k, outSet);
      if (EVIDENCE_SENSITIVE_KEY_RE.test(k) && v !== null && typeof v !== 'boolean') {
        if (hasUnredactedLeaf(v)) outSet.add('sensitive-field');
        checkSensitiveObjectKeys(v, outSet, nodeDepth + 1);
      } else {
        detectJsonSecretRules(v, outSet, jsonStringDepth, nodeDepth + 1);
      }
    }
  }
}

/**
 * 与 redactEvidenceText 完全对称的检测入口：
 * 合法 JSON / JSONL 逐字段解转义后检测（彻底根治 `Bearer \"<redacted>\"` / `Bearer <redacted>\n...` 假阳性），
 * 非 JSON 文本或损坏行回落原始文本级检测，保证零漏报。
 */
function detectSecretRules(text) {
  const hits = new Set();
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      detectJsonSecretRules(JSON.parse(text), hits);
      return [...hits];
    } catch {
      // 可能是 JSONL 多行流，下面逐行检测。
    }
  }
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const lineTrimmed = line.trim();
    if (!lineTrimmed) continue;
    if (lineTrimmed.startsWith('{') || lineTrimmed.startsWith('[')) {
      try {
        detectJsonSecretRules(JSON.parse(line), hits);
        continue;
      } catch {
        // 损坏 JSON 行走原始文本级检测。
      }
    }
    detectPlainSecretRules(line, hits);
  }
  return [...hits];
}

async function walkFiles(dir, rootDir = dir, out = [], symlinks = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      symlinks.push(relative(rootDir, full).replace(/\\/g, '/'));
    } else if (entry.isDirectory()) {
      await walkFiles(full, rootDir, out, symlinks);
    } else if (entry.isFile()) {
      out.push({ full, rel: relative(rootDir, full).replace(/\\/g, '/') });
    }
  }
  return { files: out, symlinks };
}

export async function scanEvidenceBundle(bundleDir) {
  const resolvedBundle = resolve(bundleDir);
  const rootInfo = await lstat(resolvedBundle).catch(() => undefined);
  if (!rootInfo) return { ok: false, filesScanned: 0, violations: [{ file: '', rule: 'bundle-missing', detail: 'bundle directory does not exist' }] };
  if (rootInfo.isSymbolicLink()) return { ok: false, filesScanned: 0, violations: [{ file: '', rule: 'symlink-forbidden', detail: 'bundle root must be a real directory' }] };
  if (!rootInfo.isDirectory()) return { ok: false, filesScanned: 0, violations: [{ file: '', rule: 'bundle-not-directory', detail: 'bundle root must be a directory' }] };
  const { files, symlinks } = await walkFiles(resolvedBundle);
  if (files.length === 0 && symlinks.length === 0) return { ok: false, filesScanned: 0, violations: [{ file: '', rule: 'bundle-empty', detail: 'bundle directory is empty' }] };
  const violations = symlinks.map((rel) => ({ file: rel, rule: 'symlink-forbidden', detail: 'symbolic link in bundle' }));
  const fileSet = new Map(files.map((item) => [item.rel, item.full]));

  for (const item of files) {
    const name = basename(item.rel);
    if (FORBIDDEN_FILENAMES.some((re) => re.test(name))) {
      violations.push({ file: item.rel, rule: 'forbidden-file', detail: name });
      continue;
    }
    const ext = extname(name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      violations.push({ file: item.rel, rule: 'disallowed-extension', detail: ext || '(none)' });
      continue;
    }
    if (TEXT_EXTENSIONS.has(ext)) {
      const text = await readFile(item.full, 'utf8');
      for (const ruleId of detectSecretRules(text)) {
        // 零回显：只报规则 ID 与文件名，不把疑似敏感原文打进日志。
        violations.push({ file: item.rel, rule: ruleId, detail: 'matched redacted pattern' });
      }
      if (name === 'manifest.json' && /^run-[^/]+\/manifest\.json$/.test(item.rel)) {
        let manifest;
        try {
          manifest = JSON.parse(text);
        } catch {
          violations.push({ file: item.rel, rule: 'manifest-invalid-json', detail: 'cannot parse JSON' });
          continue;
        }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
          violations.push({ file: item.rel, rule: 'manifest-invalid-json', detail: 'manifest must be a JSON object' });
          continue;
        }
        const runDir = resolve(item.full, '..');
        const records = manifest.artifactRecords ?? [];
        if (!Array.isArray(records)) {
          violations.push({ file: item.rel, rule: 'artifact-invalid-record', detail: 'artifactRecords must be an array' });
          continue;
        }
        for (const record of records) {
          if (typeof record?.file !== 'string' || !record.file) {
            violations.push({ file: item.rel, rule: 'artifact-invalid-record', detail: 'missing file field' });
            continue;
          }
          if (record.external === true && record.file.startsWith('<external>/') && !record.file.replace(/\\/g, '/').split('/').includes('..')) continue;
          const posixFile = record.file.replace(/\\/g, '/');
          if (isEscapeRelative(posixFile)) {
            violations.push({ file: item.rel, rule: 'artifact-non-portable-path', detail: safeDetailPath(record.file) });
            continue;
          }
          const target = resolve(runDir, posixFile);
          const relInRun = relative(runDir, target).replace(/\\/g, '/');
          if (isEscapeRelative(relInRun)) {
            violations.push({ file: item.rel, rule: 'artifact-non-portable-path', detail: safeDetailPath(record.file) });
            continue;
          }
          const relTarget = relative(bundleDir, target).replace(/\\/g, '/');
          if (!fileSet.has(relTarget)) {
            violations.push({ file: item.rel, rule: 'artifact-missing', detail: safeDetailPath(record.file) });
            continue;
          }
          if (typeof record.size !== 'number' || typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) {
            violations.push({ file: item.rel, rule: 'artifact-missing-digest', detail: safeDetailPath(record.file) });
            continue;
          }
          const bytes = await readFile(target);
          if (bytes.byteLength !== record.size) {
            violations.push({ file: item.rel, rule: 'artifact-size-mismatch', detail: safeDetailPath(record.file) });
          }
          const actual = createHash('sha256').update(bytes).digest('hex');
          if (actual !== record.sha256) {
            violations.push({ file: item.rel, rule: 'artifact-sha256-mismatch', detail: safeDetailPath(record.file) });
          }
        }
      }
    }
  }

  const indexPath = fileSet.get('bundle-index.json');
  if (!indexPath) {
    violations.push({ file: 'bundle-index.json', rule: 'index-missing', detail: 'bundle-index.json is required' });
  } else {
    let index;
    let indexParsed = false;
    try {
      index = JSON.parse(await readFile(indexPath, 'utf8'));
      indexParsed = true;
    } catch {
      violations.push({ file: 'bundle-index.json', rule: 'index-invalid-json', detail: 'cannot parse bundle-index.json' });
    }
    if (indexParsed && (!index || !Array.isArray(index.files))) {
      violations.push({ file: 'bundle-index.json', rule: 'index-invalid-format', detail: 'bundle-index.json must contain a files array' });
    } else if (index && Array.isArray(index.files)) {
      const indexed = new Set();
      for (const entry of index.files) {
        const entryFile = typeof entry?.file === 'string' ? entry.file.replace(/\\/g, '/') : '';
        if (!entryFile || entryFile === 'bundle-index.json' || isEscapeRelative(entryFile) || isEscapeRelative(relative(bundleDir, resolve(bundleDir, entryFile)))) {
          violations.push({ file: 'bundle-index.json', rule: 'index-invalid-entry', detail: safeDetailPath(entry?.file ?? '') });
          continue;
        }
        if (indexed.has(entryFile)) {
          violations.push({ file: 'bundle-index.json', rule: 'index-duplicate-entry', detail: safeDetailPath(entryFile) });
          continue;
        }
        indexed.add(entryFile);
        const full = fileSet.get(entryFile);
        if (!full) {
          violations.push({ file: entryFile, rule: 'index-missing-file', detail: 'listed in bundle-index.json but absent' });
          continue;
        }
        if (typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size < 0 || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
          violations.push({ file: entryFile, rule: 'index-invalid-entry', detail: 'invalid size or sha256' });
          continue;
        }
        const info = await stat(full);
        if (info.size !== entry.size) {
          violations.push({ file: entryFile, rule: 'index-size-mismatch', detail: `${info.size} != ${entry.size}` });
          continue;
        }
        const actual = createHash('sha256').update(await readFile(full)).digest('hex');
        if (actual !== entry.sha256) {
          violations.push({ file: entryFile, rule: 'index-sha256-mismatch', detail: 'hash mismatch' });
        }
      }
      for (const rel of fileSet.keys()) {
        if (rel === 'bundle-index.json') continue;
        if (!indexed.has(rel)) {
          violations.push({ file: rel, rule: 'index-unlisted-file', detail: 'present in bundle but omitted from bundle-index.json' });
        }
      }
    }
  }

  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

async function writeIndexedBundle(dir, filesMap) {
  const indexFiles = [];
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = join(dir, rel);
    await mkdir(resolve(full, '..'), { recursive: true });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    await writeFile(full, buf);
    indexFiles.push({ file: rel, size: buf.byteLength, sha256: createHash('sha256').update(buf).digest('hex') });
  }
  await writeFile(join(dir, 'bundle-index.json'), JSON.stringify({ version: 1, files: indexFiles }, null, 2));
}

async function selftest() {
  const temp = await mkdtemp(join(tmpdir(), 'cs-evidence-guard-'));
  try {
    const clean = join(temp, 'clean');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await writeIndexedBundle(clean, {
      'run-1/artifacts/shot.png': png,
      'run-1/manifest.json': JSON.stringify({
        runId: 'run-1',
        profileDir: '<frozen>',
        canonicalUserData: '<frozen>',
        artifactRecords: [{ file: 'artifacts/shot.png', size: png.byteLength, sha256: createHash('sha256').update(png).digest('hex') }],
      }),
    });
    const cleanRes = await scanEvidenceBundle(clean);
    if (!cleanRes.ok) throw new Error(`clean bundle falsely rejected: ${JSON.stringify(cleanRes)}`);

    const cases = [
      ['forbidden-file', { 'instance.json': '{}' }, 'forbidden-file'],
      ['disallowed-extension', { 'run-1/raw.bin': 'abc' }, 'disallowed-extension'],
      ['pairing-code', { 'run-1/report.md': '{"pairingCode":"ABCDEF1234"}' }, 'sensitive-field'],
      ['pairing-code-partial-redacted', { 'run-1/report.md': '{"pairingCode":"<redacted>secret123"}' }, 'sensitive-field'],
      ['pairing-ticket', { 'run-1/report.md': 'ticket=cyberslots-pair:v1:abcDEF_123-456' }, 'pairing-ticket'],
      ['token-field', { 'run-1/report.md': '{"token":"secret123456"}' }, 'sensitive-field'],
      ['token-plain-unquoted', { 'run-1/report.md': 'token=secret123456' }, 'sensitive-field'],
      ['token-numeric', { 'run-1/report.md': '{"token":123456}' }, 'sensitive-field'],
      ['password-json', { 'run-1/report.md': '{"password":"secret123456"}' }, 'sensitive-field'],
      ['pairing-escaped-inner-quote', { 'run-1/report.md': 'pairingCode: "ab\\"cd1234"' }, 'sensitive-field'],
      ['pairing-unclosed-quote', { 'run-1/report.md': 'pairingCode="123456' }, 'sensitive-field'],
      ['private-key', { 'run-1/report.md': '-----BEGIN RSA PRIVATE KEY-----' }, 'private-key'],
      ['bearer-token', { 'run-1/report.md': 'Authorization: Bearer realSecretToken123' }, 'bearer-token'],
      ['bearer-partial-redacted', { 'run-1/report.md': 'Authorization: Bearer <redacted>secret123' }, 'bearer-token'],
      ['bearer-colon', { 'run-1/report.md': 'Authorization: Bearer abc:def123' }, 'bearer-token'],
      ['host-absolute-path', { 'run-1/report.md': 'path=/home/alice/project/foo.ts' }, 'host-absolute-path'],
      ['host-home-no-slash', { 'run-1/report.md': 'path=/home/alice' }, 'host-absolute-path'],
      ['host-win-double-backslash', { 'run-1/report.md': '{"path":"C:\\\\Users\\\\RUNNER~1\\\\x"}' }, 'host-absolute-path'],
      ['host-win-lowercase', { 'run-1/report.md': 'c:\\users\\Bob\\x.txt' }, 'host-absolute-path'],
      ['non-portable-manifest', { 'run-1/manifest.json': JSON.stringify({ artifactRecords: [{ file: '/tmp/a.png', size: 1, sha256: '0'.repeat(64) }] }) }, 'artifact-non-portable-path'],
      ['cross-run-manifest', { 'run-1/manifest.json': JSON.stringify({ artifactRecords: [{ file: 'artifacts/../../run-2/a.png', size: 1, sha256: '0'.repeat(64) }] }) }, 'artifact-non-portable-path'],
      ['backslash-cross-run', { 'run-1/manifest.json': JSON.stringify({ artifactRecords: [{ file: 'artifacts\\..\\..\\run-2\\a.png', size: 1, sha256: '0'.repeat(64) }] }) }, 'artifact-non-portable-path'],
    ];
    for (const [name, filesMap, expectedRule] of cases) {
      const caseDir = join(temp, name);
      await writeIndexedBundle(caseDir, filesMap);
      const res = await scanEvidenceBundle(caseDir);
      if (res.ok || !res.violations.some((item) => item.rule === expectedRule)) {
        throw new Error(`counterexample "${name}" did not hit ${expectedRule}: ${JSON.stringify(res)}`);
      }
    }

    const badIndex = join(temp, 'bad-index');
    await mkdir(badIndex, { recursive: true });
    await writeFile(join(badIndex, 'bundle-index.json'), '{}');
    const badIndexRes = await scanEvidenceBundle(badIndex);
    if (badIndexRes.ok || !badIndexRes.violations.some((item) => item.rule === 'index-invalid-format')) {
      throw new Error(`invalid bundle-index.json was not caught: ${JSON.stringify(badIndexRes)}`);
    }

    const tampered = join(temp, 'tampered');
    await writeIndexedBundle(tampered, {
      'run-1/artifacts/shot.png': png,
      'run-1/manifest.json': JSON.stringify({
        runId: 'run-1',
        artifactRecords: [{ file: 'artifacts/shot.png', size: png.byteLength, sha256: createHash('sha256').update(png).digest('hex') }],
      }),
    });
    await writeFile(join(tampered, 'run-1', 'artifacts', 'shot.png'), Buffer.from([9, 9, 9, 9, 9, 9, 9]));
    const tamperedRes = await scanEvidenceBundle(tampered);
    if (!tamperedRes.violations.some((item) => item.rule === 'index-sha256-mismatch')) {
      throw new Error(`tampered artifact was not caught: ${JSON.stringify(tamperedRes)}`);
    }
    console.log(`evidence-guard --selftest: OK（扫描正例放行 + ${cases.length} 类隐私/可移植反例 + SHA-256 篡改必红）`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const target = process.argv[2];
  if (!target) throw new Error('Usage: evidence-guard.mjs <bundleDir> | --selftest');
  const res = await scanEvidenceBundle(resolve(target));
  if (!res.ok) {
    console.error(`[evidence-guard] FAIL（已扫 ${res.filesScanned} 个文件，命中 ${res.violations.length} 处违规）：`);
    for (const v of res.violations) console.error(`  ✗ ${v.file} [${v.rule}] ${v.detail}`);
    process.exit(1);
  }
  console.log(`[evidence-guard] OK（已扫 ${res.filesScanned} 个文件，零敏感泄露、零绝对路径、SHA-256 校验通过）`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[evidence-guard] ${error.message}`);
    process.exitCode = 1;
  });
}
