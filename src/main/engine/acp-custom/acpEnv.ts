/**
 * acpEnv — 通用自定义 ACP 引擎子进程环境净化与密钥脱敏器。
 *
 * 安全红线：
 *  1. 大小写不敏感剥离 Electron / 动态链接器 / Shell 注入变量（特别清 `ELECTRON_RUN_AS_NODE`、
 *     `NODE_OPTIONS`、`LD_*`、`DYLD_*`、`BASH_ENV` 等）；
 *  2. 仅当通过 Electron 内置 Node 运行纯 JS shim（`usesElectronNode: true`）时才重新注入
 *     `ELECTRON_RUN_AS_NODE=1`；
 *  3. 用户配置的加密 env 覆盖写入前先移除同名的任意大小写键（避免 Windows 环境块重复键）；
 *  4. 所有长度 `>= 6` 的密钥值自动注册到脱敏器，覆盖 stderr、报错文案与非 JSON stdout 日志。
 */

import { isForbiddenCustomAcpEnvKey } from '@shared/customAcp';
import { stripUrlSecrets } from '@shared/errorDetail';
import { maskSensitiveInlineText } from '@shared/sensitiveText';

const STRIPPED_BASE_ENV_EXACT = new Set<string>([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_NO_ASAR',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_CONFIG',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
  'ENV',
  'IFS',
]);

function shouldStripBaseEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (STRIPPED_BASE_ENV_EXACT.has(upper)) return true;
  if (upper.startsWith('DYLD_')) return true;
  return false;
}

export interface BuildCustomAcpEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly decryptedEnv: Readonly<Record<string, string>>;
  readonly usesElectronNode: boolean;
  readonly platform?: NodeJS.Platform;
}

export function buildCustomAcpSpawnEnv(opts: BuildCustomAcpEnvOptions): NodeJS.ProcessEnv {
  const source = opts.baseEnv ?? process.env;
  const caseInsensitive = (opts.platform ?? process.platform) === 'win32';
  const out: NodeJS.ProcessEnv = {};

  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (shouldStripBaseEnvKey(k)) continue;
    out[k] = v;
  }

  const setCleanKey = (key: string, value: string): void => {
    if (caseInsensitive) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(out)) {
        if (existing.toUpperCase() === upper) delete out[existing];
      }
    }
    out[key] = value;
  };

  if (opts.usesElectronNode) {
    setCleanKey('ELECTRON_RUN_AS_NODE', '1');
  }

  for (const [k, v] of Object.entries(opts.decryptedEnv)) {
    if (isForbiddenCustomAcpEnvKey(k)) continue;
    setCleanKey(k, v);
  }

  return out;
}

const MIN_SECRET_REDACT_LEN = 6;

/**
 * 构造针对当前 profile 密钥集合的文本脱敏器：
 *  - 先按长度降序精确替换所有长度 >= 6 的密钥值；
 *  - 再过 `stripUrlSecrets` 与 `maskSensitiveInlineText` 兜底常见凭据形态。
 */
export function createCustomAcpRedactor(secrets: Iterable<string>): (text: string) => string {
  const unique = [...new Set([...secrets].map((s) => s.trim()).filter((s) => s.length >= MIN_SECRET_REDACT_LEN))];
  unique.sort((a, b) => b.length - a.length);

  return (input: string): string => {
    if (!input) return input;
    let out = input;
    for (const secret of unique) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return maskSensitiveInlineText(stripUrlSecrets(out));
  };
}
