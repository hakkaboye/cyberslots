/**
 * shellMutationRisk — 零 Node 依赖的 shell 写盘词法判定与只读子代理角色真源。
 *
 * 从 `src/main/engine/fileMutationRiskPaths.ts` 与 `src/main/engine/fileMutationRisk.ts`
 * 下沉至 `src/shared/`，供主进程写盘风险分析与跨端赛马摘录轮次分类共用同一实现（R1 单真源）。
 */

/** 明确只读、无写信号时返回 false 的基础命令。 */
export const READ_ONLY_BASE_COMMANDS = new Set([
  'cd', 'ls', 'dir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'find', 'pwd',
  'which', 'where', 'whoami', 'echo', 'printf', 'wc', 'sort', 'uniq', 'diff',
  'stat', 'file', 'du', 'df',
]);

/** 只要出现即视为可能写盘的基础命令（未知命令同样保守视为可能写）。 */
export const WRITE_BASE_COMMANDS = new Set([
  'rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate', 'dd',
  'chmod', 'chown', 'tee', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo',
  'make', 'python', 'python3', 'node', 'deno', 'biome',
  'rustfmt', 'gofmt', 'black', 'ruff', 'clang-format', 'dotnet', 'swiftformat',
]);

/** 仅在带 `--fix` / `-w` / `--write` 时视为写盘的检查/格式化命令。 */
const CONDITIONAL_LINT_FORMAT_COMMANDS = new Set(['eslint', 'oxlint', 'prettier']);

/** 会让 eslint / oxlint / prettier 写盘的旗标。 */
const LINT_WRITE_FLAG_RE = /^(?:--fix|-w|--write(?:=.*)?)$/;

/** git 的只读子命令（其余子命令 + 无子命令 = 保守视为可能写）。 */
export const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame',
  'describe', 'remote',
]);

/** find 的「会执行外部命令/删除」参数：出现即视为可能写盘。 */
export const FIND_EXEC_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir']);

/** find 的「直接写输出文件」参数：出现即视为可能写盘。 */
const FIND_WRITE_FLAGS = new Set(['-fprint', '-fprint0', '-fprintf', '-fls']);

/** sort 的输出文件参数（-o / -oFILE / --output / --output=FILE）。 */
const SORT_OUTPUT_FLAG_RE = /^(?:-o.*|--output(?:=.*)?)$/;

/** git 的输出文件参数（--output / --output=FILE，如 `git diff --output=out.txt`）。 */
const GIT_OUTPUT_FLAG_RE = /^--output(?:=.*)?$/;

/** sed/perl 的原地改写参数（-i / -i.bak / -pi / --in-place）。 */
export const IN_PLACE_FLAG_RE = /^(?:-[A-Za-z]*i[A-Za-z.]*|--in-place(?:=.*)?)$/;

/** shell 串联符（同时也是片段分隔符）。 */
export const SEGMENT_OPERATORS = new Set(['|', ';', '&']);

/** 非 shell 解释器宿主：其引号 heredoc 正文只喂脚本解析、不喂 shell 词法切分。 */
const NON_SHELL_HEREDOC_HOSTS = new Set(['cat', 'python', 'python3', 'node', 'nodejs']);

const HEREDOC_QUOTED_RE = /(?<!<)<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)")/g;

/** 已知只读子代理角色（Explore / Research / Plan / Scout / Reviewer）。 */
export const READ_ONLY_SUBAGENT_ROLES = new Set([
  'research',
  'researcher',
  'explore',
  'explorer',
  'plan',
  'planner',
  'scout',
  'reviewer',
  'security-reviewer',
  'code-reviewer',
  'code-auditor',
  'read-only',
  'readonly',
]);

/** 判断子代理 `agentType` 是否属于已知只读角色（自动剥离 `namespace:slug` 前缀）。 */
export function isReadOnlySubagentRole(agentType: string | undefined): boolean {
  const raw = agentType?.trim().toLowerCase();
  if (!raw) return false;
  return READ_ONLY_SUBAGENT_ROLES.has(raw.slice(raw.lastIndexOf(':') + 1));
}

/** 词法切分：剥引号，把重定向/管道/串联符切成独立 token（不做变量展开）。 */
export function tokenizeShell(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const flush = (): void => {
    if (cur.length > 0) {
      out.push(cur);
      cur = '';
    }
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      flush();
      out.push(';');
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    if (ch === '>') {
      flush();
      if (command[i + 1] === '>') {
        out.push('>>');
        i += 1;
      } else {
        out.push('>');
      }
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      flush();
      if (command[i + 1] === ch) i += 1;
      out.push(ch);
      continue;
    }
    cur += ch;
  }
  flush();
  return out;
}

/** token → 以串联符为界的命令片段。 */
export function shellSegments(tokens: string[]): string[][] {
  const segments: string[][] = [];
  let cur: string[] = [];
  for (const token of tokens) {
    if (SEGMENT_OPERATORS.has(token)) {
      if (cur.length > 0) segments.push(cur);
      cur = [];
      continue;
    }
    cur.push(token);
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

/** 片段的基础命令 + 其后的 token（跳过 `FOO=bar` 环境变量前缀）。 */
export function baseCommand(segment: string[]): { base: string; rest: string[] } | null {
  let i = 0;
  while (i < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]!)) i += 1;
  if (i >= segment.length) return null;
  return { base: segment[i]!.toLowerCase(), rest: segment.slice(i + 1) };
}

/** git 子命令（跳过 `-C <path>` / `-c <kv>` 等带参全局选项）。 */
function gitSubcommand(rest: string[]): string | null {
  const takesArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (SEGMENT_OPERATORS.has(token) || token === '>' || token === '>>') return null;
    if (takesArg.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return token.toLowerCase();
  }
  return null;
}

function heredocHostWord(line: string, markerIndex: number): string | undefined {
  const beforeMarker = line.slice(0, markerIndex).trim();
  const segments = beforeMarker.split(/(?:&&|\|\||[;|])/);
  let rest = (segments[segments.length - 1] ?? '').trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(rest)) rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '');
  const word = rest.trimStart().split(/\s+/, 1)[0];
  if (!word) return undefined;
  const base = word.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (NON_SHELL_HEREDOC_HOSTS.has(base) || /^python3(?:\.\d+)?$/.test(base)) return base;
  return undefined;
}

/**
 * 剥离非 shell 解释器（cat/python/node）的引号 heredoc 正文，保留首行重定向与
 * 后续命令，避免正文内嵌代码的 `>` 干扰 shell 词法切分；`bash`/`sh`/`zsh`
 * 等 shell 解释器的 heredoc 维持原样供 shell 切分发现真实写命令。
 */
export function stripNonShellHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const markers = [...line.matchAll(HEREDOC_QUOTED_RE)];
    if (markers.length === 0 || !heredocHostWord(line, markers[0]!.index ?? 0)) {
      out.push(line);
      i += 1;
      continue;
    }
    let cleaned = line;
    for (let j = markers.length - 1; j >= 0; j -= 1) {
      const marker = markers[j]!;
      cleaned = cleaned.slice(0, marker.index) + cleaned.slice(marker.index! + marker[0].length);
    }
    out.push(cleaned);
    i += 1;
    for (const marker of markers) {
      const stripTabs = marker[1] === '-';
      const tag = marker[2] ?? marker[3] ?? '';
      while (i < lines.length) {
        const bodyLine = stripTabs ? lines[i]!.replace(/^\t+/, '') : lines[i]!;
        i += 1;
        if (bodyLine === tag || bodyLine.trimEnd() === tag) break;
      }
    }
  }
  return out.join('\n');
}

/**
 * 该 shell 命令是否可能写工作区文件。
 *
 * 判定顺序：出现重定向（`>` / `>>`）→ 可能写；逐片段看基础命令：
 * 明确只读白名单（find 额外检查 -delete/-exec；sed/perl 额外检查 -i；
 * eslint/oxlint/prettier 仅在含 `--fix`/`-w`/`--write` 时视为写）→ 只读；
 * 写类命令/未知命令 → 可能写。整条命令都只读才返回 false。
 */
export function commandMayWrite(command: string): boolean {
  const trimmed = stripNonShellHeredocBodies(command).trim();
  if (!trimmed) return false;
  const tokens = tokenizeShell(trimmed);
  if (tokens.some((token) => token === '>' || token === '>>')) return true;
  for (const segment of shellSegments(tokens)) {
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'git') {
      const sub = gitSubcommand(rest);
      if (sub === null) return true;
      if (sub === 'config') {
        const idx = rest.findIndex((token) => token.toLowerCase() === 'config');
        const after = idx >= 0 ? rest.slice(idx + 1) : [];
        if (!after.includes('--get')) return true;
        continue;
      }
      if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
      if (rest.some((token) => GIT_OUTPUT_FLAG_RE.test(token))) return true;
      continue;
    }
    if (CONDITIONAL_LINT_FORMAT_COMMANDS.has(base)) {
      if (rest.some((token) => LINT_WRITE_FLAG_RE.test(token))) return true;
      continue;
    }
    if (WRITE_BASE_COMMANDS.has(base)) return true;
    if (base === 'sed' || base === 'perl') {
      if (rest.some((token) => IN_PLACE_FLAG_RE.test(token))) return true;
      continue;
    }
    if (base === 'find') {
      if (rest.some((token) => FIND_EXEC_FLAGS.has(token) || FIND_WRITE_FLAGS.has(token))) return true;
      continue;
    }
    if (base === 'sort') {
      if (rest.some((token) => SORT_OUTPUT_FLAG_RE.test(token))) return true;
      continue;
    }
    if (!READ_ONLY_BASE_COMMANDS.has(base)) return true;
  }
  return false;
}
