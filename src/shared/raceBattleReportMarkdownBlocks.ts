import {
  ASCII_PUNCT_RE,
  RAW_HTML_SPECIAL_RE,
  RAW_HTML_TAG_RE,
  findPendingRefLabelClose,
  findRefDefColonEnd,
  hasPotentialNonCol0FenceMarker,
  hasUnclosedOpenBracket,
  isAtxHeadingStart,
  isBlankHorizWsLine,
  isClosingFenceText,
  isHorizWsOrBom,
  isSetextUnderline,
  isStrictSpaceLine,
  isThematicBreak,
  matchOpeningFenceText,
  neutralizeLinkTargets,
  neutralizeMultilineDangerousLinks,
  startsWithAnyFenceMarker,
  stepCol0Fence,
  stripContainerPrefix,
  stripLeadingBoms,
  stripTrailingWsOnEmptyListMarker,
  stripTrailingWsOnFenceLine,
  expandLeadingContainerTabs,
  type Col0FenceState,
} from './raceBattleReportMarkdownScanners';

function escapeRawHtmlSegment(plain: string): string {
  return neutralizeLinkTargets(
    plain
      .replace(RAW_HTML_SPECIAL_RE, '&lt;$1')
      .replace(RAW_HTML_TAG_RE, '&lt;$1'),
  );
}

/** 单行字段专用：不做围栏开启状态机判定（避免孤立 ```` ``` ```` 前缀关掉整行转义）。 */
export function escapeUnsafeHtmlTagsInline(text: string): string {
  return escapeRawHtmlSegment(text);
}

interface InlineLinkState {
  linkOpen: boolean;
  inAngle: boolean;
  parenDepth: number;
  titleQuote: '"' | "'" | null;
  bracketDepth: number;
  openTilde1: boolean;
  openTilde2: boolean;
}

function createInlineLinkState(): InlineLinkState {
  return {
    linkOpen: false,
    inAngle: false,
    parenDepth: 0,
    titleQuote: null,
    bracketDepth: 0,
    openTilde1: false,
    openTilde2: false,
  };
}

function resetInlineLinkState(state: InlineLinkState): void {
  state.linkOpen = false;
  state.inAngle = false;
  state.parenDepth = 0;
  state.titleQuote = null;
  state.bracketDepth = 0;
  state.openTilde1 = false;
  state.openTilde2 = false;
}

/** 跟踪 CommonMark §6.3/§6.5 链接与引用标签开闭态及 marked GFM 删除线 `~`/`~~`（跨非空行，空行或围栏复位），严格 O(N)。 */
function advanceInlineLinkState(
  state: InlineLinkState,
  text: string,
  nextCharAfter = '',
  prevCharBefore = '',
): void {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1]!)) {
      i += 1;
      continue;
    }
    if (ch === '~') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '~') runEnd += 1;
      const runLen = runEnd - i;
      const before = i > 0 ? text[i - 1]! : prevCharBefore;
      const after = runEnd < text.length ? text[runEnd]! : nextCharAfter;
      const canClose = before !== '' && !/[\s~]/.test(before);
      const canOpen = after !== '' && !/\s/.test(after);
      if (runLen === 1) {
        if (state.openTilde1) {
          if (canClose) state.openTilde1 = false;
        } else if (canOpen) {
          state.openTilde1 = true;
        }
      } else if (runLen === 2) {
        if (state.openTilde2) {
          if (canClose) state.openTilde2 = false;
        } else if (canOpen) {
          state.openTilde2 = true;
        }
      }
      i = runEnd - 1;
      continue;
    }
    if (state.linkOpen) {
      if (state.titleQuote) {
        if (ch === state.titleQuote) state.titleQuote = null;
        continue;
      }
      if (state.inAngle) {
        if (ch === '>') state.inAngle = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        state.titleQuote = ch;
      } else if (ch === '<') {
        state.inAngle = true;
      } else if (ch === '(') {
        state.parenDepth += 1;
      } else if (ch === ')') {
        state.parenDepth -= 1;
        if (state.parenDepth <= 0) {
          state.linkOpen = false;
          state.parenDepth = 0;
        }
      }
    } else if (ch === '[') {
      state.bracketDepth += 1;
    } else if (ch === ']') {
      if (state.bracketDepth > 0) state.bracketDepth -= 1;
      if (text[i + 1] === '(') {
        state.linkOpen = true;
        state.inAngle = false;
        state.parenDepth = 1;
        state.titleQuote = null;
        i += 1;
      }
    }
  }
}

/** 判定紧接反引号之前是否存在未闭合的 CommonMark §6.6 尖括号自动链接（含非字母开头的邮件地址）或 GFM 裸 URL 自动链接（允许含 `>`）。 */
function hasOpenAutolinkOrUrlBefore(plain: string): boolean {
  let tokStart = plain.length;
  while (tokStart > 0) {
    if (isHorizWsOrBom(plain.charCodeAt(tokStart - 1))) break;
    tokStart -= 1;
  }
  const token = plain.slice(tokStart);
  if (!token) return false;
  if (token.includes('<')) return true;
  return /(?:(?:https?|ftp):\/\/|www\.)/i.test(token);
}

function countBlockquoteDepth(line: string, prefixLen: number): number {
  let depth = 0;
  for (let i = 0; i < prefixLen; i += 1) {
    if (line[i] === '>') depth += 1;
  }
  return depth;
}

/** 严格 O(N) 按 GFM `splitCells` 语义计数表格单元格（跳过可选首尾单 `|`，按反斜杠奇偶性识别未转义 `|`）。 */
function countTableCells(stripped: string): number {
  let start = 0;
  let end = stripped.length;
  while (start < end && isHorizWsOrBom(stripped.charCodeAt(start))) start += 1;
  while (end > start && isHorizWsOrBom(stripped.charCodeAt(end - 1))) end -= 1;
  if (start >= end) return 0;
  if (stripped[start] === '|') start += 1;
  if (end > start && stripped[end - 1] === '|') {
    let bs = 0;
    for (let k = end - 2; k >= start && stripped[k] === '\\'; k -= 1) bs += 1;
    if (bs % 2 === 0) end -= 1;
  }
  let cells = 1;
  let bs = 0;
  for (let i = start; i < end; i += 1) {
    const ch = stripped[i]!;
    if (ch === '\\') {
      bs += 1;
    } else if (ch === '|') {
      if (bs % 2 === 0) cells += 1;
      bs = 0;
    } else {
      bs = 0;
    }
  }
  return cells;
}

/** 严格 O(N) 判定 GFM 表格分隔行并返回列数（无效返回 `0`；须含 `|`，每格仅允许可选首尾 `:` 与至少一个 `-`）。 */
function getTableDelimiterColumnCount(stripped: string): number {
  let start = 0;
  let end = stripped.length;
  while (start < end && isHorizWsOrBom(stripped.charCodeAt(start))) start += 1;
  while (end > start && isHorizWsOrBom(stripped.charCodeAt(end - 1))) end -= 1;
  const pipeIdx = stripped.indexOf('|', start);
  if (start >= end || pipeIdx < 0 || pipeIdx >= end) return 0;
  if (stripped[start] === '|') start += 1;
  if (end > start && stripped[end - 1] === '|') end -= 1;
  if (start >= end) return 0;
  let cells = 0;
  let cellStart = start;
  for (let i = start; i <= end; i += 1) {
    if (i < end && stripped[i] !== '|') continue;
    let a = cellStart;
    let b = i;
    while (a < b && isHorizWsOrBom(stripped.charCodeAt(a))) a += 1;
    while (b > a && isHorizWsOrBom(stripped.charCodeAt(b - 1))) b -= 1;
    if (a < b && stripped[a] === ':') a += 1;
    if (b > a && stripped[b - 1] === ':') b -= 1;
    if (a >= b) return 0;
    for (let k = a; k < b; k += 1) {
      if (stripped[k] !== '-') return 0;
    }
    cells += 1;
    cellStart = i + 1;
  }
  return cells;
}

/** 按 GFM `splitCells` 反斜杠奇偶性切分未转义 `|`，偶数下标为单元格文本、奇数下标为 `|` 分隔符。 */
function splitTableRowPreservePipes(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let backslashes = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '|') {
      if (backslashes % 2 === 0) {
        parts.push(line.slice(start, i));
        parts.push('|');
        start = i + 1;
      }
      backslashes = 0;
    } else {
      backslashes = 0;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

/** 判断 `line[0..end)` 是否以未被转义的 `~` 结尾（匹配 marked@16.4.2 GFM `inline.text` 吞噬 `~+\`` 行为）。 */
function endsWithUnescapedTilde(line: string, end: number): boolean {
  if (end <= 0 || line[end - 1] !== '~') return false;
  let tildeStart = end - 1;
  while (tildeStart > 0 && line[tildeStart - 1] === '~') tildeStart -= 1;
  let backslashes = 0;
  for (let k = tildeStart - 1; k >= 0 && line[k] === '\\'; k -= 1) backslashes += 1;
  // 偶数反斜杠时全部 `~` 均未转义；奇数反斜杠仅转义首个 `~`，≥2 个 `~` 时仍有未转义 `~` 紧贴反引号
  return backslashes % 2 === 0 || end - tildeStart >= 2;
}

/** 严格 O(N) 检测片段内是否存在奇数个同长度未转义反引号串（单调置位，避免跨块/跨表误抵消）。 */
function hasUnmatchedBacktick(text: string): boolean {
  if (!text.includes('`')) return false;
  const oddLens = new Set<number>();
  for (let p = 0; p < text.length; ) {
    if (text[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < text.length && text[end] === '`') end += 1;
    let backslashes = 0;
    for (let k = p - 1; k >= 0 && text[k] === '\\'; k -= 1) backslashes += 1;
    if (backslashes % 2 === 1) {
      // CommonMark §2.4/§6.1：单个反斜杠仅转义紧邻的 1 个反引号，剩余 `k - 1` 个仍可开启代码跨度
      p += 1;
      continue;
    }
    const len = end - p;
    if (oddLens.has(len)) oddLens.delete(len);
    else oddLens.add(len);
    p = end;
  }
  return oddLens.size > 0;
}

/** 优先级感知的严格 O(N) 转义器：仅在前方无未闭合链接/引用标签/标题/自动链接/GFM 裸 URL/删除线/紧邻 `~+`/段内未闭合反引号时保留行内代码字面量。 */
function escapeLineRespectingLinkPrecedence(
  line: string,
  state: InlineLinkState,
  lineIdx: number,
  lastTildeLine: number,
  forceEscape = false,
): { text: string; openedBacktick: boolean } {
  if (forceEscape) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: true };
  }
  const hasTildeLaterLine = lineIdx < lastTildeLine;
  const lastTildeInLine = line.includes('~') ? line.lastIndexOf('~') : -1;
  if (
    state.linkOpen ||
    state.bracketDepth > 0 ||
    ((state.openTilde1 || state.openTilde2) && (hasTildeLaterLine || lastTildeInLine >= 0))
  ) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: line.includes('`') };
  }
  if (!line.includes('`')) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: false };
  }
  const runsByLen = new Map<number, number[]>();
  const cursorsByLen = new Map<number, number>();
  for (let p = 0; p < line.length; ) {
    if (line[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < line.length && line[end] === '`') end += 1;
    const len = end - p;
    const list = runsByLen.get(len);
    if (list) list.push(p);
    else runsByLen.set(len, [p]);
    p = end;
  }

  let out = '';
  let plainStart = 0;
  let openedBacktick = false;
  for (let p = 0; p < line.length; ) {
    if (line[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < line.length && line[end] === '`') end += 1;
    const len = end - p;
    let backslashes = 0;
    for (let k = p - 1; k >= 0 && line[k] === '\\'; k -= 1) backslashes += 1;
    if (backslashes % 2 === 1) {
      // CommonMark §2.4/§6.1：单个反斜杠仅转义紧邻的 1 个反引号，剩余 `k - 1` 个仍可开启代码跨度（修复 R29 P0-1）
      p += 1;
      continue;
    }
    const list = runsByLen.get(len);
    if (!list) {
      p = end;
      continue;
    }
    let cursor = cursorsByLen.get(len) ?? 0;
    while (cursor < list.length && list[cursor]! < end) cursor += 1;
    cursorsByLen.set(len, cursor);
    if (cursor < list.length) {
      const plain = line.slice(plainStart, p);
      advanceInlineLinkState(state, plain, line[p], plainStart > 0 ? line[plainStart - 1]! : '');
      const preemptedByDel =
        (state.openTilde1 || state.openTilde2) && (hasTildeLaterLine || lastTildeInLine >= p);
      if (
        state.linkOpen ||
        state.bracketDepth > 0 ||
        preemptedByDel ||
        endsWithUnescapedTilde(line, p) ||
        hasOpenAutolinkOrUrlBefore(plain)
      ) {
        // CommonMark §6.3/§6.5/§6.6 与 GFM URL/del/inline.text(~+`) 优先于反引号代码跨度：整段退回安全转义并单调置位
        const rest = line.slice(p);
        advanceInlineLinkState(state, rest, '', p > 0 ? line[p - 1]! : '');
        out += escapeRawHtmlSegment(plain + rest);
        return { text: out, openedBacktick: true };
      }
      const closeStart = list[cursor]!;
      if (hasUnmatchedBacktick(plain)) openedBacktick = true;
      out += escapeRawHtmlSegment(plain);
      out += line.slice(p, closeStart + len);
      p = closeStart + len;
      plainStart = p;
    } else {
      p = end;
    }
  }
  const tail = line.slice(plainStart);
  if (hasUnmatchedBacktick(tail)) openedBacktick = true;
  advanceInlineLinkState(state, tail, '', plainStart > 0 ? line[plainStart - 1]! : '');
  out += escapeRawHtmlSegment(tail);
  return { text: out, openedBacktick };
}

/** 多行块专用：仅在非纯净列 0 围栏外预归一容器制表符/空列表尾空白/闭合围栏尾 `\t` 与悬空 `[label]:`+围栏；遇非列 0 围栏或悬空引用定义即永久 fail-closed。 */
export function escapeUnsafeHtmlTagsBlock(markdown: string): string {
  const lines = stripLeadingBoms(markdown).replace(/\r\n|\r/g, '\n').split('\n');

  // 预计算每个 `[label]:` 悬空行后首个非空白行是否为围栏标记，若是则转义冒号 `:` -> `\:` 使四解析器一致
  const nextNonBlankIsFence = (fromIdx: number): boolean => {
    for (let k = fromIdx; k < lines.length; k += 1) {
      const st = lines[k]!.slice(stripContainerPrefix(lines[k]!, true));
      if (isBlankHorizWsLine(st)) continue;
      return startsWithAnyFenceMarker(lines[k]!);
    }
    return false;
  };
  let refDefPoisonLine = Number.POSITIVE_INFINITY;
  {
    const normCol0: { fence: Col0FenceState | null } = { fence: null };
    let normPoisoned = false;
    let normPendingRef = false;
    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i]!;
      // 纯净列 0 围栏正文内保持字节级原样，不改动 diff/code 中的 tab 与尾空格（修复 P2-1）
      if (!normPoisoned && normCol0.fence !== null) {
        const stp = stepCol0Fence(normCol0, line);
        if (stp.kind === 'close') {
          lines[i] = stp.normalizedLine;
        }
        continue;
      }
      line = stripTrailingWsOnFenceLine(
        stripTrailingWsOnEmptyListMarker(expandLeadingContainerTabs(line)),
      );
      lines[i] = line;
      if (!normPoisoned) {
        if (hasPotentialNonCol0FenceMarker(line)) {
          normPoisoned = true;
        } else {
          const stp = stepCol0Fence(normCol0, line);
          if (stp.kind === 'open') {
            normPendingRef = false;
            continue;
          }
          if (stp.kind === 'inside' || stp.kind === 'close') continue;
        }
      }
      const start = stripContainerPrefix(line, true);
      const stripped = line.slice(start);
      if (normPendingRef && !isBlankHorizWsLine(stripped)) {
        const closeEnd = findPendingRefLabelClose(stripped);
        if (closeEnd >= 0) {
          if (isBlankHorizWsLine(stripped.slice(closeEnd)) && nextNonBlankIsFence(i + 1)) {
            const colonPos = start + closeEnd - 1;
            lines[i] = `${line.slice(0, colonPos)}\\${line.slice(colonPos)}`;
            normPoisoned = true;
            if (i < refDefPoisonLine) refDefPoisonLine = i;
          }
          normPendingRef = false;
        } else if (closeEnd === -1) {
          normPendingRef = false;
        } else if (closeEnd === -2) {
          normPendingRef = hasUnclosedOpenBracket(stripped);
        }
      }
      if (!normPendingRef && stripped[0] === '[') {
        const colonEnd = findRefDefColonEnd(stripped, 0);
        if (colonEnd >= 0 && isBlankHorizWsLine(stripped.slice(colonEnd)) && nextNonBlankIsFence(i + 1)) {
          const colonPos = start + colonEnd - 1;
          lines[i] = `${line.slice(0, colonPos)}\\${line.slice(colonPos)}`;
          normPoisoned = true;
          if (i < refDefPoisonLine) refDefPoisonLine = i;
          continue;
        }
      }
      if (!normPendingRef && hasUnclosedOpenBracket(stripped)) {
        normPendingRef = true;
      }
    }
  }

  // 预计算每段（严格空格空行分隔，防 `\t`/`\ufeff`/`\u00a0` 误复位）内最后一个含 `~` 的行号，严格 O(N)
  const lastTildeLineByIdx = new Int32Array(lines.length).fill(-1);
  let lastTilde = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isStrictSpaceLine(lines[i]!)) {
      lastTilde = -1;
      continue;
    }
    if (lines[i]!.includes('~')) lastTilde = i;
    lastTildeLineByIdx[i] = lastTilde;
  }

  const col0State: { fence: Col0FenceState | null } = { fence: null };
  let fenceSkipPoisoned = false;
  let inTable = false;
  let tableBqDepth = 0;
  const linkState = createInlineLinkState();
  // 单调布尔保护：段落内一旦出现未闭合反引号或被抢占的含反引号行，直至严格空格空行或无歧义列 0 围栏前绝不误抵消
  let paragraphBacktickOpen = false;
  const out = lines.map((line, idx) => {
    if (idx >= refDefPoisonLine) fenceSkipPoisoned = true;
    if (!fenceSkipPoisoned) {
      if (col0State.fence === null && hasPotentialNonCol0FenceMarker(line)) {
        fenceSkipPoisoned = true;
      } else {
        const step = stepCol0Fence(col0State, line);
        if (step.kind === 'open') {
          inTable = false;
          resetInlineLinkState(linkState);
          paragraphBacktickOpen = false;
          return step.normalizedLine;
        }
        if (step.kind === 'inside' || step.kind === 'close') {
          return step.normalizedLine;
        }
      }
    }
    if (isStrictSpaceLine(line)) {
      inTable = false;
      resetInlineLinkState(linkState);
      paragraphBacktickOpen = false;
      return line;
    }
    const prefixLen = stripContainerPrefix(line, true);
    const stripped = line.slice(prefixLen);
    const bqDepth = countBlockquoteDepth(line, prefixLen);
    let isTableRow = false;
    if (inTable) {
      if (bqDepth === tableBqDepth && stripped.includes('|')) {
        isTableRow = true;
      } else {
        inTable = false;
      }
    }
    if (!isTableRow && idx + 1 < lines.length && stripped.includes('|')) {
      const nextLine = lines[idx + 1]!;
      const nextPrefixLen = stripContainerPrefix(nextLine, true);
      const nextBqDepth = countBlockquoteDepth(nextLine, nextPrefixLen);
      if (nextBqDepth === bqDepth) {
        const delimCols = getTableDelimiterColumnCount(nextLine.slice(nextPrefixLen));
        if (delimCols > 0 && delimCols === countTableCells(stripped)) {
          inTable = true;
          tableBqDepth = bqDepth;
          isTableRow = true;
        }
      }
    }
    if (isTableRow) {
      resetInlineLinkState(linkState);
      let forceCellEscape = paragraphBacktickOpen;
      const escapedRow = splitTableRowPreservePipes(line)
        .map((part, partIdx) => {
          if (partIdx % 2 === 1) return part;
          const res = escapeLineRespectingLinkPrecedence(
            part,
            createInlineLinkState(),
            0,
            -1,
            forceCellEscape,
          );
          if (res.openedBacktick) {
            forceCellEscape = true;
            paragraphBacktickOpen = true;
          }
          return res.text;
        })
        .join('');
      return escapedRow;
    }
    const res = escapeLineRespectingLinkPrecedence(
      line,
      linkState,
      idx,
      lastTildeLineByIdx[idx]!,
      paragraphBacktickOpen,
    );
    if (res.openedBacktick) paragraphBacktickOpen = true;
    return res.text;
  });
  return neutralizeMultilineDangerousLinks(out.join('\n'));
}

interface ContainerFrame {
  kind: 'bq' | 'list';
  minCol: number;
  hasContent: boolean;
}

interface NestedFenceState {
  char: '`' | '~';
  len: number;
  frames: ContainerFrame[];
  closePrefix: string;
}

interface NestedFenceTracker {
  fence: NestedFenceState | null;
  activeFrames: ContainerFrame[];
  inParagraph: boolean;
}

function buildFramesClosePrefix(frames: ContainerFrame[]): string {
  let out = '';
  for (const f of frames) {
    out += f.kind === 'bq' ? '> ' : ' '.repeat(f.minCol);
  }
  return out;
}

/** 按 CommonMark §2.2/§5.1/§5.2（含 `>` 后 `\t` 仅消耗 1 虚拟空格）逐层匹配既有容器栈，仅供 `closeUnclosedFence` 使用。 */
function stepNestedFenceTracker(tracker: NestedFenceTracker, line: string): string | null {
  const consumeWs = (
    pIn: number,
    colIn: number,
    virtIn: number,
  ): { p: number; col: number; relCol: number } => {
    let p = pIn;
    let col = colIn;
    let relCol = virtIn;
    while (p < line.length) {
      const ch = line[p]!;
      if (ch === ' ') {
        p += 1;
        col += 1;
        relCol += 1;
      } else if (ch === '\t') {
        const adv = 4 - (col % 4);
        p += 1;
        col += adv;
        relCol += adv;
      } else {
        break;
      }
    }
    return { p, col, relCol };
  };

  if (tracker.fence) {
    const f = tracker.fence;
    let p = 0;
    let col = 0;
    let virt = 0;
    let matched = true;
    for (let i = 0; i < f.frames.length; i += 1) {
      const frame = f.frames[i]!;
      const ws = consumeWs(p, col, virt);
      p = ws.p;
      col = ws.col;
      virt = 0;
      if (p >= line.length) {
        // 若后续仍有未匹配的引用层 `>`，则空白行已退出该引用块并隐式闭合围栏
        for (let j = i; j < f.frames.length; j += 1) {
          if (f.frames[j]!.kind === 'bq') {
            matched = false;
            break;
          }
        }
        if (matched) return null;
        break;
      }
      if (frame.kind === 'list') {
        if (ws.relCol < frame.minCol) {
          matched = false;
          break;
        }
        virt = ws.relCol - frame.minCol;
      } else {
        if (ws.relCol > 3 || line[p] !== '>') {
          matched = false;
          break;
        }
        p += 1;
        col += 1;
        if (p < line.length && line[p] === ' ') {
          p += 1;
          col += 1;
        } else if (p < line.length && line[p] === '\t') {
          virt = 4 - (col % 4) - 1;
          p += 1;
          col += 1;
        }
      }
    }
    if (matched) {
      const ws = consumeWs(p, col, virt);
      if (ws.p >= line.length) return null;
      if (ws.relCol <= 3 && isClosingFenceText(line, ws.p, f.char, f.len, false, true)) {
        let end = ws.p;
        while (end < line.length && line[end] === f.char) end += 1;
        tracker.fence = null;
        tracker.inParagraph = false;
        return end < line.length ? line.slice(0, end) : null;
      }
      return null;
    }
    tracker.fence = null;
    tracker.inParagraph = false;
  }

  // 辅助：判断给定位置是否开启块级中断结构（用于区分懒惰段落续行与真实退容器）
  const isBlockInterruptAt = (pos: number): boolean => {
    if (pos >= line.length) return true;
    const c = line[pos]!;
    if (c === '>' || isThematicBreak(line, pos) || isAtxHeadingStart(line, pos) || matchOpeningFenceText(line, pos)) {
      return true;
    }
    if ((c === '-' || c === '*' || c === '+') && (pos + 1 >= line.length || line[pos + 1] === ' ' || line[pos + 1] === '\t')) {
      return true;
    }
    if (c >= '0' && c <= '9') {
      let ne = pos;
      while (ne < line.length && ne - pos < 9 && line[ne]! >= '0' && line[ne]! <= '9') ne += 1;
      if (ne > pos && (line[ne] === '.' || line[ne] === ')') && (ne + 1 >= line.length || line[ne + 1] === ' ' || line[ne + 1] === '\t')) {
        return true;
      }
    }
    return false;
  };

  // 空行（含无活跃容器时）立即终止段落态，并弹空尚未接收正文的列表栈（修复 R25 P1-1）
  if (isStrictSpaceLine(line)) {
    while (tracker.activeFrames.length > 0) {
      const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
      if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
      else break;
    }
    tracker.inParagraph = false;
    return null;
  }

  // 先匹配既有活跃容器栈前缀，再允许在其内开启新容器或新围栏
  let p = 0;
  let col = 0;
  let virt = 0;
  let matchedCount = 0;
  for (let i = 0; i < tracker.activeFrames.length; i += 1) {
    const frame = tracker.activeFrames[i]!;
    const ws = consumeWs(p, col, virt);
    if (ws.p >= line.length) {
      // CommonMark §5.2：空行立即终止尚未接收正文的空列表项
      while (tracker.activeFrames.length > 0) {
        const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
        if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
        else break;
      }
      tracker.inParagraph = false;
      return null;
    }
    if (frame.kind === 'list') {
      if (ws.relCol < frame.minCol) {
        if (tracker.inParagraph && !isBlockInterruptAt(ws.p)) {
          // 懒惰段落续行：保留活跃列表栈，避免后续缩进围栏被误判为顶层围栏
          return null;
        }
        break;
      }
      frame.hasContent = true;
      p = ws.p;
      col = ws.col;
      virt = ws.relCol - frame.minCol;
      matchedCount += 1;
    } else {
      if (ws.relCol > 3 || line[ws.p] !== '>') {
        if (tracker.inParagraph && !isBlockInterruptAt(ws.p)) {
          return null;
        }
        break;
      }
      p = ws.p + 1;
      col = ws.col + 1;
      virt = 0;
      if (p < line.length && line[p] === ' ') {
        p += 1;
        col += 1;
      } else if (p < line.length && line[p] === '\t') {
        virt = 4 - (col % 4) - 1;
        p += 1;
        col += 1;
      }
      matchedCount += 1;
    }
  }
  // 退出既有容器（如列表切列表 `1. a` -> `2. b` / `- a` -> `+`）时须同步复位段落态（修复 R25 P1-2）
  if (matchedCount < tracker.activeFrames.length) {
    tracker.inParagraph = false;
  }
  tracker.activeFrames.length = matchedCount;

  while (p < line.length) {
    const ws = consumeWs(p, col, virt);
    p = ws.p;
    col = ws.col;
    virt = 0;
    if (p >= line.length) {
      while (tracker.activeFrames.length > 0) {
        const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
        if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
        else break;
      }
      tracker.inParagraph = false;
      return null;
    }
    if (ws.relCol > 3) {
      // CommonMark §4.4：缩进代码块不可中断段落，段落内 ≥4 空格缩进仍属段落续行（保留 `inParagraph`）
      return null;
    }
    // CommonMark §4.1：主题分隔线优先于列表标记
    if (isThematicBreak(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    // CommonMark §4.3：Setext 标题下划线终止段落（防 `1. x\n   --\ny\n    ```js` 误把 `y` 当作懒惰续行）
    if (tracker.inParagraph && isSetextUnderline(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    if (isAtxHeadingStart(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    const ch = line[p]!;
    if (ch === '>') {
      tracker.activeFrames.push({ kind: 'bq', minCol: 0, hasContent: true });
      tracker.inParagraph = false;
      p += 1;
      col += 1;
      if (p < line.length && line[p] === ' ') {
        p += 1;
        col += 1;
      } else if (p < line.length && line[p] === '\t') {
        virt = 4 - (col % 4) - 1;
        p += 1;
        col += 1;
      }
      continue;
    }

    let markerEnd = -1;
    let markerWidth = 0;
    let orderedStartNum = -1;
    if (
      (ch === '-' || ch === '*' || ch === '+') &&
      (p + 1 >= line.length || line[p + 1] === ' ' || line[p + 1] === '\t')
    ) {
      markerEnd = p + 1;
      markerWidth = 1;
    } else if (ch >= '0' && ch <= '9') {
      let numEnd = p;
      while (numEnd < line.length && numEnd - p < 9 && line[numEnd]! >= '0' && line[numEnd]! <= '9') {
        numEnd += 1;
      }
      if (
        numEnd > p &&
        (numEnd >= line.length ||
          ((line[numEnd] === '.' || line[numEnd] === ')') &&
            (numEnd + 1 >= line.length || line[numEnd + 1] === ' ' || line[numEnd + 1] === '\t')))
      ) {
        if (numEnd < line.length) {
          markerEnd = numEnd + 1;
          markerWidth = numEnd - p + 1;
          orderedStartNum = Number.parseInt(line.slice(p, numEnd), 10);
        }
      }
    }
    if (markerEnd >= 0) {
      const mCol = col + markerWidth;
      const afterMarker = consumeWs(markerEnd, mCol, 0);
      const isEmptyItem = afterMarker.p >= line.length;
      // CommonMark §5.2：空列表项与起始号 !== 1 的有序列表不可中断段落
      if (tracker.inParagraph && (isEmptyItem || (orderedStartNum >= 0 && orderedStartNum !== 1))) {
        tracker.inParagraph = true;
        return null;
      }
      if (isEmptyItem) {
        tracker.activeFrames.push({ kind: 'list', minCol: ws.relCol + markerWidth + 1, hasContent: false });
        tracker.inParagraph = false;
        return null;
      }
      const wide = afterMarker.relCol > 4;
      const minCol = ws.relCol + markerWidth + (wide ? 1 : afterMarker.relCol);
      tracker.activeFrames.push({ kind: 'list', minCol, hasContent: true });
      tracker.inParagraph = false;
      if (wide) {
        p = markerEnd + 1;
        col = mCol + 1;
        virt = line[markerEnd] === '\t' ? 4 - (mCol % 4) - 1 : 0;
      } else {
        p = afterMarker.p;
        col = afterMarker.col;
        virt = 0;
      }
      continue;
    }

    const opened = matchOpeningFenceText(line, p);
    if (opened) {
      const frames = tracker.activeFrames.slice();
      tracker.fence = {
        char: opened.char,
        len: opened.len,
        frames,
        closePrefix: buildFramesClosePrefix(frames),
      };
      tracker.inParagraph = false;
      return null;
    }
    tracker.inParagraph = true;
    return null;
  }
  return null;
}

/** 检测并按完整容器前缀闭合 `finalPlanMarkdown` 末尾未闭合的代码围栏（同时剥离非列 0 闭合行混合 `[~`]*` 尾），防吞噬外层 `</details>`。 */
export function closeUnclosedFence(markdown: string): string {
  const normalized = stripLeadingBoms(markdown).replace(/\r\n|\r/g, '\n');
  const lines = normalized.split('\n');
  const tracker: NestedFenceTracker = { fence: null, activeFrames: [], inParagraph: false };
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rewritten = stepNestedFenceTracker(tracker, lines[i]!);
    if (rewritten !== null) {
      lines[i] = rewritten;
      changed = true;
    }
  }
  const body = changed ? lines.join('\n') : normalized;
  if (!tracker.fence) return body;
  return `${body}\n${tracker.fence.closePrefix}${tracker.fence.char.repeat(tracker.fence.len)}`;
}

