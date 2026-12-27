/**
 * readOnlyPolicy — 只读侧聊分支的唯一纯函数策略叶模块（零适配器 / I/O 依赖）。
 *
 * 统一三件事，任何适配器都不得自建第二份：
 *  1. L3 辅助只读指令与 L2 拒止文案；
 *  2. 归一化工具动作模型（协议无关）；
 *  3. 「默认拒绝」的纯读白名单裁决器：未知 / 读写混合 / 写 / 执行 / 子代理 /
 *     计划退出 / 浏览器与桌面控制 / MCP / 未知工具一律拒绝，仅显式纯读动作放行。
 */

import { L } from '../i18n';

export const READONLY_SYSTEM_INSTRUCTION_ZH =
  '【只读问答分支】本会话是临时只读问答分支：只允许读取文件、代码搜索、目录列举、静态只读查询、纯读网络检索（WebFetch/WebSearch）、基于上下文问答与向用户提问。禁止一切文件创建/编辑/删除/重命名、非沙箱 Shell/命令执行、写型或独立子代理派发、浏览器/电脑控制、跨会话派发、外部 MCP 调用、计划实施、工作树写操作与文件级回退，也不要进入 Plan 工作流。若请求需要写入或有副作用操作，请明确说明只读限制，并基于已读取的信息直接用文字作答。';
export const READONLY_SYSTEM_INSTRUCTION_EN =
  '【Read-only Q&A branch】This session is a temporary read-only Q&A branch: you may only read files, search code, list directories, run static read-only queries, perform read-only web retrieval (WebFetch/WebSearch), answer from context, and ask the user questions. Do not create, edit, delete, or rename files; do not run shells/commands outside the sandbox; do not dispatch write or detached subagents; do not use browser/computer control or cross-session dispatch; do not call external MCP; do not implement plans, perform worktree write operations, or roll back files; do not enter any Plan workflow. If a request requires writes or side effects, state the read-only limit and answer in text from the information already read.';
export const READONLY_DENY_MESSAGE_ZH =
  '只读问答分支禁止执行该操作（写入/命令/子代理/计划实施/控制类工具等）。请基于已读取的信息直接用文字回答用户。';
export const READONLY_DENY_MESSAGE_EN =
  'The read-only Q&A branch forbids this operation (writes, commands, subagents, plan implementation, control tools, etc.). Answer the user in text from the information already read.';

/** 当前主进程界面语言对应的只读系统指令（随 mainLang 动态切换，不落盘）。 */
export function readOnlySystemInstruction(): string {
  return L(READONLY_SYSTEM_INSTRUCTION_ZH, READONLY_SYSTEM_INSTRUCTION_EN);
}

/** 当前主进程界面语言对应的只读拒绝文案。 */
export function readOnlyDenyMessage(): string {
  return L(READONLY_DENY_MESSAGE_ZH, READONLY_DENY_MESSAGE_EN);
}

/** 兼容旧导出（仅保留中文常量供既有测试/引用；生产路径必须调用 readOnlySystemInstruction）。 */
export const READONLY_SYSTEM_INSTRUCTION = READONLY_SYSTEM_INSTRUCTION_ZH;
export const READONLY_DENY_MESSAGE = READONLY_DENY_MESSAGE_ZH;

/** 归一化工具动作（协议无关）。 */
export type ReadOnlyToolAction =
  | 'read-file'
  | 'list-dir'
  | 'search'
  | 'lsp'
  | 'web-read'
  | 'ask-user'
  | 'write-file'
  | 'execute'
  | 'subagent'
  | 'plan-exit'
  | 'browser-control'
  | 'computer-control'
  | 'mcp'
  | 'unknown';

const READ_ONLY_ACTIONS: ReadonlySet<ReadOnlyToolAction> = new Set([
  'read-file',
  'list-dir',
  'search',
  'lsp',
  'web-read',
  'ask-user',
]);

const PURE_READ_TOOL_NAMES: Readonly<Record<string, ReadOnlyToolAction>> = {
  read: 'read-file',
  read_file: 'read-file',
  file_read: 'read-file',
  view_file: 'read-file',
  readfile: 'read-file',
  glob: 'search',
  grep: 'search',
  grep_search: 'search',
  find: 'search',
  find_by_name: 'search',
  search: 'search',
  rg: 'search',
  ast_grep: 'search',
  ls: 'list-dir',
  list: 'list-dir',
  list_dir: 'list-dir',
  listdir: 'list-dir',
  lsp: 'lsp',
  ast_grep_search: 'search',
  webfetch: 'web-read',
  web_search: 'web-read',
  websearch: 'web-read',
  web_fetch: 'web-read',
  search_web: 'web-read',
  read_url_content: 'web-read',
  fetch: 'web-read',
  ask: 'ask-user',
  ask_user: 'ask-user',
  askuserquestion: 'ask-user',
  question: 'ask-user',
};

const WRITE_ACTIONS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'patch',
  'ast_edit',
  'delete',
  'move',
  'rename',
]);
const EXECUTE_ACTIONS = new Set([
  'bash',
  'shell',
  'powershell',
  'execute',
  'eval',
  'terminal',
  'command',
  'run_command',
  'killbash',
  'killshell',
]);
const SUBAGENT_ACTIONS = new Set(['task', 'agent', 'subagent', 'teamcreate', 'teamdelete']);
const PLAN_EXIT_ACTIONS = new Set(['exitplanmode', 'enterplanmode', 'todo_write', 'todowrite', 'taskcreate', 'taskupdate']);
const BROWSER_ACTIONS = new Set(['browser', 'browser_navigate', 'browser_click']);
const COMPUTER_ACTIONS = new Set(['computer', 'computer_use']);

/** 归一化任意引擎工具名 → 协议无关动作（未知一律 unknown）。 */
export function normalizeReadOnlyToolAction(toolName: string | undefined): ReadOnlyToolAction {
  const raw = (toolName ?? '').trim();
  if (!raw) return 'unknown';
  if (/^(?:mcp__|mcp:)/i.test(raw)) return 'mcp';
  const lower = raw.toLowerCase();
  const direct = PURE_READ_TOOL_NAMES[lower];
  if (direct) return direct;
  if (WRITE_ACTIONS.has(lower)) return 'write-file';
  if (EXECUTE_ACTIONS.has(lower)) return 'execute';
  if (SUBAGENT_ACTIONS.has(lower)) return 'subagent';
  if (PLAN_EXIT_ACTIONS.has(lower)) return 'plan-exit';
  if (BROWSER_ACTIONS.has(lower)) return 'browser-control';
  if (COMPUTER_ACTIONS.has(lower)) return 'computer-control';
  return 'unknown';
}

export interface ReadOnlyDecision {
  readonly allow: boolean;
  readonly action: ReadOnlyToolAction;
  readonly reason: string;
}

/** 只读白名单裁决器：默认拒绝，仅显式纯读动作放行。 */
export function decideReadOnlyTool(toolName: string | undefined): ReadOnlyDecision {
  const action = normalizeReadOnlyToolAction(toolName);
  const allow = READ_ONLY_ACTIONS.has(action);
  return {
    allow,
    action,
    reason: allow ? `read-only:${action}` : `denied:${action}`,
  };
}

/** 语义化只读 kind（ACP toolCall.kind 等协议提示）→ 动作。 */
const READ_ONLY_KIND_HINTS: Readonly<Record<string, ReadOnlyToolAction>> = {
  read: 'read-file',
  read_file: 'read-file',
  'read-file': 'read-file',
  list: 'list-dir',
  'list-dir': 'list-dir',
  search: 'search',
  grep: 'search',
  glob: 'search',
  find: 'search',
  lsp: 'lsp',
  fetch: 'web-read',
  webfetch: 'web-read',
  'web-read': 'web-read',
  web_search: 'web-read',
  ask: 'ask-user',
  ask_user: 'ask-user',
  ask_user_question: 'ask-user',
};

interface TitleAnalysis {
  readonly pureRead: ReadOnlyToolAction | undefined;
  readonly forbidden: ReadOnlyToolAction | undefined;
}

const TITLE_FORBIDDEN_ZH_RE = /删除|写入|编辑|修改文件|创建|新建|移动|重命名|执行|运行命令|终端|子代理|派发代理|进入计划|退出计划|实施计划|浏览器|电脑控制/;
const TITLE_PURE_READ_ZH_RE = /读取|查看|搜索|检索|查找|列出|目录列举|获取网页|网页检索|提问|询问/;

/** 标题里未收录进工具动作枚举、但语义明确是写/执行/控制的常见动词（出现即否决）。 */
const TITLE_FORBIDDEN_WORDS = new Set([
  'delete', 'remove', 'create', 'write', 'edit', 'modify', 'rename', 'move', 'copy', 'append',
  'overwrite', 'truncate', 'destroy', 'rm', 'mv', 'cp', 'touch', 'mkdir', 'rmdir', 'chmod', 'chown',
  'execute', 'run', 'exec', 'spawn', 'kill', 'terminate', 'install', 'uninstall', 'deploy', 'publish',
  'commit', 'push', 'pull', 'merge', 'rebase', 'reset', 'revert', 'patch', 'apply', 'upload', 'post',
  'put', 'command', 'shell', 'bash', 'powershell', 'cmd', 'terminal', 'subagent', 'agent', 'plan',
  'browser', 'computer', 'workflow', 'schedule', 'cron', 'worktree',
]);

const OMP_APPROVAL_HEADER_RE = /^Allow tool: ([^\s]+)$/;
const OMP_APPROVAL_PREFIX_RE = /^Allow tool:\s+/;
const OMP_SAFE_LOCATOR_LINE_RE =
  /^(?:path|file|files|pattern|query|url|location|locations|dir|directory|glob|offset|limit|lines)\s*:(.*)$/i;
const OMP_ORIGIN_LINE_RE = /^origin\s*:/i;
const TITLE_LINE_SPLIT_RE = /\r\n|\r|\n|\u2028|\u2029/;
const UNSAFE_CONTROL_OR_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const SHELL_CHAIN_IN_TITLE_RE = /&&|\|\||[;|&|`><；｜]|\$\(|\$\{/;
const URL_SHELL_CHAIN_RE = /&&|\|\||[;|`><；｜]|\$\(|\$\{/;
const FILE_DISPLAY_TITLE_RE = /^File\s+([^\r\n]+)$/;
const FILE_VERB_AFTER_CONJ_RE =
  /\b(?:and|then)\s+(?:delete|remove|create|write|edit|modify|rename|move|copy|append|overwrite|truncate|destroy|execute|run|exec|spawn|kill|terminate|install|uninstall|deploy|publish|commit|push|pull|merge|rebase|reset|revert|patch|apply|upload|post|put|rm|mv|cp|chmod|chown|bash|shell|sh|powershell|cmd|command|terminal|subagent|agent|plan)\b/i;
const FILE_COMMAND_PREFIX_RE =
  /^(?:rm|mv|cp|chmod|chown|bash|sh|powershell|cmd|curl|wget|python|node|exec|eval|run|kill|delete|write|edit)\s/i;
const WEB_SEARCH_DISPLAY_TITLE_RE = /^"(?:\\.|[^"\\\r\n])*"\s+on\s+Web$/;
const URL_DISPLAY_TITLE_RE = /^https?:\/\/[^\s]+$/i;
const MCP_TOKEN_IN_TITLE_RE = /(?:^|[^A-Za-z0-9_])mcp(?:__|:)/i;

function isPrivateOrLocalIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateOrLocalHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    const d = Number(v4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return isPrivateOrLocalIpv4(a, b);
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
    const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (mappedDotted) {
      return isPrivateOrLocalIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]));
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16);
      return isPrivateOrLocalIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
  }
  return false;
}

function isSafeReadOnlyUrl(raw: string): boolean {
  if (UNSAFE_CONTROL_OR_BIDI_RE.test(raw) || URL_SHELL_CHAIN_RE.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isPrivateOrLocalHost(parsed.hostname)) return false;
  return true;
}

type StructuredTitleVerdict = 'allow' | 'deny' | 'none';

function checkStructuredDisplayTitle(
  title: string,
  action: ReadOnlyToolAction,
  hasExplicitToolName: boolean,
): StructuredTitleVerdict {
  const isFileShape = FILE_DISPLAY_TITLE_RE.test(title);
  const isWebSearchShape = /^"[\s\S]*"\s+on\s+Web$/.test(title);
  const isUrlShape = URL_DISPLAY_TITLE_RE.test(title);
  if (!isFileShape && !isWebSearchShape && !isUrlShape) return 'none';

  if (UNSAFE_CONTROL_OR_BIDI_RE.test(title) || TITLE_LINE_SPLIT_RE.test(title)) {
    return 'deny';
  }
  if (isFileShape) {
    if (action !== 'read-file' && action !== 'list-dir' && action !== 'search') return 'none';
    const fileMatch = FILE_DISPLAY_TITLE_RE.exec(title);
    const target = fileMatch?.[1]?.trim() ?? '';
    if (
      !target ||
      SHELL_CHAIN_IN_TITLE_RE.test(target) ||
      FILE_VERB_AFTER_CONJ_RE.test(target) ||
      FILE_COMMAND_PREFIX_RE.test(target) ||
      TITLE_FORBIDDEN_ZH_RE.test(target)
    ) {
      return 'deny';
    }
    return 'allow';
  }
  if (isWebSearchShape) {
    const canMatchWeb = action === 'web-read' || (!hasExplicitToolName && (action === 'read-file' || action === 'search'));
    if (!canMatchWeb) return 'none';
    if (!WEB_SEARCH_DISPLAY_TITLE_RE.test(title) || SHELL_CHAIN_IN_TITLE_RE.test(title)) {
      return 'deny';
    }
    return 'allow';
  }
  if (isUrlShape) {
    const canMatchUrl = action === 'web-read' || (!hasExplicitToolName && action === 'read-file');
    if (!canMatchUrl) return 'none';
    return isSafeReadOnlyUrl(title) ? 'allow' : 'deny';
  }
  return 'none';
}

function analyzeOmpHeaderTitle(title: string): TitleAnalysis | undefined {
  if (!OMP_APPROVAL_PREFIX_RE.test(title)) return undefined;
  const lines = title.split(TITLE_LINE_SPLIT_RE);
  const firstLine = (lines[0] ?? '').trim();
  const bodyLines = lines.slice(1).map((line) => line.trim()).filter(Boolean);
  if (bodyLines.length === 0) return undefined;
  const headerMatch = OMP_APPROVAL_HEADER_RE.exec(firstLine);
  if (!headerMatch) return undefined;
  const headerTool = headerMatch[1]!;
  if (MCP_TOKEN_IN_TITLE_RE.test(headerTool)) {
    return { pureRead: undefined, forbidden: 'mcp' };
  }
  for (const line of bodyLines) {
    if (OMP_ORIGIN_LINE_RE.test(line)) {
      return { pureRead: undefined, forbidden: /mcp/i.test(line) ? 'mcp' : 'write-file' };
    }
    const loc = OMP_SAFE_LOCATOR_LINE_RE.exec(line);
    if (!loc) return { pureRead: undefined, forbidden: 'write-file' };
    const value = loc[1]?.trim() ?? '';
    if (!value || SHELL_CHAIN_IN_TITLE_RE.test(value) || TITLE_FORBIDDEN_ZH_RE.test(value)) {
      return { pureRead: undefined, forbidden: 'write-file' };
    }
  }
  return analyzeTitle(firstLine);
}

/**
 * 分析自由文本标题：**不再取首词命中白名单**；必须扫描全部 token，
 * 任一写/执行/控制动作出现即否决，只有存在明确纯读动作且无写动作才可支持纯读。
 * 未知名词（文件名/路径/描述词）允许作为中性说明，不构成放行证据。
 * 对 OMP 的 `Allow tool: <name>\nPath: ...` 结构化多行模板，严格按全行换行符拆分，
 * 仅当后续非空行全是非空纯定位字段且不含 shell 元字符 / Origin / 中文禁词时，才只审校首行；
 * 任一异常正文行直接 fail-closed 拒止，不再回落全文扫描。
 */
function analyzeTitle(title: string): TitleAnalysis {
  if (UNSAFE_CONTROL_OR_BIDI_RE.test(title)) {
    return { pureRead: undefined, forbidden: 'write-file' };
  }
  if (MCP_TOKEN_IN_TITLE_RE.test(title)) {
    return { pureRead: undefined, forbidden: 'mcp' };
  }
  const ompHeader = analyzeOmpHeaderTitle(title);
  if (ompHeader) return ompHeader;
  if (TITLE_FORBIDDEN_ZH_RE.test(title)) {
    return { pureRead: undefined, forbidden: 'write-file' };
  }
  const tokens = title.match(/[A-Za-z_][A-Za-z0-9_:-]*/g) ?? [];
  let pureRead: ReadOnlyToolAction | undefined;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (TITLE_FORBIDDEN_WORDS.has(lower)) {
      return { pureRead: undefined, forbidden: 'write-file' };
    }
    const action = normalizeReadOnlyToolAction(token);
    if (action === 'unknown') continue;
    if (!READ_ONLY_ACTIONS.has(action)) {
      return { pureRead: undefined, forbidden: action };
    }
    pureRead ??= action;
  }
  if (!pureRead && TITLE_PURE_READ_ZH_RE.test(title)) pureRead = 'read-file';
  return { pureRead, forbidden: undefined };
}

function kindDecision(kind: string): ReadOnlyDecision | undefined {
  if (!kind) return undefined;
  const key = kind.trim().toLowerCase();
  const hinted = READ_ONLY_KIND_HINTS[key];
  if (hinted) {
    return READ_ONLY_ACTIONS.has(hinted)
      ? { allow: true, action: hinted, reason: `read-only:${hinted}` }
      : { allow: false, action: hinted, reason: `denied:${hinted}` };
  }
  const normalized = normalizeReadOnlyToolAction(key);
  if (normalized === 'unknown') {
    return { allow: false, action: 'unknown', reason: 'denied:unknown-kind' };
  }
  return READ_ONLY_ACTIONS.has(normalized)
    ? { allow: true, action: normalized, reason: `read-only:${normalized}` }
    : { allow: false, action: normalized, reason: `denied:${normalized}` };
}

/**
 * 统一权限请求裁决（默认拒绝，多字段互证）：`toolName` / `kind` / `title`
 * 任一可信字段出现写、执行、控制或未知动作，或字段之间矛盾，立即拒绝；
 * 仅当所有有效证据都支持纯读且至少有一个纯读证据时放行。标题不再首词启发式。
 */
export function decideReadOnlyPermissionRequest(input: {
  toolName?: string | undefined;
  kind?: string | undefined;
  title?: string | undefined;
}): ReadOnlyDecision {
  let positive: ReadOnlyDecision | undefined;
  const toolName = (input.toolName ?? '').trim();
  if (toolName) {
    const named = decideReadOnlyTool(toolName);
    if (!named.allow) {
      return { allow: false, action: named.action, reason: `denied:tool-field:${named.reason}` };
    }
    positive = named;
  }
  const kind = (input.kind ?? '').trim();
  if (kind) {
    const kd = kindDecision(kind);
    if (kd && !kd.allow) return { allow: false, action: kd.action, reason: `denied:kind-field:${kd.reason}` };
    if (kd) positive ??= kd;
  }
  const title = (input.title ?? '').trim();
  if (title) {
    if (OMP_APPROVAL_PREFIX_RE.test(title) && toolName) {
      const firstLine = title.split(TITLE_LINE_SPLIT_RE)[0]?.trim() ?? '';
      const headerMatch = OMP_APPROVAL_HEADER_RE.exec(firstLine);
      if (headerMatch && headerMatch[1]!.toLowerCase() !== toolName.toLowerCase()) {
        return { allow: false, action: 'write-file', reason: 'denied:title-field:header-mismatch' };
      }
    }
    if (positive) {
      const verdict = checkStructuredDisplayTitle(title, positive.action, toolName.length > 0);
      if (verdict === 'allow') {
        return { allow: true, action: positive.action, reason: positive.reason };
      }
      if (verdict === 'deny') {
        return { allow: false, action: 'write-file', reason: 'denied:title-field:unsafe-display-title' };
      }
    }
    const analyzed = analyzeTitle(title);
    if (analyzed.forbidden) {
      return { allow: false, action: analyzed.forbidden, reason: `denied:title-field:${analyzed.forbidden}` };
    }
    if (!analyzed.pureRead) {
      return { allow: false, action: 'unknown', reason: 'denied:title-field:unverified' };
    }
    positive ??= { allow: true, action: analyzed.pureRead, reason: `read-only:${analyzed.pureRead}` };
  }
  if (!positive) return { allow: false, action: 'unknown', reason: 'denied:no-evidence' };
  return { allow: true, action: positive.action, reason: positive.reason };
}

export type ToolAction = ReadOnlyToolAction;

export function isReadOnlyToolAction(action: ReadOnlyToolAction): boolean {
  return READ_ONLY_ACTIONS.has(action);
}

export function isReadOnlyToolName(toolName: string | undefined): boolean {
  return decideReadOnlyTool(toolName).allow;
}

/** 日志摘要用的类别名（绝不携带文件内容 / 写入 payload / 完整路径）。 */
export function readOnlyToolCategory(toolName: string | undefined): string {
  return normalizeReadOnlyToolAction(toolName);
}

/** Claude 只读工具白名单（与 `--disallowedTools` 黑名单双层封堵）。 */
export const CLAUDE_READONLY_ALLOWED_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'AskUserQuestion',
] as const;

/** Claude 只读禁用内置工具清单（写 / 执行 / 子代理 / 计划 / 任务）。 */
export const CLAUDE_READONLY_DISALLOWED_TOOLS = [
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'PowerShell',
  'REPL',
  'Agent',
  'Task',
  'TeamCreate',
  'TeamDelete',
  'EnterPlanMode',
  'ExitPlanMode',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'KillShell',
  'KillBash',
] as const;

/** OMP 只读工具白名单（经 omp 19.6.0 实机探针核验：find/lsp 在 `--no-tools` 下不可用）。 */
export const OMP_READONLY_TOOLS = ['read', 'grep', 'glob', 'web_search', 'ask'] as const;

/** Pi 只读工具白名单（经 pi 1.10.0 实机探针核验）。 */
export const PI_READONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const;

/** 将工具名清单归一化为分类集合，供 attestation 校验（未知工具 → 'unknown' 触发 fail-closed）。 */
export function classifyReadOnlyToolList(toolNames: readonly string[]): {
  allowed: boolean;
  denied: string[];
} {
  const denied: string[] = [];
  for (const name of toolNames) {
    if (!isReadOnlyToolName(name)) denied.push(readOnlyToolCategory(name));
  }
  return { allowed: denied.length === 0, denied };
}
