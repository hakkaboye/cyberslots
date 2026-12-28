/**
 * fileMutationRiskPaths — shell / Python / Node 写路径提取纯函数叶模块。
 *
 * 从 fileMutationRisk 拆出以守住单文件体量预算；对上层只暴露与原先相同的
 * `commandMayWrite` / `shellNamedPaths` / `shellPathMatches` 口径。
 */

import {
  IN_PLACE_FLAG_RE,
  SEGMENT_OPERATORS,
  baseCommand,
  commandMayWrite,
  shellSegments,
  stripNonShellHeredocBodies,
  tokenizeShell,
} from '@shared/shellMutationRisk';
import { pathOpsForPaths } from '../util/pathFlavor';

export { commandMayWrite, stripNonShellHeredocBodies };

/** 会以「尾随参数即路径」形态出现的基础命令（tee 在前置分支单独处理）。 */
const FILE_ARG_COMMANDS = new Set(['rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate']);

/** 这些命令的带参选项：跳过其后一个 token（它不是路径）。 */
const OPTION_ARG_FLAGS: Record<string, Set<string>> = {
  touch: new Set(['-d', '-t', '-r', '--date', '--reference']),
  install: new Set(['-m', '-o', '-g', '-t', '--mode', '--owner', '--group', '--target-directory']),
  mkdir: new Set(['-m', '--mode']),
  truncate: new Set(['-s', '--size']),
  cp: new Set(['-t', '--target-directory', '-S', '--suffix']),
  mv: new Set(['-t', '--target-directory', '-S', '--suffix']),
  ln: new Set(['-t', '--target-directory', '-S', '--suffix']),
};

/** 格式化/检查工具（尾随的「像路径」参数才是被写的文件）。 */
const FORMATTER_COMMANDS = new Set([
  'prettier', 'eslint', 'biome', 'rustfmt', 'gofmt', 'black', 'ruff',
  'clang-format', 'swiftformat', 'dotnet',
]);

/** 格式化器自身的子命令（不是路径）。 */
const FORMATTER_SUBCOMMANDS = new Set(['check', 'format', 'lint', 'ci', 'fix', 'analyze', 'rule', 'config', 'clean', 'version']);

function isOperatorToken(token: string): boolean {
  return token === '>' || token === '>>' || SEGMENT_OPERATORS.has(token);
}

function isFlagToken(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

/** 形如 fd 编号的 token（`2` / `&1`）：`2>file` 里的 `2` 不是路径。 */
function isFdToken(token: string): boolean {
  return /^\d+$/.test(token) || /^&\d+$/.test(token);
}

/** 路径形态判定。allowBare = 文件命令的参数即使没有分隔符/扩展名也当路径（`rm foo`）。 */
function isPathLikeToken(token: string, allowBare: boolean): boolean {
  if (!token || token === '-' || isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) return false;
  if (token.startsWith('&')) return false;
  if (allowBare) return true;
  return (
    token === '.' ||
    token === '..' ||
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.includes('/') ||
    token.includes('\\') ||
    token.includes('.')
  );
}

function pythonWritesVariable(body: string, variable: string): boolean {
  const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`open\\(\\s*${escaped}\\s*,\\s*(['"])([wax]\\+?)\\1`).test(body) ||
    new RegExp(`${escaped}\\.(?:write_text|write_bytes|unlink)\\(`).test(body) ||
    new RegExp(`Path\\(\\s*${escaped}\\s*\\)\\.(?:write_text|write_bytes|unlink)\\(`).test(body) ||
    new RegExp(`os\\.remove\\(\\s*${escaped}\\s*\\)`).test(body) ||
    new RegExp(`(?:pathlib\\.)?Path\\(\\s*${escaped}\\s*\\)\\.(?:write_text|write_bytes|unlink)\\(`).test(body);
}

function joinPathLiteral(base: string, tail?: string): string {
  if (!tail) return base;
  return `${base.replace(/[\\/]+$/, '')}/${tail.replace(/^[\\/]+/, '')}`;
}

function pythonNamedPaths(command: string, add: (token: string | undefined, allowBare: boolean) => void): void {
  type PyBinding = { index: number; end: number; variable: string; value: string };
  const bindings: PyBinding[] = [];
  const stringAssignment = /(?:^|\n|;)\s*([A-Za-z_]\w*)\s*=\s*(['"])([^'"\n]+)\2/g;
  for (const match of command.matchAll(stringAssignment)) {
    bindings.push({
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      variable: match[1]!,
      value: match[3]!,
    });
  }
  const pathAssignment =
    /(?:^|\n|;)\s*([A-Za-z_]\w*)\s*=\s*\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\2\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\4)?\s*\)?/g;
  for (const match of command.matchAll(pathAssignment)) {
    bindings.push({
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      variable: match[1]!,
      value: joinPathLiteral(match[3]!, match[5]),
    });
  }
  bindings.sort((a, b) => a.index - b.index);
  for (let i = 0; i < bindings.length; i += 1) {
    const binding = bindings[i]!;
    let end = command.length;
    for (let j = i + 1; j < bindings.length; j += 1) {
      if (bindings[j]!.variable === binding.variable) {
        end = bindings[j]!.index;
        break;
      }
    }
    const body = command.slice(binding.end, end);
    if (pythonWritesVariable(body, binding.variable)) add(binding.value, false);
  }
  const definitions = /(?:^|\n|;)\s*def\s+([A-Za-z_]\w*)\s*\(\s*([A-Za-z_]\w*)[^)]*\)\s*:/g;
  const definitionMatches = [...command.matchAll(definitions)];
  for (let i = 0; i < definitionMatches.length; i += 1) {
    const match = definitionMatches[i]!;
    const name = match[1]!;
    const parameter = match[2]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = definitionMatches[i + 1]?.index ?? command.length;
    const body = command.slice(start, end);
    if (!pythonWritesVariable(body, parameter)) continue;
    const call = new RegExp(`${name}\\(\\s*(['"])([^'"\\n]+)\\1\\s*,`, 'g');
    for (const invocation of command.matchAll(call)) add(invocation[2], false);
  }
  const loops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)\s+in\s+\[([^\]\n]+)\]\s*:/g;
  const loopMatches = [...command.matchAll(loops)];
  for (let i = 0; i < loopMatches.length; i += 1) {
    const match = loopMatches[i]!;
    const variable = match[1]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = loopMatches[i + 1]?.index ?? command.length;
    const body = command.slice(start, end);
    if (!pythonWritesVariable(body, variable)) continue;
    const literal = /(['"])([^'"\n]+)\1/g;
    for (const item of match[2]!.matchAll(literal)) add(item[2], false);
  }
  const collectionLoops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s+in\s+([A-Za-z_]\w*)(\.items\(\))?\s*:/g;
  for (const match of command.matchAll(collectionLoops)) {
    const variable = match[1]!;
    const collection = match[2]!;
    const start = (match.index ?? 0) + match[0].length;
    if (!pythonWritesVariable(command.slice(start), variable)) continue;
    const assignment = new RegExp(`${collection}\\s*=\\s*`, 'g');
    let assignedAt = -1;
    for (const candidate of command.matchAll(assignment)) {
      if ((candidate.index ?? 0) >= (match.index ?? 0)) break;
      assignedAt = candidate.index ?? -1;
    }
    if (assignedAt < 0) continue;
    const literal = command.slice(assignedAt, match.index);
    if (match[3]) {
      const key = /(?:^|\n|;)\s*(['"])([^'"\n]+)\1\s*:/g;
      for (const item of literal.matchAll(key)) add(item[2], false);
    } else {
      const item = /(['"])([^'"\n]+)\1/g;
      for (const value of literal.matchAll(item)) add(value[2], false);
    }
  }
  const globLoops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)\s+in\s+Path\(\s*(['"])([^'"\n]+)\2\s*\)\.(r?glob)\(\s*(['"])([^'"\n]+)\5\s*\)\s*:/g;
  const globMatches = [...command.matchAll(globLoops)];
  for (let i = 0; i < globMatches.length; i += 1) {
    const match = globMatches[i]!;
    const variable = match[1]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = globMatches[i + 1]?.index ?? command.length;
    if (!pythonWritesVariable(command.slice(start, end), variable)) continue;
    const base = match[3]!.replace(/[\\/]+$/, '');
    const prefix = base === '.' ? '' : `${base}/`;
    add(`${prefix}${match[4] === 'rglob' ? '**/' : ''}${match[6]}`, false);
  }
  const direct = /open\(\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([wax]\+?)\3/g;
  for (const match of command.matchAll(direct)) add(match[2], false);
  const directPath =
    /\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\1\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\3)?\s*\)?\s*(?:\.\s*(?:write_text|write_bytes|unlink)\s*\(|,\s*(['"])[wax]\+?\5)/g;
  for (const match of command.matchAll(directPath)) {
    add(joinPathLiteral(match[2]!, match[4]), false);
  }
  const directOpenPath =
    /open\(\s*\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\1\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\3)?\s*\)?\s*,\s*(['"])[wax]\+?\5/g;
  for (const match of command.matchAll(directOpenPath)) {
    add(joinPathLiteral(match[2]!, match[4]), false);
  }
  const directRemove = /os\.remove\(\s*(['"])([^'"\n]+)\1\s*\)/g;
  for (const match of command.matchAll(directRemove)) add(match[2], false);
}

// ---------------------------------------------------------------------------
// Node 写盘调用：仅识别显式 write/append/rm/unlink/rename（不认 read 路径）。
// ---------------------------------------------------------------------------

function stripMatchingQuotes(raw: string): string | undefined {
  const text = raw.trim();
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2) return undefined;
  const end = text.lastIndexOf(quote);
  if (end <= 0) return undefined;
  const inner = text.slice(1, end);
  return inner.includes('\n') ? undefined : inner;
}

function resolveNodePathExpr(
  raw: string,
  position: number,
  bindings: Array<{ index: number; name: string; value: string }>,
  depth = 0,
): string | undefined {
  if (depth > 4) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const literal = stripMatchingQuotes(text);
  if (literal !== undefined) return literal;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    let value: string | undefined;
    for (const binding of bindings) {
      if (binding.index >= position) break;
      if (binding.name === text) value = binding.value;
    }
    if (value === undefined) return undefined;
    return resolveNodePathExpr(value, position, bindings, depth + 1);
  }
  const join = /^(?:path\.)?(?:join|resolve)\(\s*(.*)\s*\)$/.exec(text);
  if (join) {
    const parts: string[] = [];
    for (const arg of join[1]!.split(',')) {
      const resolved = resolveNodePathExpr(arg, position, bindings, depth + 1);
      if (resolved === undefined) return undefined;
      parts.push(resolved);
    }
    return parts.join('/');
  }
  if (text.includes('+')) {
    let out = '';
    for (const part of text.split('+')) {
      const resolved = resolveNodePathExpr(part, position, bindings, depth + 1);
      if (resolved === undefined) return undefined;
      out += resolved;
    }
    return out;
  }
  return undefined;
}

function splitNodeCallArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      cur += ch;
      if (ch === '\\') {
        if (i + 1 < raw.length) cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function nodeCallArgsAt(command: string, openParen: number): string[] | undefined {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = openParen; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return splitNodeCallArgs(command.slice(openParen + 1, i));
    }
  }
  return undefined;
}

function nodeNamedPaths(command: string, add: (token: string | undefined, allowBare: boolean) => void): void {
  if (!/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync)\b|\bfs\.promises\.(?:writeFile|appendFile|rm|unlink|rename)\b|\b(?:rm|unlink|rename)\(/.test(command)) {
    return;
  }
  const bindings: Array<{ index: number; name: string; value: string }> = [];
  const bindingRe = /(?:^|[;\n]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]+)\2/g;
  for (const match of command.matchAll(bindingRe)) {
    bindings.push({
      index: match.index ?? 0,
      name: match[1]!,
      value: `${match[2]}${match[3]}${match[2]}`,
    });
  }
  const joinBindingRe =
    /(?:^|[;\n]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(path\.(?:join|resolve)\([^;\n]*\))/g;
  for (const match of command.matchAll(joinBindingRe)) {
    bindings.push({
      index: match.index ?? 0,
      name: match[1]!,
      value: match[2]!,
    });
  }
  bindings.sort((a, b) => a.index - b.index);
  const callRe = /\b(writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|rm|unlink|rename)\s*\(/g;
  for (const match of command.matchAll(callRe)) {
    const name = match[1]!;
    const openParen = (match.index ?? 0) + match[0].length - 1;
    const args = nodeCallArgsAt(command, openParen);
    if (!args || args.length === 0) continue;
    const resolvedFirst = resolveNodePathExpr(args[0]!, match.index ?? 0, bindings);
    if (resolvedFirst === undefined) continue;
    add(resolvedFirst, true);
    if (name === 'renameSync' || name === 'rename') {
      if (args.length > 1) {
        const resolvedSecond = resolveNodePathExpr(args[1]!, match.index ?? 0, bindings);
        if (resolvedSecond !== undefined) add(resolvedSecond, true);
      }
    }
  }
}

function globRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else {
      source += /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
    }
  }
  return new RegExp(`^${source}$`);
}

export const FLAVOR_SEP_NORMALIZER: Record<string, (p: string) => string> = {
  '\\': (p) => p.replace(/\\/g, '/'),
  '/': (p) => p,
};

const FLAVOR_MATCH_NORMALIZER: Record<string, (p: string) => string> = {
  '\\': (p) => p.replace(/\\/g, '/').toLowerCase(),
  '/': (p) => p,
};

/** 具名文件、目录后代及受限 glob 的统一匹配；`.` 代表整棵工作树。Windows 路径语义下同时折叠分隔符与大小写。 */
export function shellPathMatches(named: ReadonlySet<string>, rel: string, root = ''): boolean {
  const foldMatch = FLAVOR_MATCH_NORMALIZER[pathOpsForPaths(root).sep]!;
  const normalizedRel = foldMatch(rel).replace(/^\.\//, '');
  for (const raw of named) {
    const pattern = foldMatch(raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pattern || pattern === '.') return true;
    if (pattern.includes('*')) {
      if (globRegExp(pattern).test(normalizedRel)) return true;
    } else if (normalizedRel === pattern || normalizedRel.startsWith(`${pattern}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 从 shell 命令里提取「被点名的路径」（相对/绝对原样返回，引号已剥）。
 *
 * 覆盖：`>` / `>>` 目标、tee 参数、`sed -i` / `perl -i` 的文件参数、
 * rm/mv/cp/install/ln/touch/mkdir/truncate 的尾随参数、格式化器尾随路径、
 * Python `open()`/`Path` 写调用的直接与变量绑定路径、Node 显式写盘调用。
 * 没有路径形态的 token 时返回 []。
 */
export function shellNamedPaths(command: string): string[] {
  const tokens = tokenizeShell(stripNonShellHeredocBodies(command));
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string | undefined, allowBare: boolean): void => {
    if (token === undefined || !isPathLikeToken(token, allowBare) || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  pythonNamedPaths(command, add);
  nodeNamedPaths(command, add);
  for (const segment of shellSegments(tokens)) {
    // 重定向目标：`>` / `>>` 后的第一个 token。
    for (let i = 0; i < segment.length - 1; i++) {
      if (segment[i] === '>' || segment[i] === '>>') add(segment[i + 1], true);
    }
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'find') {
      for (let i = 0; i < rest.length - 1; i++) {
        const token = rest[i]!;
        if (token === '-fprint' || token === '-fprint0' || token === '-fprintf' || token === '-fls') {
          add(rest[i + 1], true);
          i += 1;
        }
      }
      continue;
    }
    if (base === 'sort') {
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        if ((token === '-o' || token === '--output') && i + 1 < rest.length) {
          add(rest[i + 1], true);
          i += 1;
        } else if (token.startsWith('--output=')) {
          add(token.slice('--output='.length), true);
        } else if (token.startsWith('-o') && token.length > 2) {
          add(token.slice(2), true);
        }
      }
      continue;
    }
    if (base === 'git') {
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        if (token === '--output' && i + 1 < rest.length) {
          add(rest[i + 1], true);
          i += 1;
        } else if (token.startsWith('--output=')) {
          add(token.slice('--output='.length), true);
        }
      }
      continue;
    }
    if (base === 'tee') {
      for (const token of rest) add(token, true);
      continue;
    }
    if (base === 'sed' || base === 'perl') {
      if (!rest.some((token) => IN_PLACE_FLAG_RE.test(token))) continue;
      // 第一个位置参数是脚本/表达式（`s/a/b/`），其余才是文件。
      let skippedScript = false;
      for (const token of rest) {
        if (isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) continue;
        if (!skippedScript) {
          skippedScript = true;
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FILE_ARG_COMMANDS.has(base)) {
      const optionArgs = OPTION_ARG_FLAGS[base];
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        if (isOperatorToken(token)) continue;
        if (optionArgs?.has(token)) {
          i += 1; // 跳过该选项的参数（模式/日期/目录等，不是被写文件）
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FORMATTER_COMMANDS.has(base)) {
      // ruff/biome 有 check/format 等子命令，dotnet 只有 `dotnet format` 形态；
      // 子命令本身不是路径，其余只收「像路径」的 token（避免把 --write 的值臆造成路径）。
      const hasSubcommands = base === 'ruff' || base === 'biome' || base === 'dotnet';
      for (const token of rest) {
        if (hasSubcommands && FORMATTER_SUBCOMMANDS.has(token.toLowerCase())) continue;
        add(token, false);
      }
    }
  }
  return out;
}
