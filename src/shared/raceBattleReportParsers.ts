/**
 * raceBattleReportParsers — 赛马战报的纯函数解析器与公开发布脱敏层（零平台依赖）。
 *
 * 职责边界：
 *  1. 隐私脱敏（`sanitizePublicText`）：剥离 ANSI/控制符、凭据形态（含下划线前缀环境变量、
 *     JWT、AWS、PEM/SSH 私钥、Basic Auth、URL 内嵌账密、IPv4）、引擎虚拟路径与本机绝对路径
 *     （兼容 Windows 反斜杠/正斜杠/UNC 与 POSIX 常见根目录，绝不误伤公开 https:// URL）；
 *  2. 设计溯源表解析（`parseProvenanceTable`）：从裁判 `finalPlan` 的固定章节 `二、设计溯源` /
 *     `II. Design Provenance` 提取各来源占比（最大余数法精确合计 100%，兼容转义竖线 `\|`）；
 *  3. 对抗看点提取（`parseRebuttalHighlights` & `parseTradeoffHighlights`）：按真实标题深度切片，
 *     完整保留 `### 选手 B` / `### Racer B` 子分组并精准归属目标对手，且对 3 选手采用公平轮询抽取。
 */

import type { RaceArtifacts, RacerRole } from './race';
import { stripXmlUnsafeChars } from './svgTextLayout';
import { truncateOneLine } from './text';

export type ProvenanceSourceKind =
  | 'racerA'
  | 'racerB'
  | 'racerC'
  | 'source'
  | 'consensus'
  | 'judge'
  | 'user';

export interface ParsedProvenanceRow {
  point: string;
  source: ProvenanceSourceKind;
  note: string;
}

export interface ParsedProvenanceSegment {
  source: ProvenanceSourceKind;
  count: number;
  pct: number;
}

export interface ParsedProvenanceSummary {
  totalPoints: number;
  segments: ParsedProvenanceSegment[];
  rows: ParsedProvenanceRow[];
}

export type HighlightKind = 'rebuttal' | 'adopt' | 'preJudge' | 'tradeoff' | 'audit';

export interface ParsedHighlightItem {
  id: string;
  kind: HighlightKind;
  actor?: RacerRole;
  target?: RacerRole;
  text: string;
}

// 凭据与网络地址脱敏（安全红线：绝不把 token / key / IP / 私钥带进公开战报图）
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bssh-(?:rsa|ed25519|ecdsa|dss)\s+[A-Za-z0-9+/=]{20,}(?:\s+\S+)?/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:sk|pk|rk|glpat|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
  /(^|[\s,;({["'])[A-Za-z0-9_.-]*?(?:api[_-]?key|secret(?:_?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|pwd)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{6,}['"]?/gi,
  /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g,
];

const FILE_URI_RE = /\bfile:\/\/\/[^\s`"'<>)]+/gi;
const WINDOWS_UNC_PATH_RE = /(?:^|(?<=[\s([{"':,=]))\\\\[^\\\s`"'<>|*?]+\\[^\\\s`"'<>|*?]+(?:\\[^\s`"'<>|*?\\]+)*/g;
const WINDOWS_ABS_PATH_RE = /\b[A-Za-z]:[\\/](?:[^\s`"'<>|*?\\/]+[\\/])+([^\s`"'<>|*?\\/]+)/g;
const WINDOWS_ROOT_SINGLE_RE = /\b[A-Za-z]:[\\/](?:Users|Program Files|Windows|work|projects?)[\\/][^\s`"'<>|*?\\/]+/gi;
const POSIX_HOME_PATH_RE =
  /(^|[\s([{"':,=])(?:~|\/(?:Users|home|root|var|tmp|opt|etc|mnt|srv|data|Volumes|private\/(?:var|tmp)|workspace|app))\/(?:[^\s`"'<>|*?]+\/)*([^\s`"'<>|*?\/]+)/g;
const VIRTUAL_URI_RE = /\b(?:local|agent|pr|conflict|xd):\/\/[^\s`"'<>)]+/gi;

/** 清洗单段纯文本：去控制符与 Markdown 标记、剥离凭据/IP，按需收拢本机路径为短文件名。 */
export function sanitizePublicText(
  raw: string,
  opts?: { redactPaths?: boolean; maxChars?: number },
): string {
  if (!raw) return '';
  let text = stripXmlUnsafeChars(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_~]+(?=\S)/g, '$1')
    .replace(/(?<=\S)[*_~]+(?=\s|$)/g, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+•]\s+|\d+[.)、]\s+|>\s+)/gm, '');

  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, (match, g1?: string) => {
      if (re.source.startsWith('(https?:')) return `${g1 ?? 'https://'}[redacted]@`;
      if (re.source.startsWith('(^|[')) return `${g1 ?? ''}[redacted]`;
      return '[redacted]';
    });
  }
  text = text.replace(VIRTUAL_URI_RE, '[artifact]');

  if (opts?.redactPaths !== false) {
    text = text.replace(FILE_URI_RE, (m) => {
      const seg = m.split(/[\\/]/).filter(Boolean).pop();
      return seg || '[file]';
    });
    text = text.replace(WINDOWS_UNC_PATH_RE, (m) => {
      const seg = m.split('\\').filter(Boolean).pop();
      return seg || '[path]';
    });
    text = text.replace(WINDOWS_ABS_PATH_RE, '$1');
    text = text.replace(WINDOWS_ROOT_SINGLE_RE, '[path]');
    text = text.replace(POSIX_HOME_PATH_RE, (_m, lead: string, tail: string) => {
      // 单段如 /home/alice 或 /Users/bob 本身就是用户名而非代码文件名，直接收敛为 [path]
      const fullPath = _m.slice(lead.length);
      const slashCount = (fullPath.match(/\//g) ?? []).length;
      if (/^\/(?:Users|home)\/[^/]+$/i.test(fullPath) || (fullPath.startsWith('~/') && slashCount === 1)) {
        return `${lead}[path]`;
      }
      return `${lead}${tail}`;
    });
  }

  text = text.replace(/\s+/g, ' ').trim();
  if (opts?.maxChars && opts.maxChars > 0) {
    return truncateOneLine(text, opts.maxChars);
  }
  return text;
}

// 精准匹配选手标识：英文裸字母 A/B/C 严格区分大小写（绝不把英文冠词 "a" 误判为选手 A！）
const RACER_A_RE = /(?:选手\s*A|方案\s*A|racer\s*A|plan\s*A)/i;
const RACER_B_RE = /(?:选手\s*B|方案\s*B|racer\s*B|plan\s*B)/i;
const RACER_C_RE = /(?:选手\s*C|方案\s*C|racer\s*C|plan\s*C)/i;
const UPPER_A_RE = /(?<![A-Za-z0-9_])A(?![A-Za-z0-9_])/;
const UPPER_B_RE = /(?<![A-Za-z0-9_])B(?![A-Za-z0-9_])/;
const UPPER_C_RE = /(?<![A-Za-z0-9_])C(?![A-Za-z0-9_])/;

function mentionsRacer(text: string, letter: 'A' | 'B' | 'C', allowBareUpper: boolean): boolean {
  if (letter === 'A') return RACER_A_RE.test(text) || (allowBareUpper && UPPER_A_RE.test(text));
  if (letter === 'B') return RACER_B_RE.test(text) || (allowBareUpper && UPPER_B_RE.test(text));
  return RACER_C_RE.test(text) || (allowBareUpper && UPPER_C_RE.test(text));
}

/** 分类裁判设计溯源表的「来源」单元格。 */
export function classifyProvenanceSource(rawCell: string): ProvenanceSourceKind | null {
  const cell = rawCell.replace(/[*_`]/g, '').trim();
  if (!cell) return null;
  if (/共识|一致|互相吸纳|双方|三方|consensus|mutual|agreed|both|all\s+racers/i.test(cell)) {
    return 'consensus';
  }
  if (/用户批注|用户修改|user\s*annotation|user\s*feedback|user\s*edit/i.test(cell)) {
    return 'user';
  }
  if (/裁判补充|裁判粘合|裁判新增|judge\s*(?:addition|glue|synthesis|added)/i.test(cell)) {
    return 'judge';
  }
  if (/原方案|original\s*plan|source\s*plan|\bsource\b/i.test(cell)) {
    return 'source';
  }
  const hasA = mentionsRacer(cell, 'A', true);
  const hasB = mentionsRacer(cell, 'B', true);
  const hasC = mentionsRacer(cell, 'C', true);
  const hitCount = (hasA ? 1 : 0) + (hasB ? 1 : 0) + (hasC ? 1 : 0);
  if (hitCount >= 2) return 'consensus';
  if (hasA) return 'racerA';
  if (hasB) return 'racerB';
  if (hasC) return 'racerC';
  if (/裁判|\bjudge\b/i.test(cell)) {
    return 'judge';
  }
  return null;
}

/** 最大余数法（Hamilton method）把频次转成总和精确为 100 的整数百分比。 */
export function distributePercentages(counts: readonly number[]): number[] {
  const total = counts.reduce((sum, n) => sum + Math.max(0, n), 0);
  if (total <= 0) return counts.map(() => 0);
  const exact = counts.map((n) => (Math.max(0, n) / total) * 100);
  const floored = exact.map((v) => Math.floor(v));
  const remainder = 100 - floored.reduce((sum, v) => sum + v, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx]! }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < remainder && i < order.length; i++) {
    floored[order[i]!.idx] = floored[order[i]!.idx]! + 1;
  }
  return floored;
}

const PROVENANCE_HEADING_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(?:二[、.．\s]*设计溯源|II[.\s]+Design\s+Provenance|设计溯源|Design\s+Provenance)[^\n]*/i;
const NEXT_SECTION_RE = /(?:^|\n)\s*(?:#{1,2}\s+|(?:三[、.．\s]|III[.\s]+))/;

/** 按未转义竖线 `|` 拆分 Markdown 表格行（兼容 `\|`）。 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

const PROVENANCE_ORDER: readonly ProvenanceSourceKind[] = [
  'racerA',
  'racerB',
  'racerC',
  'source',
  'consensus',
  'judge',
  'user',
];

/** 从裁判最终方案提取「二、设计溯源」表格及归类占比。解析不到有效表格返回 undefined。 */
export function parseProvenanceTable(
  finalPlan: string | undefined,
  opts?: { redactPaths?: boolean },
): ParsedProvenanceSummary | undefined {
  if (!finalPlan?.trim()) return undefined;
  const headingMatch = PROVENANCE_HEADING_RE.exec(finalPlan);
  if (!headingMatch) return undefined;

  const afterHeading = finalPlan.slice(headingMatch.index + headingMatch[0].length);
  const nextSec = NEXT_SECTION_RE.exec(afterHeading);
  const section = nextSec ? afterHeading.slice(0, nextSec.index) : afterHeading;

  const lines = section.split('\n').map((l) => l.trim());
  const rows: ParsedProvenanceRow[] = [];
  let inTable = false;
  let sawSeparator = false;
  let sourceCol = 1;
  let pointCol = 0;
  let noteCol = 2;

  for (const line of lines) {
    if (!line.includes('|')) {
      if (inTable && sawSeparator && rows.length > 0) break;
      continue;
    }
    const cells = splitTableRow(line);
    if (cells.length < 2) continue;

    if (!inTable) {
      inTable = true;
      const srcIdx = cells.findIndex((c) => /来源|source/i.test(c));
      const ptIdx = cells.findIndex((c) => /设计点|设计|模块|point|design/i.test(c));
      const ntIdx = cells.findIndex((c) => /说明|备注|notes?|reason/i.test(c));
      if (srcIdx >= 0) sourceCol = srcIdx;
      if (ptIdx >= 0) pointCol = ptIdx;
      if (ntIdx >= 0) noteCol = ntIdx;
      continue;
    }
    if (!sawSeparator && isSeparatorRow(cells)) {
      sawSeparator = true;
      continue;
    }
    if (isSeparatorRow(cells)) continue;

    const rawPoint = cells[pointCol] ?? '';
    const rawSource = cells[sourceCol] ?? '';
    const rawNote = cells[noteCol] ?? '';
    const source = classifyProvenanceSource(rawSource);
    const point = sanitizePublicText(rawPoint, { redactPaths: opts?.redactPaths, maxChars: 64 });
    if (!source || !point) continue;
    rows.push({
      point,
      source,
      note: sanitizePublicText(rawNote, { redactPaths: opts?.redactPaths, maxChars: 90 }),
    });
  }

  if (rows.length === 0) return undefined;

  const counts = new Map<ProvenanceSourceKind, number>();
  for (const row of rows) {
    counts.set(row.source, (counts.get(row.source) ?? 0) + 1);
  }
  const presentSources = PROVENANCE_ORDER.filter((s) => (counts.get(s) ?? 0) > 0);
  const rawCounts = presentSources.map((s) => counts.get(s)!);
  const pcts = distributePercentages(rawCounts);

  const segments: ParsedProvenanceSegment[] = presentSources
    .map((source, idx) => ({
      source,
      count: rawCounts[idx]!,
      pct: pcts[idx]!,
    }))
    .sort((a, b) => b.count - a.count || PROVENANCE_ORDER.indexOf(a.source) - PROVENANCE_ORDER.indexOf(b.source));

  return {
    totalPoints: rows.length,
    segments,
    rows,
  };
}

/** 过滤空洞/占位条目（如「无」「None」「N/A」）。 */
function isEmptyStatement(text: string): boolean {
  const t = text.trim().replace(/[。！!.，,；;]+$/g, '');
  return !t || t.length < 6 || /^(?:无|暂无|没有|无明显|none|n\/a|nil|nothing)$/i.test(t);
}

interface ExtractedBullet {
  text: string;
  subheadingTarget?: RacerRole;
}

function parseOpponentSubheading(line: string): RacerRole | undefined {
  if (!/^#{3,6}\s+/.test(line)) return undefined;
  if (mentionsRacer(line, 'A', false)) return 'racerA';
  if (mentionsRacer(line, 'B', false)) return 'racerB';
  if (mentionsRacer(line, 'C', false)) return 'racerC';
  return undefined;
}

function extractSectionBullets(
  body: string,
  sectionHeadingRe: RegExp,
  maxItems: number,
  opts?: { redactPaths?: boolean; captureInlineAfterColon?: boolean },
): ExtractedBullet[] {
  const m = sectionHeadingRe.exec(body);
  if (!m) return [];

  // 计算当前章节标题层级（如 `##` 为 2），只在遇到同级或更高级标题时截断，
  // 从而完整保留其下方的 `### 选手 B` / `### Racer B` 分组小节。
  const hashMatch = /^\s*(#{1,6})\s/.exec(m[0]);
  const level = hashMatch ? hashMatch[1]!.length : 2;
  const stopRe = new RegExp(`\\n\\s*#{1,${level}}\\s+`);

  const items: ExtractedBullet[] = [];
  if (opts?.captureInlineAfterColon) {
    const colonIdx = m[0].search(/[:：]/);
    if (colonIdx >= 0) {
      const inline = sanitizePublicText(m[0].slice(colonIdx + 1), {
        redactPaths: opts?.redactPaths,
        maxChars: 110,
      });
      if (!isEmptyStatement(inline)) {
        items.push({ text: inline });
      }
    }
  }

  const rest = body.slice(m.index + m[0].length);
  const nextHeading = stopRe.exec(rest);
  const block = nextHeading ? rest.slice(0, nextHeading.index) : rest;

  let activeTarget: RacerRole | undefined;
  const rawLines = block.split('\n');
  for (const line of rawLines) {
    if (items.length >= maxItems) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{3,6}\s+/.test(trimmed)) {
      const subTarget = parseOpponentSubheading(trimmed);
      if (subTarget) activeTarget = subTarget;
      continue;
    }
    const isBullet = /^(?:[-*+•]\s+|\d+[.)、]\s+)/.test(trimmed);
    const cleaned = sanitizePublicText(trimmed, { redactPaths: opts?.redactPaths, maxChars: 110 });
    if (isEmptyStatement(cleaned)) continue;
    if (isBullet || items.length === 0) {
      items.push({ text: cleaned, subheadingTarget: activeTarget });
    }
  }
  return items;
}

function inferTargetRacer(
  actor: RacerRole,
  text: string,
  activeRacers: readonly RacerRole[],
  subheadingTarget?: RacerRole,
): RacerRole | undefined {
  const others = activeRacers.filter((r) => r !== actor);
  if (subheadingTarget && others.includes(subheadingTarget)) return subheadingTarget;
  if (others.length === 1) return others[0];
  // 按显式指称优先匹配，不误用大小写不敏感的 `\bA\b/i`（会命中英文冠词 "a"）
  for (const [role, letter] of [
    ['racerA', 'A'],
    ['racerB', 'B'],
    ['racerC', 'C'],
  ] as const) {
    if (others.includes(role) && mentionsRacer(text, letter, false)) return role;
  }
  return undefined;
}

const REBUTTAL_SEC_RE = /(?:^|\n)\s*#{1,3}\s*(?:⚔\s*)?(?:反驳|Rebuttal)[^\n]*/i;
const ADOPT_SEC_RE = /(?:^|\n)\s*#{1,3}\s*(?:🤝\s*)?(?:吸纳|Adopt)[^\n]*/i;
const TRADEOFF_SEC_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(?:三[、.．\s]*取舍说明|III[.\s]+Trade[- ]?offs|取舍说明|Trade[- ]?offs)[^\n]*/i;

const REBUTTAL_KEYS: ReadonlyArray<{ role: RacerRole; key: keyof RaceArtifacts }> = [
  { role: 'racerA', key: 'rebuttalA' },
  { role: 'racerB', key: 'rebuttalB' },
  { role: 'racerC', key: 'rebuttalC' },
];

/** 公平轮询抽取：确保 3 选手时 C 不会被 A/B 抢光配额。 */
function interleaveByRacer<T>(
  buckets: readonly (readonly T[])[],
  maxTotal: number,
  dedupeKey: (item: T) => string,
  seen: Set<string>,
): T[] {
  const out: T[] = [];
  const maxDepth = Math.max(0, ...buckets.map((b) => b.length));
  for (let pass = 0; pass < maxDepth && out.length < maxTotal; pass++) {
    for (const bucket of buckets) {
      if (out.length >= maxTotal) break;
      const item = bucket[pass];
      if (!item) continue;
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/** 提取交叉反驳（⚔）与共识吸纳（🤝）的高信号要点（按选手公平轮询抽取）。 */
export function parseRebuttalHighlights(
  artifacts: RaceArtifacts | undefined,
  activeRacers: readonly RacerRole[],
  opts?: { redactPaths?: boolean; maxRebuttals?: number; maxAdopts?: number },
): ParsedHighlightItem[] {
  if (!artifacts) return [];
  const maxRebuttals = opts?.maxRebuttals ?? 4;
  const maxAdopts = opts?.maxAdopts ?? 2;
  const seen = new Set<string>();

  const rebuttalBuckets: ParsedHighlightItem[][] = [];
  const adoptBuckets: ParsedHighlightItem[][] = [];

  for (const { role, key } of REBUTTAL_KEYS) {
    if (!activeRacers.includes(role)) continue;
    const body = artifacts[key];
    if (!body?.trim()) continue;

    const rBullets = extractSectionBullets(body, REBUTTAL_SEC_RE, 3, opts);
    rebuttalBuckets.push(
      rBullets.map((b, i) => ({
        id: `rebuttal:${role}:${i}`,
        kind: 'rebuttal',
        actor: role,
        target: inferTargetRacer(role, b.text, activeRacers, b.subheadingTarget),
        text: b.text,
      })),
    );

    const aBullets = extractSectionBullets(body, ADOPT_SEC_RE, 2, opts);
    adoptBuckets.push(
      aBullets.map((b, i) => ({
        id: `adopt:${role}:${i}`,
        kind: 'adopt',
        actor: role,
        target: inferTargetRacer(role, b.text, activeRacers, b.subheadingTarget),
        text: b.text,
      })),
    );
  }

  const rebuttals = interleaveByRacer(rebuttalBuckets, maxRebuttals, (x) => x.text.toLowerCase(), seen);
  const adopts = interleaveByRacer(adoptBuckets, maxAdopts, (x) => x.text.toLowerCase(), seen);
  return [...rebuttals, ...adopts];
}

/** 从裁判最终方案提取「三、取舍说明」高信号要点（同时支持标题同行冒号内容）。 */
export function parseTradeoffHighlights(
  finalPlan: string | undefined,
  opts?: { redactPaths?: boolean; maxItems?: number },
): ParsedHighlightItem[] {
  if (!finalPlan?.trim()) return [];
  const bullets = extractSectionBullets(finalPlan, TRADEOFF_SEC_RE, opts?.maxItems ?? 2, {
    ...opts,
    captureInlineAfterColon: true,
  });
  return bullets.map((b, idx) => ({
    id: `tradeoff:${idx}`,
    kind: 'tradeoff',
    text: b.text,
  }));
}
