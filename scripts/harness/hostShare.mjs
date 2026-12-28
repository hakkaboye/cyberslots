/**
 * hostShare — Dev Harness 与主环境 CLI 登录态/配置之间的受控共享，以及 Harness 专用配置覆盖。
 *
 * 两件事彼此独立：
 *   1. `shareHostCli`：把主环境各引擎的登录态/配置文件**白名单拷贝**进 Harness profile 的
 *      `engine-homes/<engine>`（只读主机、写入 profile 副本；不拷贝 sessions/logs/cache 等运行态，
 *      不覆盖主环境文件）。
 *   2. `applyHarnessSettings`：把 Harness 专用配置文件（默认 `<repo>/.dev/harness-settings.json`，
 *      可用 `--settings-file` 指定）合并进 Harness profile 的 `settings.json`。**不读取主程序
 *      profile 的 settings.json**；这份文件就是测试环境自己的 agent 默认模型 / 赛马默认配置。
 *
 * 安全约束：
 *   - 不拷贝凭据正文到日志/摘要，返回值只含引擎名、相对目标路径与计数；
 *   - 目标路径必须留在 profile 的 engine-homes 内，拒绝 `..`/绝对路径；
 *   - 单文件超过上限直接跳过，避免误拷贝大型状态库。
 */
import { chmod, copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { readJson, ROOT, writeJsonAtomic } from './common.mjs';

const MAX_SHARE_FILE_BYTES = 8 * 1024 * 1024;
const BACKUP_OR_LOCK_RE = /(?:\.bak(?:[-._].*)?|\.lock|~)$/i;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'sessions', 'session', 'logs', 'log', 'cache', 'tmp']);

/** Harness 专用配置允许写入的 AppSettings 字段白名单（避免拼错字段名静默沿用昂贵默认模型）。 */
export const HARNESS_SETTINGS_KEYS = Object.freeze([
  'engineDefaults',
  'race',
  'claudeCliPath',
  'dshCliPath',
  'dshSourceDir',
  'piCliPath',
  'antigravityCliPath',
  'kimiHiddenModels',
  'dshHiddenModels',
  'codexHiddenModels',
  'antigravityHiddenModels',
  'opencodeHiddenModels',
  'ompHiddenModels',
  'piHiddenModels',
  'engineOrder',
  'defaultPermissionMode',
  'defaultPlanMode',
  'language',
  'themeMode',
  'workspaceAutoTrust',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function envValue(env, key) {
  const raw = env?.[key];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function ompHostAgentDir(env, home) {
  const profile = envValue(env, 'OMP_PROFILE') ?? envValue(env, 'PI_PROFILE');
  const configDir = envValue(env, 'PI_CONFIG_DIR') || '.omp';
  const root = join(home, configDir);
  if (profile && profile !== 'default') return join(root, 'profiles', profile, 'agent');
  return join(root, 'agent');
}

function claudeHostStateFile(env, home, claudeDir) {
  if (envValue(env, 'CLAUDE_CONFIG_DIR')) return join(claudeDir, '.claude.json');
  return join(home, '.claude.json');
}

async function codexCatalogEntries(sourceDir) {
  const configPath = join(sourceDir, 'config.toml');
  const text = await readFile(configPath, 'utf8').catch(() => '');
  if (!text) return [];
  const entries = [];
  const re = /^\s*model_catalog_json\s*=\s*["']([^"'\n]+)["']/gm;
  for (const match of text.matchAll(re)) {
    const raw = match[1]?.trim();
    if (!raw || isAbsolute(raw) || raw.startsWith('~')) continue;
    const abs = resolve(sourceDir, raw);
    const rel = relative(sourceDir, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const info = await stat(abs).catch(() => undefined);
    if (!info?.isFile()) continue;
    entries.push({ src: abs, dest: rel.replace(/\\/g, '/') });
  }
  return entries;
}

/**
 * 主环境引擎配置源 → Harness profile engine-homes 的共享计划。
 * `destParts` 相对 `<profile>/engine-homes`；`files` / `extraFiles` / `dirs` 的源路径均相对 sourceDir。
 */
export function hostCliShareSpecs(env = process.env, home = homedir()) {
  const xdgConfig = envValue(env, 'XDG_CONFIG_HOME') || join(home, '.config');
  const codex = envValue(env, 'CODEX_HOME') || join(home, '.codex');
  const claude = envValue(env, 'CLAUDE_CONFIG_DIR') || join(home, '.claude');
  const kimi = envValue(env, 'KIMI_CODE_HOME') || join(home, '.kimi-code');
  const pi = envValue(env, 'PI_CODING_AGENT_DIR') || join(home, '.pi', 'agent');
  const omp = ompHostAgentDir(env, home);
  const opencode = envValue(env, 'OPENCODE_CONFIG_DIR') || join(xdgConfig, 'opencode');
  const dsh = envValue(env, 'DSH_HOME') || join(home, '.dsh');
  const gemini = envValue(env, 'GEMINI_HOME') || join(home, '.gemini');
  return [
    {
      engine: 'codex',
      sourceDir: codex,
      destParts: ['codex'],
      files: ['auth.json', 'config.toml', 'models_cache.json'],
      extraFiles: (sourceDir) => codexCatalogEntries(sourceDir),
    },
    {
      engine: 'claude',
      sourceDir: claude,
      destParts: ['claude'],
      files: ['settings.json', 'settings.local.json', '.credentials.json'],
      extraFiles: (_sourceDir, e, h) => [{ src: claudeHostStateFile(e, h, claude), dest: '.claude.json' }],
    },
    {
      engine: 'kimi',
      sourceDir: kimi,
      destParts: ['kimi'],
      files: ['config.toml', 'region.json', 'experimental-migrations.json'],
    },
    {
      engine: 'pi',
      sourceDir: pi,
      destParts: ['pi'],
      files: ['auth.json', 'models.json', 'models-store.json', 'settings.json', 'mcp-auth.json'],
    },
    {
      engine: 'omp',
      sourceDir: omp,
      destParts: ['omp'],
      files: ['config.yml', 'models.yml', '.env'],
    },
    {
      engine: 'opencode',
      sourceDir: opencode,
      destParts: ['opencode', 'config'],
      files: ['opencode.json', 'opencode.jsonc'],
    },
    {
      engine: 'dsh',
      sourceDir: dsh,
      destParts: ['dsh'],
      files: ['.credentials.yaml'],
      dirs: [{ rel: 'profiles' }],
    },
    {
      engine: 'antigravity',
      sourceDir: gemini,
      destParts: ['antigravity'],
      files: [
        'antigravity-cli/antigravity-oauth-token',
        'antigravity-cli/installation_id',
        'antigravity-cli/settings.json',
      ],
    },
  ];
}

async function copyFileWithin(src, dest, destRoot) {
  const destAbs = resolve(destRoot, dest);
  const rel = relative(destRoot, destAbs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { copied: false, dest: dest };
  const info = await stat(src).catch(() => undefined);
  if (!info?.isFile()) return { copied: false, dest: rel };
  if (info.size > MAX_SHARE_FILE_BYTES) return { copied: false, dest: rel };
  await mkdir(dirname(destAbs), { recursive: true, mode: 0o700 });
  await copyFile(src, destAbs);
  await chmod(destAbs, 0o600).catch(() => undefined);
  return { copied: true, dest: rel.replace(/\\/g, '/') };
}

async function copyDirFiltered(srcDir, destDir, destRoot) {
  const copied = [];
  const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name) || BACKUP_OR_LOCK_RE.test(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copied.push(...(await copyDirFiltered(src, dest, destRoot)));
      continue;
    }
    if (!entry.isFile()) continue;
    const result = await copyFileWithin(src, dest, destRoot);
    if (result.copied) copied.push(result.dest);
  }
  return copied;
}

/** 把主环境 CLI 的登录态/配置白名单拷贝进 profile（不修改主环境文件）。 */
export async function shareHostCli(paths, { env = process.env, home = homedir() } = {}) {
  const engines = [];
  const files = [];
  let copiedFiles = 0;
  for (const spec of hostCliShareSpecs(env, home)) {
    const destRoot = join(paths.profileDir, 'engine-homes', ...spec.destParts);
    const entries = [];
    for (const rel of spec.files ?? []) entries.push({ src: join(spec.sourceDir, rel), dest: rel });
    if (spec.extraFiles) {
      const extra = await Promise.resolve(spec.extraFiles(spec.sourceDir, env, home)).catch(() => []);
      entries.push(...extra);
    }
    const seen = new Set();
    let copiedForEngine = 0;
    for (const entry of entries) {
      const key = `${entry.src}\0${entry.dest}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const result = await copyFileWithin(entry.src, join(destRoot, entry.dest), destRoot);
      if (result.copied) {
        copiedForEngine += 1;
        copiedFiles += 1;
        files.push(`${spec.engine}:${result.dest}`);
      }
    }
    for (const dir of spec.dirs ?? []) {
      const copiedDir = await copyDirFiltered(join(spec.sourceDir, dir.rel), join(destRoot, dir.rel), destRoot);
      copiedForEngine += copiedDir.length;
      copiedFiles += copiedDir.length;
      for (const rel of copiedDir) files.push(`${spec.engine}:${rel}`);
    }
    if (copiedForEngine > 0) engines.push(spec.engine);
  }
  return { engines, copiedFiles, files };
}

/** 深合并普通对象；数组与标量整体替换。 */
export function mergeSettingsObjects(base, patch) {
  if (!isPlainObject(patch)) return patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = mergeSettingsObjects(out[key], value);
    else out[key] = value;
  }
  return out;
}

/** 校验 Harness 专用配置文件只包含白名单顶层键，避免拼错字段名静默沿用昂贵默认模型。 */
export function validateSettingsOverlay(overlay) {
  if (!isPlainObject(overlay)) throw new Error('Harness settings overlay must be a JSON object');
  const unknown = Object.keys(overlay).filter((key) => !HARNESS_SETTINGS_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unsupported harness settings overlay key(s): ${unknown.join(', ')}`);
  }
  for (const key of ['engineDefaults', 'race']) {
    if (overlay[key] !== undefined && !isPlainObject(overlay[key])) {
      throw new Error(`Harness settings overlay field "${key}" must be a JSON object`);
    }
  }
  return overlay;
}

/** 计算合并后的 settings.json：profile 现状 ← Harness 专用配置深合并覆盖（不读取主程序配置）。 */
export function computeSharedSettings(current, { overlay } = {}) {
  let next = isPlainObject(current) ? { ...current } : {};
  if (overlay) {
    const validated = validateSettingsOverlay(overlay);
    next = mergeSettingsObjects(next, validated);
  }
  return next;
}

function displayPath(file) {
  if (!file) return undefined;
  const rel = relative(ROOT, file);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : file;
}

/**
 * 在 Harness 启动前应用主机 CLI 共享与 Harness 专用配置覆盖。
 * 默认自动读取 `<repo>/.dev/harness-settings.json`（存在时）；显式 `settingsFile` 缺失会报错。
 */
export async function applyHarnessSettings(
  paths,
  {
    shareCli = false,
    settingsFile,
    disableSettingsFile = false,
    env = process.env,
    home = homedir(),
  } = {},
) {
  const summary = {
    cliEngines: [],
    copiedCliFiles: 0,
    settingsOverlay: undefined,
  };
  if (shareCli) {
    const cli = await shareHostCli(paths, { env, home });
    summary.cliEngines = cli.engines;
    summary.copiedCliFiles = cli.copiedFiles;
  }
  const explicitOverlay = settingsFile ?? envValue(env, 'CS_HARNESS_SETTINGS_FILE');
  let overlayPath;
  if (!disableSettingsFile) {
    overlayPath = explicitOverlay || join(ROOT, '.dev', 'harness-settings.json');
  }
  let overlay;
  if (overlayPath) {
    const info = await stat(overlayPath).catch(() => undefined);
    if (!info?.isFile()) {
      if (explicitOverlay) throw new Error(`Harness settings overlay is missing or unreadable: ${overlayPath}`);
    } else {
      overlay = validateSettingsOverlay(await readJson(overlayPath));
      summary.settingsOverlay = displayPath(overlayPath);
    }
  }
  if (!overlay) return summary;
  const settingsPath = join(paths.userdata, 'settings.json');
  const current = await readJson(settingsPath, {});
  const next = computeSharedSettings(current, { overlay });
  await writeJsonAtomic(settingsPath, next);
  return summary;
}
