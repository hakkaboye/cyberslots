/**
 * shellCommand — 命令卡**展示标签**的唯一清洗实现（纯函数，无副作用）。
 *
 * 为什么落点在引擎适配器：`tool.upsert.title` 在本仓已是「显示标签」契约
 * （Claude 用 toolSubject 拼、KAP 拼「等待后台任务：X」），原始命令另有其位
 * （子代理过程流条目的 input、工具明细）。适配器里洗一次，两个平台、后台任务
 * 公告（取的是卡 title）、会话导出/搜索一次全覆盖；渲染层不必各自再洗一遍。
 *
 * 只剥三类**包装噪声**（都不携带用户信息）：
 *   0. shell 提示符标记：omp 的 ACP 卡标题 = `` `$ ${command}` `` —— 引擎自加的展示
 *      糖（见 stripPromptMark），且不剥它会挡住下面两项；
 *   1. shell 解释器包装：`"…\pwsh.exe" -NoProfile -Command '<脚本>'`。codex 几乎
 *      每条命令都套（实测 70%）、omp 部分套（16%）—— 行标签被同一段绝对路径前缀
 *      吃满截断宽度，行与行看上去一模一样，无法分辨；
 *   2. 引擎自加的 `cd <会话cwd>; ` 前缀（omp 的 exec 包装）—— 同样占满截断宽度。
 *      **只在路径与会话 cwd 相同时剥**：模型自己写的 `cd /tmp && …` 是有意的换
 *      目录，必须原样保留。路径等价含 MSYS 形态（`/d/foo` ≡ `D:\foo`，见 samePath）。
 *
 * 两个入口共用同一条剥壳流程，差别只在是否切首行：
 *   - `shellCommandLabel`（单行语义，用于子代理过程流行/明细行）：取脚本体首行；
 *   - `shellCommandTitle`（主时间线卡标题）：剥壳后**保留全部行** —— 标题是这条命令
 *     唯一的持久化展示位（展开区只有输出），切掉后续行等于丢内容；渲染层按单行截断，
 *     保留多行既让首行可见又不丢后文。
 * 未包装的命令原样返回（不切行），只做可能存在的 cd 前缀剥离。
 */

/** 首个 token 是否就是 shell 解释器（可带引号、绝对路径或裸名，可带 .exe）。 */
function isShellToken(token: string): boolean {
  const bare = token.replace(/^["']|["']$/g, '');
  return /(?:^|[\\/])(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(bare);
}

/**
 * 剥掉开头的 **shell 提示符标记**：omp 的 ACP 卡标题就是 `` `$ ${command}` ``
 * （acp-event-mapper.ts `buildToolStartText`），即「`$ ` + 模型实际写的命令」——
 * 是引擎自加的展示糖，不含命令信息。留着有两个害处：① 每张卡都白占两个字符的
 * 截断宽度；② 挡住后面的剥壳与 cd 前缀剥离（`$ cd /d/<cwd> && …` 因 `^cd` 锚不上
 * 而**整条形同未清洗**，实测本机 155 张卡）。
 *
 * 只认 `$` + **空白**：`$HOME/bin/x`、`$(…)` 是合法命令，不能误剥；
 * 纯 `$` 无空白同样原样保留（非空输入恒非空的不变量）。
 */
function stripPromptMark(command: string): string {
  return command.replace(/^\$\s+/, '').trim() || command;
}

/** 解释器后面的开关 + 命令旗标（`-NoProfile -Command` / `-lc` / `/c` …）。 */
const SHELL_FLAG_RE = /^(?:(?:-NoProfile|-NoLogo|-NonInteractive|-Login|-l|-i)\s+)*(?:-CommandWithArgs|-Command|-c|\/c|-lc|-ic)\s+([\s\S]*)$/i;

/** 剥掉脚本体最外层的一对引号（内层引号原样保留）。
 *
 *  判定：首字符是引号，且**紧随其后第一个未被反斜杠转义的同类引号正是末字符** ——
 *  这才说明这一对引号包住了整段脚本。反例 `bash -c 'printf a' && printf 'b'`：首个
 *  引号在 `printf a` 后就闭合了，末引号是新开的，硬剥会得到半截引号
 *  `printf a' && printf 'b`（实测）。
 *  真机形态（omp / kimi）脚本里带 `\"` 转义的内层引号（`/C:\"theme-color\"`、
 *  `\"Registry::…\"`），转义的跳过、只看未转义的，因此照剥 ✓。 */
function unquoteScript(body: string): string {
  const quote = body[0];
  if (quote !== "'" && quote !== '"') return body;
  if (body[body.length - 1] !== quote) return body;
  const inner = body.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== quote) continue;
    // 转义判定按**连续反斜杠数**取奇偶：`\"` 是转义的引号，`\\"` 是「一个反斜杠 + 真
    // 引号」（反斜杠自身被转义）。只看前一个字符会把后者也当转义跳过，进而把不配对的
    // 引号剥掉（实测 `"a\\"b"` 被剥成 `a\\"b`）。
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && inner[k] === '\\'; k--) backslashes++;
    if (backslashes % 2 === 1) continue;
    return body; // 第一个未转义引号不是末字符 → 这对引号不属于整段脚本
  }
  return inner.trim() || body;
}

/** 路径比较模式：`label` 保留历史宽松语义（适配引擎既有标题兼容）；`strict` 严格匹配（双端展示层与展开区同源）。 */
export type ShellPathMode = 'label' | 'strict';

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

function isWindowsPathStrict(p: string): boolean {
  return WIN_DRIVE_PATH_RE.test(p) || p.startsWith('\\\\');
}

function isStrictAbsoluteCwd(cwd: string): boolean {
  return isWindowsPathStrict(cwd) || cwd.startsWith('/');
}

function hasOddTrailingBackslashes(s: string): boolean {
  let count = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

function normWindowsPath(
  s: string,
  opts: { trimOuter: boolean; stripQuotes: boolean; lowercase: boolean; preserveDriveRoot: boolean },
): string {
  const trimmed = opts.trimOuter ? s.trim() : s;
  const unquoted = opts.stripQuotes ? trimmed.replace(/^["']|["']$/g, '') : trimmed;
  const unified = unquoted.replace(/\\/g, '/');
  // 保留开头恰为 `//` 的 UNC / 双斜杠语义；`///` 及以上按重复分隔符折成单个 `/`。
  const keepDouble = unified.startsWith('//') && !unified.startsWith('///');
  const collapsed = unified.replace(/\/{2,}/g, '/');
  const full = keepDouble ? `/${collapsed}` : collapsed;
  let out: string;
  if (opts.preserveDriveRoot && /^[A-Za-z]:\/+$/.test(full)) out = `${full[0]}:/`;
  else if (full === '/' || full === '//') out = full;
  else out = full.replace(/\/+$/, '');
  return opts.lowercase ? out.toLowerCase() : out;
}

function normPosixPath(s: string): string {
  const keepDouble = s.startsWith('//') && !s.startsWith('///');
  const collapsed = s.replace(/\/{2,}/g, '/');
  const full = keepDouble ? `/${collapsed}` : collapsed;
  if (full === '//') return '//';
  return full.replace(/\/+$/, '') || '/';
}

/** 仅认「盘符 + `/`」（`D:/...`）或 MSYS 盘符（`/d`、`/d/...`）；拒绝裸 `D:` 与盘符相对 `D:foo`。 */
function toMsysDrivePath(s: string): string | undefined {
  const m = /^(?:([A-Za-z]):\/(.*)|\/([A-Za-z])(?:\/(.*))?)$/.exec(s);
  return m ? `${(m[1] ?? m[3]!).toLowerCase()}:/${m[2] ?? m[4] ?? ''}`.toLowerCase() : undefined;
}

/**
 * 参数化路径等价比较核心（`label` 与 `strict` 共用私有归一化辅助）。
 * - `label`：剥外引号与外空白，兼容历史 `winish` 大小写与 `//srv/share` ≡ `\\srv\share`；
 * - `strict`：cwd 必须为绝对路径且不静默 trim；引号内 candidate 不 trim；
 *   POSIX cwd 严格区分大小写、不做反斜杠归一与 MSYS 盘符别名。
 */
function samePathCore(candidate: string, cwd: string, mode: ShellPathMode, quoted = false): boolean {
  if (mode === 'strict') {
    const c = quoted ? candidate : candidate.trim();
    const w = cwd;
    if (!c || !w || !isStrictAbsoluteCwd(w)) return false;
    if (isWindowsPathStrict(w)) {
      const x = normWindowsPath(c, { trimOuter: false, stripQuotes: false, lowercase: true, preserveDriveRoot: true });
      const y = normWindowsPath(w, { trimOuter: false, stripQuotes: false, lowercase: true, preserveDriveRoot: true });
      if (x === y) return true;
      const dx = toMsysDrivePath(x);
      const dy = toMsysDrivePath(y);
      return dx !== undefined && dx === dy;
    }
    return normPosixPath(c) === normPosixPath(w);
  }
  const rawC = candidate.trim().replace(/^["']|["']$/g, '').trim();
  const rawW = cwd.trim().replace(/^["']|["']$/g, '').trim();
  if (!rawC || !rawW) return false;
  const x = normWindowsPath(candidate, { trimOuter: true, stripQuotes: true, lowercase: false, preserveDriveRoot: true });
  const y = normWindowsPath(cwd, { trimOuter: true, stripQuotes: true, lowercase: false, preserveDriveRoot: true });
  if (x === y) return true;
  if (/^[A-Za-z]:/.test(x) || /^[A-Za-z]:/.test(y)) {
    const dx = toMsysDrivePath(x);
    const dy = toMsysDrivePath(y);
    if (dx !== undefined && dx === dy) return true;
  }
  const winish = /[\\:]/.test(candidate) || /[\\:]/.test(cwd);
  return winish && x.toLowerCase() === y.toLowerCase();
}

/** 严格匹配未包装命令开头的 `cd <target>` + 分隔符（`;` / `&&` / 换行）+ 后续命令体。 */
const EXACT_LEADING_CD_RE =
  /^[ \t]*cd[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|\r\n<>()'"`$]+))[ \t]*(?:;(?![;&])|&&(?![&|])|\r?\n)[ \t\r\n]*([\s\S]+)$/;

/**
 * 严格剥离命令原文开头的冗余 `cd <cwd>` 前缀（供命令卡展开区 `Command` 与严格标题口径复用）。
 *
 * 与 `shellCommandTitle`（默认 `label`）的关键区别：
 *  - **不剥** `$ ` 提示符标记、**不剥** `pwsh -Command` / `bash -c` 等解释器包装、
 *    **不放行**残缺单边引号；
 *  - 引号必须成对；cwd 必须绝对且不静默 trim；引号内目标不 trim；
 *  - 双引号含 `$`/反引号、Windows 双引号末尾奇数反斜杠、POSIX 双引号含 `\` 时保守不剥；
 *  - **所有模式**下未加引号目标含 `\` 一律保守不剥（MSYS Bash 会吞掉反斜杠，且 `\` + 换行/分隔符属续行/转义）；
 *  - 仅在目标路径与 `cwd` 通过 `samePathCore(..., 'strict', quoted)` 严格等价且剥后非空时才剥（最多 3 段）；
 *  - 调用方必须保留原文用于切换「查看原文」与剪贴板复制。
 */
export function stripExactLeadingCd(
  command: string,
  cwd?: string,
): { command: string; stripped: boolean } {
  if (!command || !cwd || !isStrictAbsoluteCwd(cwd)) return { command, stripped: false };
  const win = isWindowsPathStrict(cwd);
  let out = command;
  let stripped = false;
  for (let i = 0; i < 3; i++) {
    const m = EXACT_LEADING_CD_RE.exec(out);
    if (!m) break;
    const dq = m[1];
    const sq = m[2];
    const uq = m[3];
    const rest = m[4]!;
    if (!rest.trim()) break;
    if (
      dq !== undefined &&
      (dq.includes('$') || dq.includes('`') || (!win && dq.includes('\\')) || (win && hasOddTrailingBackslashes(dq)))
    ) {
      break;
    }
    if (uq !== undefined && uq.includes('\\')) break;
    const target = dq ?? sq ?? uq!;
    const quoted = dq !== undefined || sq !== undefined;
    if (!samePathCore(target, cwd, 'strict', quoted)) break;
    out = rest;
    stripped = true;
  }
  return stripped ? { command: out, stripped: true } : { command, stripped: false };
}

/** 剥掉开头的 `cd <会话cwd>;` / `cd <会话cwd> &&` / 换行（引擎包装，最多连剥三段；
 *  路径不等于 cwd 时原样返回 —— 那是模型自己的换目录，属于命令语义）。 */
function stripLeadingCd(body: string, cwd?: string): string {
  if (!cwd) return body;
  let out = body.trim();
  for (let i = 0; i < 3; i++) {
    // 允许开头残留一个引号（畸形引号的命令：整条命令的引号不成对、unquote 拒绝了，
    // 此时 `"cd …` 仍应能剥 —— 实测 omp 有这种引擎自身引号就残缺的样本）。
    const m = /^["']?cd[ \t]+("[^"]+"|'[^']+'|[^;&|\r\n]+?)[ \t]*(?:;(?![;&])|&&(?![&|])|\r?\n)\s*([\s\S]+)$/.exec(out);
    if (!m) break;
    const rawTarget = m[1]!;
    if (rawTarget.startsWith('"') && rawTarget.endsWith('"')) {
      if (hasOddTrailingBackslashes(rawTarget.slice(1, -1))) break;
    } else if (!rawTarget.startsWith("'") && hasOddTrailingBackslashes(rawTarget)) {
      break;
    }
    if (!samePathCore(rawTarget, cwd, 'label')) break;
    out = m[2]!.trim();
  }
  return out || body;
}

/** 剥壳取脚本体：首 token 是 shell 解释器 + 命令旗标时返回脚本体（引号已剥一层），
 *  否则返回 undefined（未包装）。**整条命令**参与匹配 —— 多行脚本的闭合引号在后面
 *  的行上，先切行会留下半个引号。 */
function unwrapShell(raw: string): string | undefined {
  const head = /^("[^"]*"|'[^']*'|\S+)\s+([\s\S]+)$/.exec(raw);
  const flag = head && isShellToken(head[1]!) ? SHELL_FLAG_RE.exec(head[2]!) : null;
  return flag ? unquoteScript(flag[1]!.trim()) : undefined;
}

/**
 * 命令 → 卡面标签（**单行**语义）。包装形态返回脚本体首行；未包装命令原样返回
 * （只剥可能的 cd 前缀，不做首行截断）。
 */
export function shellCommandLabel(
  command: string,
  opts: { cwd?: string; pathMode?: ShellPathMode } = {},
): string {
  const raw = stripPromptMark(command.trim());
  if (!raw) return raw;
  const body = unwrapShell(raw);
  const strip = (s: string): string =>
    opts.pathMode === 'strict' ? stripExactLeadingCd(s, opts.cwd).command : stripLeadingCd(s, opts.cwd);
  if (body === undefined) return strip(raw) || raw;
  const stripped = strip(body);
  // 非空输入恒产出非空标签（剥壳/剥 cd 后为空时回退：先脚本体、再原串）——调用点无需
  // 各自加空标题兜底；`shellCommand.test.ts` 的不变量用例锁住这条。
  return stripped.split(/\r?\n/, 1)[0]?.trim() || body || raw;
}

/**
 * 命令 → 主时间线卡标题。与 label 同一条剥壳流程，但**不切首行**：多行脚本剥掉包装
 * 后保留全部行 —— 标题是这条命令唯一的持久化展示位（展开区只有输出），切掉后续行
 * 等于丢内容；而渲染层按单行截断（CSS truncate），保留多行既能让首行可见、又不丢
 * 后文（搜索/导出仍可命中）。
 * 未包装命令原样返回（不剥壳、不切行），只做可能的 cd 前缀剥离。
 */
export function shellCommandTitle(
  command: string,
  opts: { cwd?: string; pathMode?: ShellPathMode } = {},
): string {
  const raw = stripPromptMark(command.trim());
  if (!raw) return raw;
  const body = unwrapShell(raw);
  const target = body ?? raw;
  const stripped = opts.pathMode === 'strict' ? stripExactLeadingCd(target, opts.cwd).command : stripLeadingCd(target, opts.cwd);
  return stripped || body || raw; // 同 label：非空输入恒非空
}

/**
 * 工具结果正文 → 剥掉开头那段**命令回显**（命令卡展开区「命令 → 命令 → 输出」
 * 三段连排的修正，omp ACP 实测）。
 *
 * 成因在引擎侧：命令类工具的 `content` 数组先塞一段回显
 * （`acp-event-mapper.ts` 的 `buildToolStartContent` → `` `$ ${command}` ``），再把真实
 * 结果拼在后面；而 `mergeToolUpdateContent` 的去重是**全等**比较（`hasEquivalentTextContent`）
 * —— `$ cmd` 与结果带着的 `cmd` 既不相等也不互为前缀，于是两段都进数组。适配器把各段
 * 文本按 `\n` 拼成 `text` 后，展开区里命令行就出现两次：卡面 title 之外，`COMMAND` 段已
 * 给出原文，输出区头部这一份纯属重复（实测本机 store 全量回放：14612 行命中且逐字节无损、
 * 0 残留空正文、0 非幂等；全部集中在本条通道 —— claude / codex / kimi / dsh / opencode
 * 零命中，同批 codex `aggregatedOutput` 实测不带回显头）。
 *
 * **只剥头部一次，且必须与 command 逐字节相等（后随一个换行）** —— 不做任何启发式：
 * 真实输出的首行恰好等于整条命令是可能的（`opencode debug` 这类 CLI 会把自己的命令行
 * 打进输出，实测 2 例），那类情况按「多留一份」方向容错（宁可留也不误删）；`text` 整段
 * 就是这一份回显（无输出）时同样原样保留 —— 无从判断真结果，不做推断。
 */
export function stripEchoedCommand(text: string, command: string | undefined): string {
  if (!text || !command) return text;
  if (!text.startsWith(command)) return text;
  const rest = text.slice(command.length);
  if (rest.startsWith('\r\n')) return rest.slice(2);
  if (rest.startsWith('\n')) return rest.slice(1);
  return text; // 无换行边界 = 不是独立的回显块（含 text === command），保留
}
