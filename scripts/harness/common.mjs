import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
export const nowId = (prefix = 'run') => `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
export const sha1 = (value) => createHash('sha1').update(value).digest('hex');

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (arguments.length >= 2) return fallback;
    throw error;
  }
}

export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export async function appendNdjson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'a' });
}

function cutUtf16(text, max) {
  let end = Math.min(text.length, max);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

const NON_SENSITIVE_KEY_EXACT = new Set([
  'tokencount', 'maxtokens', 'prompttokens', 'inputtokens', 'outputtokens', 'cachedtokens', 'totaltokens',
  'untimedoutputtokens', 'tokenusage', 'tokenlimit', 'pairingenabled', 'authmode', 'authenticated',
  'storagekey', 'hotkey', 'secretlength', 'cookieenabled', 'keycount', 'publickey', 'nextpagetoken',
]);
const SENSITIVE_KEY_TAIL_RE = /^(?:pairing[_-]?code|CS_HARNESS_TOKEN|(?:x[_-]?)?(?:api|auth|access|refresh|session|device|id|client|bearer|csrf)[_-]?(?:token|key|secret)|(?:proxy[_-]?)?authorization|auth[_-]?header|set[_-]?cookie|cookies?|credential(?:s)?|passwd|pwd|jwt|(?:private|secret|access|session|client|signing|encryption|master|ssh)[_-]?key|client[_-]?secret|session[_-]?secret|db[_-]?password|token|secret|password|auth)$/i;
const SENSITIVE_KEY_SUFFIX_RE = /(?:^|[_-])(?:token|secret|password|passwd|pwd|auth|jwt|api[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|ssh[_-]?key|cookie|credential(?:s)?|authorization)$/i;
const SENSITIVE_CAMEL_SUFFIX_RE = /(?:[a-z0-9])(?:Token|Secret|Password|Passwd|Auth|Jwt|Cookie|ApiKey|SecretKey|PrivateKey|AccessKey|SessionKey|ClientKey|SigningKey|EncryptionKey|MasterKey|SshKey|Credential|Credentials)$/;

export function isSensitiveEvidenceKey(rawKey) {
  const full = String(rawKey ?? '');
  const seg = full.split('.').pop() ?? '';
  if (!seg) return false;
  if (NON_SENSITIVE_KEY_EXACT.has(seg.toLowerCase())) return false;
  return SENSITIVE_KEY_TAIL_RE.test(seg) || SENSITIVE_KEY_SUFFIX_RE.test(seg) || SENSITIVE_CAMEL_SUFFIX_RE.test(seg);
}

export const EVIDENCE_SENSITIVE_KEY_RE = { test: isSensitiveEvidenceKey };
export const ERROR_SIG_SENSITIVE_KEY_RE = /(?:authorization|token|auth|secret|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|pairing[_-]?code|private[_-]?key|key)$/i;
export const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
export const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[^\s,;"'\\}\])]+/g;
export const PAIRING_TICKET_RE = /\bcyberslots-(?:pair|transfer):v1:[A-Za-z0-9_-]+/gi;
export const PLATFORM_API_KEY_RE = /\b(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,})\b/g;
export const AUTH_SCHEME_START_RE = /\b(Bearer|Basic|Digest|Negotiate)\s+/gi;
export const URL_SECRET_QUERY_RE = /([?&](?:code|pair|token|session_token|access_token|api_key|key|secret|password|sig|signature)=)([^&#\s"'\\}\])]+)/gi;
export const HOST_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'}\])]+|[A-Za-z]:[\\/]+a[\\/]+[^\\/\s"'}\])]+|\/(?:private\/)?var\/folders\/[^/\s"'}\])]+|\/home\/[A-Za-z0-9_.-]+|\/Users\/[A-Za-z0-9_.-]+|\/root(?=[\\/\s"'}\])]|$))/gi;

const KV_KEY_CHAR_RE = /[A-Za-z0-9_.-]/;
const KV_DELIM_RE = /[\s"',;)}\]&#]/;
const KV_STOP_AFTER_DIRTY_QUOTE_RE = /[\s,;)}\]&#]/;
const KV_SAFE_LITERALS = new Set(['null', 'true', 'false', '<redacted>']);
const AUTH_SCHEME_WORD_RE = /^(?:Bearer|Basic|Digest|Negotiate)$/i;
const AUTH_HEADER_KEY_RE = /^(?:(?:proxy[_-]?)?authorization|auth[_-]?header|auth)$/i;
const NEXT_FIELD_STICKY_RE = /["']?[A-Za-z0-9_.-]+["']?\s*[:=]/y;

function hasNextFieldAt(input, idx) {
  if (idx >= input.length) return true;
  NEXT_FIELD_STICKY_RE.lastIndex = idx;
  return NEXT_FIELD_STICKY_RE.test(input);
}

function scanQuotedEnd(input, quoteIdx) {
  const quote = input[quoteIdx];
  const len = input.length;
  let p = quoteIdx + 1;
  while (p < len && input[p] !== '\n' && input[p] !== '\r') {
    if (input[p] === '\\' && p + 1 < len) {
      if (input[p + 1] === '\n' || input[p + 1] === '\r') return p + 1;
      p += 2;
      continue;
    }
    if (input[p] === quote) return p;
    p += 1;
  }
  return p;
}

/**
 * O(n) 尾随残余扫描：批量跳过连续空白且不调用 slice，杜绝 50KB 空白 run 的 O(n²) 退化。
 */
function consumeAuthTail(input, startIdx, isDigest) {
  const len = input.length;
  let p = startIdx;
  let hasTrailing = false;
  while (p < len && input[p] !== '\n' && input[p] !== '\r') {
    const ch = input[p];
    if (ch === '}' || ch === ']' || ch === ')' || ch === ';') break;
    if (ch === ' ' || ch === '\t') {
      let wsEnd = p;
      while (wsEnd < len && (input[wsEnd] === ' ' || input[wsEnd] === '\t')) wsEnd += 1;
      if (wsEnd >= len || input[wsEnd] === '\n' || input[wsEnd] === '\r') break;
      const nxt = input[wsEnd];
      if (nxt === '}' || nxt === ']' || nxt === ')' || nxt === ';') break;
      if (!isDigest && hasNextFieldAt(input, wsEnd)) break;
      hasTrailing = true;
      p = wsEnd;
      continue;
    }
    if (ch === ',') {
      if (!isDigest) {
        let wsEnd = p + 1;
        while (wsEnd < len && (input[wsEnd] === ' ' || input[wsEnd] === '\t')) wsEnd += 1;
        if (hasNextFieldAt(input, wsEnd)) break;
      }
      hasTrailing = true;
      p += 1;
      continue;
    }
    if (!isDigest && (ch === '"' || ch === "'")) {
      const afterQ = input[p + 1];
      if (
        afterQ === undefined ||
        afterQ === '\n' || afterQ === '\r' ||
        afterQ === '}' || afterQ === ']' || afterQ === ')' ||
        afterQ === ';' || afterQ === ',' || afterQ === ' ' || afterQ === '\t'
      ) {
        break;
      }
      hasTrailing = true;
      p += 1;
      continue;
    }
    hasTrailing = true;
    p += 1;
  }
  return { end: p, hasTrailing };
}

/**
 * 统一 O(n) 脱敏/检测 HTTP Authorization 方案凭据（Bearer / Basic / Digest / Negotiate）。
 * 正确识别 `\"` 转义引号、尾随残余（`, "secret"` / ` secret`）及外层 JSON 闭合引号（不吞 `"`）。
 */
export function scanAuthSchemeHeaders(text, mode = 'redact') {
  const input = String(text ?? '');
  const len = input.length;
  const re = new RegExp(AUTH_SCHEME_START_RE.source, AUTH_SCHEME_START_RE.flags);
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(input)) !== null) {
    const scheme = m[1];
    const isDigest = scheme.toLowerCase() === 'digest';
    const valStart = m.index + m[0].length;
    if (valStart >= len || input[valStart] === '\n' || input[valStart] === '\r') continue;

    let val = '';
    let afterVal = valStart;
    let isQuoted = false;
    let quoteChar = '';
    if (input[valStart] === '"' || input[valStart] === "'") {
      isQuoted = true;
      quoteChar = input[valStart];
      const qEnd = scanQuotedEnd(input, valStart);
      val = input.slice(valStart + 1, qEnd);
      afterVal = qEnd < len && input[qEnd] === quoteChar ? qEnd + 1 : qEnd;
    } else {
      while (afterVal < len && !/[\s,;}"'\])\n\r]/.test(input[afterVal])) afterVal += 1;
      val = input.slice(valStart, afterVal);
    }
    if (!val && !isQuoted) continue;

    const tail = consumeAuthTail(input, afterVal, isDigest);
    const isClean = (val === '' || val === '<redacted>') && !tail.hasTrailing;
    if (!isClean) {
      if (mode === 'detect') return true;
      const replacement = isQuoted && !tail.hasTrailing
        ? `${scheme} ${quoteChar}<redacted>${quoteChar}`
        : `${scheme} <redacted>`;
      out += input.slice(last, m.index) + replacement;
      last = tail.hasTrailing ? tail.end : afterVal;
      re.lastIndex = last;
    } else {
      re.lastIndex = Math.max(afterVal, re.lastIndex);
    }
  }
  if (mode === 'detect') return false;
  return last === 0 ? input : out + input.slice(last);
}

/**
 * O(n) 迭代版键值与敏感容器扫描器（零递归防栈溢出、零 ReDoS、零跨字段吞没）。
 * 同时支持 detect 与 redact 两种模式下的敏感对象/数组子树（含 `[{"a":"secret"},"raw"]` 与 10k 嵌套 `[`）。
 */
export function scanKvSecrets(text, { keyRe = EVIDENCE_SENSITIVE_KEY_RE, mode = 'redact' } = {}) {
  const input = String(text ?? '');
  const len = input.length;
  let out = '';
  let lastCopied = 0;
  let i = 0;
  /** @type {Array<{ kind: 'obj' | 'arr', sensitive: boolean, dead?: boolean }>} */
  const stack = [];
  const objIdx = [];
  const arrIdx = [];
  let sensitiveCount = 0;

  const pushContainer = (kind, sensitive) => {
    const idx = stack.length;
    stack.push({ kind, sensitive });
    if (sensitive) sensitiveCount += 1;
    if (kind === 'obj') objIdx.push(idx);
    else arrIdx.push(idx);
  };
  const popContainer = (kind) => {
    const indices = kind === 'obj' ? objIdx : arrIdx;
    if (indices.length === 0) return;
    // 分类型索引栈直接按下标标记 dead，严格摊还 O(1) 彻底免疫交叉畸形 O(n²)。
    const idx = indices.pop();
    const entry = stack[idx];
    entry.dead = true;
    if (entry.sensitive) sensitiveCount -= 1;
    while (stack.length > 0 && stack[stack.length - 1].dead) stack.pop();
  };
  const top = () => {
    while (stack.length > 0 && stack[stack.length - 1].dead) stack.pop();
    return stack.length > 0 ? stack[stack.length - 1] : undefined;
  };

  while (i < len) {
    const ch = input[i];
    if (ch === '{') {
      pushContainer('obj', sensitiveCount > 0);
      i += 1;
      continue;
    }
    if (ch === '}') {
      popContainer('obj');
      i += 1;
      continue;
    }
    if (ch === '[') {
      pushContainer('arr', sensitiveCount > 0);
      i += 1;
      continue;
    }
    if (ch === ']') {
      popContainer('arr');
      i += 1;
      continue;
    }

    // 处于敏感数组内时，逐个检测/脱敏标量元素（对象元素会 push 为敏感 obj 继续走键值路径）。
    const cur = top();
    if (cur && cur.kind === 'arr' && cur.sensitive) {
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',') {
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const qEnd = scanQuotedEnd(input, i);
        const val = input.slice(i + 1, qEnd);
        if (val !== '' && val !== '<redacted>') {
          if (mode === 'detect') return true;
          out += input.slice(lastCopied, i + 1) + '<redacted>';
          lastCopied = qEnd;
        }
        i = qEnd < len && input[qEnd] === ch ? qEnd + 1 : qEnd;
        continue;
      }
      const ts = i;
      while (i < len && !/[\s,\]}\n\r]/.test(input[i])) i += 1;
      const tok = input.slice(ts, i);
      if (tok && !KV_SAFE_LITERALS.has(tok.toLowerCase())) {
        if (mode === 'detect') return true;
        out += input.slice(lastCopied, ts) + '<redacted>';
        lastCopied = i;
      }
      continue;
    }

    if (!KV_KEY_CHAR_RE.test(ch)) {
      i += 1;
      continue;
    }
    const keyStart = i;
    while (i < len && KV_KEY_CHAR_RE.test(input[i])) i += 1;
    const key = input.slice(keyStart, i);
    const keyTail = key.split('.').pop() ?? key;
    if (sensitiveCount === 0 && !keyRe.test(key)) continue;

    if (keyStart > 0 && /[A-Za-z0-9]/.test(input[keyStart - 1])) continue;

    let j = i;
    while (j < len && input[j] === '\\') j += 1;
    if (j < len && (input[j] === '"' || input[j] === "'")) j += 1;
    while (j < len && (input[j] === ' ' || input[j] === '\t')) j += 1;
    if (j >= len || (input[j] !== ':' && input[j] !== '=')) {
      i = j > i ? j : i;
      continue;
    }
    j += 1;
    while (j < len && (input[j] === ' ' || input[j] === '\t')) j += 1;
    if (j >= len || input[j] === '\n' || input[j] === '\r') {
      i = j;
      continue;
    }

    // 敏感键后紧接对象或数组容器：统一压栈标记敏感子树（零递归）。
    if (input[j] === '{') {
      pushContainer('obj', true);
      i = j + 1;
      continue;
    }
    if (input[j] === '[') {
      pushContainer('arr', true);
      i = j + 1;
      continue;
    }

    let bsStart = j;
    while (bsStart < len && input[bsStart] === '\\') bsStart += 1;
    const bsCount = bsStart - j;

    if (bsStart < len && (input[bsStart] === '"' || input[bsStart] === "'")) {
      const quote = input[bsStart];
      const valStart = bsStart + 1;
      let p = valStart;
      let valEnd = len;
      while (p < len) {
        const sc = input[p];
        if (sc === '\n' || sc === '\r') {
          valEnd = p;
          break;
        }
        if (sc === '\\') {
          let run = 0;
          while (p + run < len && input[p + run] === '\\') run += 1;
          if (p + run < len && (input[p + run] === '\n' || input[p + run] === '\r')) {
            valEnd = p + run;
            break;
          }
          if (p + run < len && input[p + run] === quote) {
            if (bsCount === 0 ? run % 2 === 0 : run === bsCount) {
              valEnd = p;
              break;
            }
          }
          p += run + 1;
          continue;
        }
        if (sc === quote && bsCount === 0) {
          valEnd = p;
          break;
        }
        p += 1;
      }
      const val = input.slice(valStart, valEnd);
      const parts = val.trim().split(/\s+/);
      const isCleanAuth = AUTH_HEADER_KEY_RE.test(keyTail) && parts.length === 2 && AUTH_SCHEME_WORD_RE.test(parts[0]) && parts[1] === '<redacted>';
      const isSafe = val === '' || val === '<redacted>' || isCleanAuth;
      if (!isSafe) {
        if (mode === 'detect') return true;
        out += input.slice(lastCopied, valStart) + '<redacted>';
        lastCopied = valEnd;
      }
      i = valEnd < len && input[valEnd] !== '\n' && input[valEnd] !== '\r' ? valEnd + bsCount + 1 : valEnd;
      continue;
    }

    const valStart = j;
    let valEnd = valStart;
    while (valEnd < len && !KV_DELIM_RE.test(input[valEnd])) valEnd += 1;
    if (valEnd > valStart && valEnd < len && (input[valEnd] === '"' || input[valEnd] === "'")) {
      const nextCh = input[valEnd + 1];
      if (nextCh && !KV_STOP_AFTER_DIRTY_QUOTE_RE.test(nextCh)) {
        while (valEnd < len && !KV_STOP_AFTER_DIRTY_QUOTE_RE.test(input[valEnd])) valEnd += 1;
      }
    }
    const rawVal = input.slice(valStart, valEnd);
    const lowerVal = rawVal.toLowerCase();
    if (AUTH_HEADER_KEY_RE.test(keyTail) && AUTH_SCHEME_WORD_RE.test(rawVal)) {
      const isDigest = rawVal.toLowerCase() === 'digest';
      let k = valEnd;
      while (k < len && (input[k] === ' ' || input[k] === '\t')) k += 1;
      let nextVal = '';
      let afterNext = k;
      if (k < len && (input[k] === '"' || input[k] === "'")) {
        const qEnd = scanQuotedEnd(input, k);
        nextVal = input.slice(k + 1, qEnd);
        afterNext = qEnd < len && input[qEnd] === input[k] ? qEnd + 1 : qEnd;
      } else {
        const nextStart = k;
        while (afterNext < len && !KV_DELIM_RE.test(input[afterNext])) afterNext += 1;
        nextVal = input.slice(nextStart, afterNext);
      }
      const tail = consumeAuthTail(input, afterNext, isDigest);
      if (nextVal === '<redacted>' && !tail.hasTrailing) {
        i = afterNext;
        continue;
      }
      if (mode === 'detect') return true;
      out += input.slice(lastCopied, valStart) + `${rawVal} <redacted>`;
      lastCopied = tail.hasTrailing ? tail.end : afterNext;
      i = lastCopied;
      continue;
    }
    if (rawVal.length > 0 && !KV_SAFE_LITERALS.has(lowerVal)) {
      if (mode === 'detect') return true;
      out += input.slice(lastCopied, valStart) + '<redacted>';
      lastCopied = valEnd;
    }
    i = valEnd;
  }

  if (mode === 'detect') return false;
  return lastCopied === 0 ? input : out + input.slice(lastCopied);
}

function makeUniqueTokenPrefix(text, base) {
  let prefix = base;
  let seq = 0;
  while (text.includes(prefix)) {
    seq += 1;
    prefix = `${base}${seq}_`;
  }
  return prefix;
}

export function errorSignature(error, channel = '') {
  const name = typeof error?.name === 'string' && error.name ? error.name : 'Error';
  let message = String(error?.message ?? error);
  if (message.startsWith(`${name}:`)) message = message.slice(name.length + 1).trimStart();
  const epPrefix = makeUniqueTokenPrefix(message, '__CS_EP_');
  const endpoints = [];
  message = message.replace(/\/(?:trace\/run|trace\/mark|session\/settle|logs\/flush|events\/ring|events\/stream|health|state|quit)\b/g, (endpoint) => {
    endpoints.push(endpoint);
    return `${epPrefix}${endpoints.length - 1}__`;
  });
  let normalized = message
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(PRIVATE_KEY_HEADER_RE, '<redacted>');
  normalized = scanAuthSchemeHeaders(normalized, 'redact')
    .replace(JWT_TOKEN_RE, '<redacted>')
    .replace(PAIRING_TICKET_RE, '<redacted>')
    .replace(URL_SECRET_QUERY_RE, '$1<redacted>')
    .replace(PLATFORM_API_KEY_RE, '<redacted>');
  normalized = scanKvSecrets(normalized, { keyRe: ERROR_SIG_SENSITIVE_KEY_RE, mode: 'redact' });
  const rdPrefix = makeUniqueTokenPrefix(normalized, '__CS_RD_');
  const redactedQuotes = [];
  normalized = normalized.replace(/\\*"<redacted>\\*"/g, (m) => {
    redactedQuotes.push(m);
    return `${rdPrefix}${redactedQuotes.length - 1}__`;
  });
  normalized = normalized
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^/@\s]+@/gi, '$1<redacted>@')
    .replace(/\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s)"']+/gi, '<url>')
    .replace(/(?:[A-Za-z]:)?[\\/]+(?:[^\\/\s]+[\\/]+)+[^\\/\s]+/g, '<path>')
    .replace(/(?:^|[^\w])(?:\.{1,2}[\\/]+)+(?:[^\\/\s]+[\\/]+)+[^\\/\s]+/g, '<path>')
    .replace(/(^|[\s('"])((?:[A-Za-z0-9_@.-]+[\\/]+)+[A-Za-z0-9_@.-]+\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?)/g, '$1<path>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/:\d+:\d+\b/g, ':<line>')
    .replace(/\b\d+(?:\.\d+)?ms\b/gi, '<ms>')
    .replace(/\s+/g, ' ')
    .replace(new RegExp(`${rdPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)__`, 'g'), (_match, index) => redactedQuotes[Number(index)] ?? '<redacted>')
    .replace(new RegExp(`${epPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)__`, 'g'), (_match, index) => endpoints[Number(index)] ?? '<endpoint>')
    .trim();
  return cutUtf16(`${channel ? `${channel}:` : ''}${name}:${normalized}`, 500);
}

export function parseJsonArgument(raw, fallback = []) {
  if (raw === undefined) return fallback;
  return JSON.parse(raw);
}

const OPTION_VALUE_FLAGS = new Set(['--profile', '--max-chars', '--selector', '--uid', '--since', '--count', '--run', '--turn', '--timeout', '--settings-file']);
const BOOLEAN_FLAGS = new Set(['--json', '--regex', '--fresh', '--live', '--with-remote', '--with-mobile', '--changed', '--e2e', '--selftest', '--share-cli', '--no-settings-file']);

export function positionalArgs(args) {
  const out = [];
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && OPTION_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (!optionsEnded && (BOOLEAN_FLAGS.has(arg) || [...OPTION_VALUE_FLAGS].some((flag) => arg.startsWith(`${flag}=`)))) continue;
    out.push(arg);
  }
  return out;
}

export function parseFiniteIntegerOption(raw, name, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} must be an integer, got ${raw}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in ${min}..${max}, got ${raw}`);
  }
  return value;
}

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}
