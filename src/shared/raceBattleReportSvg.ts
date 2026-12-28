/**
 * raceBattleReportSvg — Apple 现代极简风 F1 领奖台赛马战报矢量渲染引擎（零 DOM / React 依赖）。
 *
 * 设计原则：
 *  - 克制优雅、无多余装饰（无顶部金条、无点阵背景、无 VS 徽章、无套娃小方盒）；
 *  - 底部齐平的 F1 阶梯领奖台（3 选手时 P1 居中最高、两翼等高不伪造 P2/P3；2 选手时 P1 左高右低）；
 *  - 全员直呼「Agent 图标 + Agent 名 + 干净模型名」，绝不出现 A/B/C 代号或 provider 前缀；
 *  - 完整赛马与审修局展示清晰简洁的交付接力（裁判 → 执行 → 逐个列名的独立审计 → 客观修复回环）；
 *  - 底部开放式 Apple 规格栏（纯 AI 用时 · 总 Token · 估算费用 · 可选改动文件数），无「定稿版本」或数量充质量指标。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  type BattleAuditVoteView,
  type BattleRacerItem,
  type BattleRepairLoopView,
  type BattleReportThemeId,
  type BattleSupportRoleItem,
  type RaceBattleReportModel,
} from './raceBattleReport';
import {
  BATTLE_REPORT_THEMES,
  renderBrandMarkSvg,
  renderEngineGlyphSvg,
  renderMiniIconSvg,
  renderQrMatrixSvg,
  type BattleQrMatrix,
  type BattleReportThemePalette,
} from './raceBattleReportTheme';
import {
  SVG_FONT_MONO,
  SVG_FONT_SANS,
  escapeXmlSafe,
  estimateSvgTextWidth,
  fitSvgLine,
  wrapSvgText,
  type SvgTextMeasureFn,
} from './svgTextLayout';

export interface RenderBattleReportSvgOptions {
  theme: BattleReportThemeId;
  measure?: SvgTextMeasureFn;
  qrMatrix?: BattleQrMatrix;
  /** 可选 SVG defs 前缀（防同页内联多张战报 SVG 时 gradient/filter id 碰撞）。 */
  idPrefix?: string;
}

export interface RenderedBattleReportSvg {
  svg: string;
  width: number;
  height: number;
}

const CANVAS_W = 880;
const OUTER_PAD = 28;
const CARD_X = OUTER_PAD;
const CARD_W = CANVAS_W - OUTER_PAD * 2; // 824
const INNER_PAD_X = 44;
const INNER_PAD_TOP = 40;
const CONTENT_X = CARD_X + INNER_PAD_X; // 72
const CONTENT_W = CARD_W - INNER_PAD_X * 2; // 736

function sanitizeIdPrefix(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return clean ? `cs-${clean}` : 'cs-br';
}

function measure(
  text: string,
  size: number,
  weight: number,
  mono: boolean,
  fn?: SvgTextMeasureFn,
): number {
  if (!text) return 0;
  return fn ? fn(text, size, weight, mono) : estimateSvgTextWidth(text, size, weight, mono);
}

function pillSvg(opts: {
  x: number;
  y: number;
  text: string;
  fg: string;
  bg: string;
  border?: string;
  fontSize?: number;
  fontWeight?: number;
  height?: number;
  padX?: number;
  mono?: boolean;
  iconSvg?: string;
  iconGap?: number;
  iconSize?: number;
  measureFn?: SvgTextMeasureFn;
}): { svg: string; width: number } {
  const fontSize = opts.fontSize ?? 11.5;
  const fontWeight = opts.fontWeight ?? 600;
  const height = opts.height ?? 26;
  const padX = opts.padX ?? 11;
  const mono = opts.mono ?? false;
  const iconSize = opts.iconSvg ? (opts.iconSize ?? 13) : 0;
  const iconGap = opts.iconSvg ? (opts.iconGap ?? 5) : 0;
  const textW = measure(opts.text, fontSize, fontWeight, mono, opts.measureFn);
  const width = Math.ceil(padX * 2 + iconSize + iconGap + textW);
  const rx = Math.round(height / 2);
  const strokeAttr = opts.border ? ` stroke="${opts.border}" stroke-width="1"` : '';
  const textX = opts.x + padX + iconSize + iconGap;
  const textY = opts.y + height / 2 + fontSize * 0.35;
  const fontAttr = mono ? SVG_FONT_MONO : SVG_FONT_SANS;

  const svg = [
    `<rect x="${opts.x}" y="${opts.y}" width="${width}" height="${height}" rx="${rx}" fill="${opts.bg}"${strokeAttr}/>`,
    opts.iconSvg ?? '',
    `<text x="${textX}" y="${textY.toFixed(1)}" font-family="${fontAttr}" font-size="${fontSize}" font-weight="${fontWeight}" fill="${opts.fg}">${escapeXmlSafe(opts.text)}</text>`,
  ].join('');
  return { svg, width };
}

/** 按胜出者居中排布 3 选手 F1 领奖台（无胜出者时维持原始顺序、等高呈现，不造假名次）。 */
function arrangePodiumRacers(racers: readonly BattleRacerItem[]): BattleRacerItem[] {
  if (racers.length === 3) {
    const winIdx = racers.findIndex((r) => r.isWinner);
    if (winIdx === 0) return [racers[1]!, racers[0]!, racers[2]!];
    if (winIdx === 2) return [racers[0]!, racers[2]!, racers[1]!];
    return [...racers];
  }
  if (racers.length === 2) {
    const winIdx = racers.findIndex((r) => r.isWinner);
    if (winIdx === 1) return [racers[1]!, racers[0]!];
  }
  return [...racers];
}

function renderPodiumPlinth(
  racer: BattleRacerItem,
  x: number,
  y: number,
  w: number,
  h: number,
  theme: BattleReportThemePalette,
  uid: string,
  defs: string[],
  measureFn?: SvgTextMeasureFn,
): string {
  const isP1 = racer.isWinner;
  let fill = isP1 ? theme.podiumP1Bg : theme.podiumPeerBg;
  if (isP1) {
    // 顶部微抬光感渐变（克制 2% 陶瓷光泽，无浮夸金条）
    const gradId = `p1-sheen-${uid}`;
    const topStop = theme.isDark ? '#26231D' : theme.cardBg;
    defs.push(
      `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${topStop}"/><stop offset="100%" stop-color="${theme.podiumP1Bg}"/></linearGradient>`,
    );
    fill = `url(#${gradId})`;
  }
  const stroke = isP1 ? theme.podiumP1Border : theme.podiumPeerBorder;
  const padX = isP1 ? 22 : 18;
  const padTop = isP1 ? 20 : 18;
  // 已淘汰选手改用虚线弱边框表达状态，文字保持 full opacity 确保对比度严格 ≥ WCAG AA
  const dashAttr = racer.eliminated ? ' stroke-dasharray="4 3"' : '';
  const parts: string[] = [
    `<g>`,
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="${fill}" stroke="${stroke}" stroke-width="${isP1 ? 1.25 : 1}"${dashAttr}/>`,
  ];

  // 1. 顶部克制地位标（P1 · 胜出 / 同场对照 / 已淘汰）
  if (isP1) {
    const tone = theme.tones.accent;
    const starSvg = renderMiniIconSvg('star', x + padX + 8, y + padTop + 5.5, 11, tone.fg);
    const badge = pillSvg({
      x: x + padX,
      y: y + padTop,
      text: racer.statusTag,
      fg: tone.fg,
      bg: theme.cardBg,
      border: theme.podiumP1Border,
      fontSize: 11,
      fontWeight: 600,
      height: 22,
      padX: 8,
      iconSvg: starSvg,
      iconSize: 11,
      iconGap: 5,
      measureFn,
    });
    parts.push(badge.svg);
  } else {
    parts.push(
      `<text x="${x + padX}" y="${y + padTop + 14}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(racer.statusTag)}</text>`,
    );
  }

  // 右上角思考档位/消歧微标（与左侧胶囊文字基线对齐，纯文本克制呈现）
  const metaRight = racer.disambiguator ?? racer.effort;
  if (metaRight) {
    parts.push(
      `<text x="${x + w - padX}" y="${y + padTop + (isP1 ? 14.8 : 14)}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(metaRight)}</text>`,
    );
  }

  // 2. Agent 图标 + Agent 名（同模型不同 Agent 一目了然，留足顶部呼吸间距）
  const agentY = y + (isP1 ? 68 : 56);
  const iconSize = isP1 ? 18 : 16;
  const glyph = renderEngineGlyphSvg(racer.engine, x + padX, agentY - iconSize + 3, iconSize, theme, uid);
  if (glyph.defs) defs.push(glyph.defs);
  parts.push(glyph.body);
  const agentFit = fitSvgLine(racer.engineName, w - padX * 2 - iconSize - 8, isP1 ? 12.5 : 11.5, {
    fontWeight: 500,
    measure: measureFn,
  });
  parts.push(
    `<text x="${x + padX + iconSize + 8}" y="${agentY}" font-family="${SVG_FONT_SANS}" font-size="${isP1 ? 12.5 : 11.5}" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(agentFit)}</text>`,
  );

  // 3. 干净模型名（视觉主角，最多允许 2 行；连字符自然断行，与底部遥测始终保留充足净距）
  const modelFontSize = isP1 ? 19.5 : 15;
  const modelLineH = isP1 ? 24 : 19;
  const modelWrap = wrapSvgText(racer.modelName, w - padX * 2, modelFontSize, {
    maxLines: 2,
    fontWeight: 600,
    measure: measureFn,
  });
  const modelStartY = agentY + (isP1 ? 31 : 26);
  modelWrap.lines.forEach((line, idx) => {
    parts.push(
      `<text x="${x + padX}" y="${modelStartY + idx * modelLineH}" font-family="${SVG_FONT_SANS}" font-size="${modelFontSize}" font-weight="600" letter-spacing="-0.25" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
    );
  });

  // 4. 底部锚定单行遥测（全柱台底边齐平）
  const statsPieces = [racer.durationText, racer.costText ?? racer.tokensText].filter(Boolean);
  const statsText = statsPieces.length > 0 ? statsPieces.join(' · ') : '—';
  const statsFit = fitSvgLine(statsText, w - padX * 2, 11.5, { mono: true, measure: measureFn });
  parts.push(
    `<text x="${x + padX}" y="${y + h - 18}" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(statsFit)}</text>`,
  );

  parts.push('</g>');
  return parts.join('');
}

function renderLoopIndicator(
  loop: BattleRepairLoopView,
  x: number,
  y: number,
  w: number,
  h: number,
  hero: boolean,
  theme: BattleReportThemePalette,
  measureFn?: SvgTextMeasureFn,
): string {
  const tone = theme.tones[loop.tone];
  const parts: string[] = [];
  if (hero) {
    parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="16" fill="${tone.bg}" stroke="${tone.border}" stroke-width="1"/>`,
    );
  }
  const padX = hero ? 16 : 0;
  const availW = w - padX * 2;
  const safeRounds = Number.isFinite(loop.rounds) ? Math.max(0, Math.round(loop.rounds)) : 0;
  const safeMaxRounds = Number.isFinite(loop.maxRounds) ? Math.max(0, Math.round(loop.maxRounds)) : 0;
  const totalSlots = Math.max(safeRounds, loop.kind === 'undelivered' ? safeMaxRounds : 0);
  const showOverflowSuffix = totalSlots > 6;
  const dotCount = showOverflowSuffix ? 5 : Math.min(6, totalSlots);
  const contentBlockH = dotCount > 0 ? 30 : 16;
  const topY = hero ? Math.round(y + (h - contentBlockH) / 2) : y;
  const iconKind =
    loop.kind === 'fixed_pass' || loop.kind === 'in_progress'
      ? 'loop'
      : loop.kind === 'clean_pass'
        ? 'check'
        : loop.kind === 'undelivered'
          ? 'fail'
          : 'warn';
  const fontSize = hero ? 13 : 12;
  const labelFit = fitSvgLine(loop.label, Math.max(40, availW - 20), fontSize, {
    fontWeight: 600,
    measure: measureFn,
  });
  const rowW = 20 + measure(labelFit, fontSize, 600, false, measureFn);
  // Hero 卡片内水平+垂直双居中；横排接力列内严格左对齐
  const cx = hero ? Math.round(x + (w - rowW) / 2) : x;
  parts.push(renderMiniIconSvg(iconKind, cx, topY + 1, 14, tone.fg));
  parts.push(
    `<text x="${cx + 20}" y="${topY + 12}" font-family="${SVG_FONT_SANS}" font-size="${fontSize}" font-weight="600" fill="${tone.fg}">${escapeXmlSafe(labelFit)}</text>`,
  );

  // 轮次圆点轨迹：超出 6 轮显式补 `+N` 尾标，杜绝静默截断误导读数；横排接力模式下与独立审计第 2 行水平中轴齐平
  if (dotCount > 0) {
    const dotsW = (dotCount - 1) * 13 + 6.4 + (showOverflowSuffix ? 22 : 0);
    const dotStartX = hero ? Math.round(x + (w - dotsW) / 2) + 3.2 : cx + 23.2;
    const dotY = hero ? topY + 26 : topY + 29;
    for (let i = 0; i < dotCount; i++) {
      const filled = i < safeRounds;
      parts.push(
        filled
          ? `<circle cx="${(dotStartX + i * 13).toFixed(1)}" cy="${dotY}" r="3.2" fill="${tone.fg}"/>`
          : `<circle cx="${(dotStartX + i * 13).toFixed(1)}" cy="${dotY}" r="2.7" fill="none" stroke="${tone.fg}" stroke-width="1.2" opacity="0.75"/>`,
      );
    }
    if (showOverflowSuffix) {
      parts.push(
        `<text x="${(dotStartX + dotCount * 13).toFixed(1)}" y="${dotY + 3.5}" font-family="${SVG_FONT_MONO}" font-size="10" font-weight="600" fill="${theme.inkSoft}">+${totalSlots - dotCount}</text>`,
      );
    }
  }
  return parts.join('');
}

function renderAuditCrewList(
  votes: readonly BattleAuditVoteView[],
  fallbackAuditors: readonly BattleSupportRoleItem[],
  x: number,
  y: number,
  w: number,
  showPersonaLabels: boolean,
  theme: BattleReportThemePalette,
  nextUid: () => string,
  defs: string[],
  measureFn?: SvgTextMeasureFn,
): { svg: string; height: number } {
  const parts: string[] = [];
  const items =
    votes.length > 0
      ? votes.map((v) => ({
          engine: v.engine,
          name: v.modelName,
          sub: v.label,
          status: v.status,
        }))
      : fallbackAuditors.map((a) => ({
          engine: a.engine,
          name: a.modelName,
          sub: a.detail ?? a.engineName,
          status: undefined as BattleAuditVoteView['status'] | undefined,
        }));

  const uniqueModelNames = new Set(items.map((it) => it.name.toLowerCase()));
  const needsPersona = showPersonaLabels || (items.length > 1 && uniqueModelNames.size < items.length);

  // 需要展示角色预设标签时采用清晰两行排布（避免 `Claude Sonnet · Security & Auth` 被截断）
  const rowH = needsPersona ? 34 : 22;
  items.forEach((item, idx) => {
    const ry = y + idx * rowH;
    const g = renderEngineGlyphSvg(item.engine, x, ry + 1, 13, theme, nextUid());
    if (g.defs) defs.push(g.defs);
    parts.push(g.body);
    const statusSpace = item.status ? 22 : 0;
    const textFit = fitSvgLine(item.name, Math.max(40, w - 18 - statusSpace), 12, {
      fontWeight: 600,
      measure: measureFn,
    });
    parts.push(
      `<text x="${x + 18}" y="${ry + 12}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(textFit)}</text>`,
    );
    if (needsPersona && item.sub) {
      const subFit = fitSvgLine(item.sub, Math.max(40, w - 18 - statusSpace), 10.5, {
        measure: measureFn,
      });
      parts.push(
        `<text x="${x + 18}" y="${ry + 25}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(subFit)}</text>`,
      );
    }
    // 无障碍多形状状态标：卡片模式右对齐；横排接力条紧随模型名右侧，避免贴近 `→` 箭头
    const nameW = measure(textFit, 12, 600, false, measureFn);
    const inlineMarkX = Math.min(x + w - 10, x + 18 + nameW + 10);
    const markCenterX = showPersonaLabels ? x + w - 10 : inlineMarkX;
    if (item.status === 'pass') {
      parts.push(`<circle cx="${markCenterX.toFixed(1)}" cy="${ry + 8}" r="3.4" fill="${theme.tones.ok.fg}"/>`);
    } else if (item.status === 'fault') {
      parts.push(renderMiniIconSvg('warn', Number((markCenterX - 6).toFixed(1)), ry + 2, 12, theme.tones.warn.fg));
    } else if (item.status === 'fail') {
      parts.push(renderMiniIconSvg('fail', Number((markCenterX - 5.5).toFixed(1)), ry + 2.5, 11, theme.tones.err.fg));
    }
  });
  return { svg: parts.join(''), height: Math.max(rowH, items.length * rowH) };
}

/** 生成赛马结果战报的完整自包含纯矢量 SVG。 */
export function renderRaceBattleReportSvg(
  model: RaceBattleReportModel,
  options: RenderBattleReportSvgOptions,
): RenderedBattleReportSvg {
  const theme = Object.prototype.hasOwnProperty.call(BATTLE_REPORT_THEMES, options.theme)
    ? BATTLE_REPORT_THEMES[options.theme]
    : BATTLE_REPORT_THEMES['editorial-light'];
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const m = options.measure;
  const prefix = sanitizeIdPrefix(options.idPrefix ?? model.raceId);

  const defs: string[] = [];
  const body: string[] = [];
  let uidSeq = 0;
  const nextUid = (): string => `${prefix}-u${++uidSeq}`;

  let y = OUTER_PAD + INNER_PAD_TOP;

  // ==================== Zone 1: Header (Minimalist Eyebrow + Single Verdict + Hero Title) ====================
  const vTone = theme.tones[model.verdict.tone];
  const verdictW = Math.ceil(22 + 13 + 6 + measure(model.verdict.label, 11.5, 600, false, m));
  const vx = CONTENT_X + CONTENT_W - verdictW;

  const rawEyebrow = model.dateLabel ? `${model.modeLabel} · ${model.dateLabel}` : model.modeLabel;
  const eyebrowFit = fitSvgLine(rawEyebrow, Math.max(120, vx - CONTENT_X - 16), 12, {
    fontWeight: 500,
    measure: m,
  });
  body.push(
    `<text x="${CONTENT_X}" y="${y + 17}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(eyebrowFit)}</text>`,
  );

  const vIcon = renderMiniIconSvg(model.verdict.icon, vx + 10, y + 6.5, 13, vTone.fg);
  const vPill = pillSvg({
    x: vx,
    y,
    text: model.verdict.label,
    fg: vTone.fg,
    bg: vTone.bg,
    border: vTone.border,
    fontSize: 11.5,
    fontWeight: 600,
    height: 26,
    padX: 11,
    iconSvg: vIcon,
    iconSize: 13,
    iconGap: 6,
    measureFn: m,
  });
  body.push(vPill.svg);

  y += 42;

  const titleWrap = wrapSvgText(model.title, CONTENT_W, 22, {
    maxLines: 2,
    fontWeight: 700,
    measure: m,
  });
  titleWrap.lines.forEach((line, idx) => {
    body.push(
      `<text x="${CONTENT_X}" y="${y + 20 + idx * 30}" font-family="${SVG_FONT_SANS}" font-size="22" font-weight="700" letter-spacing="-0.35" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
    );
  });
  y += titleWrap.lines.length * 30;

  // 若用户采纳的是原方案（无胜出选手），用一句安静说明避免等高卡片缺乏结论指向
  if (model.racers.length > 0 && !model.winner && model.adoptSummary) {
    y += 8;
    const adoptFit = fitSvgLine(model.adoptSummary, CONTENT_W, 12.5, { measure: m });
    body.push(
      `<text x="${CONTENT_X}" y="${y + 13}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(adoptFit)}</text>`,
    );
    y += 18;
  }

  // 可选：用户手填的一句话备注（默认关，仅开启且有内容时呈现）
  if (model.note) {
    y += 10;
    const noteWrap = wrapSvgText(model.note, CONTENT_W - 14, 13, { maxLines: 2, measure: m });
    const noteH = noteWrap.lines.length * 19;
    body.push(
      `<rect x="${CONTENT_X}" y="${y + 2}" width="2" height="${noteH - 2}" rx="1" fill="${theme.accentBorder}"/>`,
    );
    noteWrap.lines.forEach((line, idx) => {
      body.push(
        `<text x="${CONTENT_X + 12}" y="${y + 15 + idx * 19}" font-family="${SVG_FONT_SANS}" font-size="13" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
      );
    });
    y += noteH;
  }

  y += 30;

  // ==================== Zone 2: Sculpted F1 Podium ====================
  if (model.racers.length > 0) {
    const ordered = arrangePodiumRacers(model.racers);
    const hasWinner = ordered.some((r) => r.isWinner);
    const gap = 16;

    if (ordered.length === 3) {
      const centerW = hasWinner ? 276 : Math.floor((CONTENT_W - gap * 2) / 3);
      const wingW = hasWinner
        ? Math.floor((CONTENT_W - centerW - gap * 2) / 2)
        : Math.floor((CONTENT_W - gap * 2) / 3);
      const maxH = hasWinner ? 184 : 148;
      const peerH = 148;
      const bottomY = y + maxH;

      const widths = [wingW, centerW, CONTENT_W - wingW - centerW - gap * 2];
      let cx = CONTENT_X;
      ordered.forEach((racer, idx) => {
        const w = widths[idx]!;
        const h = racer.isWinner ? maxH : peerH;
        body.push(renderPodiumPlinth(racer, cx, bottomY - h, w, h, theme, nextUid(), defs, m));
        cx += w + gap;
      });
      y = bottomY + 24;
    } else if (ordered.length === 2) {
      const leftW = hasWinner ? 392 : Math.floor((CONTENT_W - gap) / 2);
      const rightW = CONTENT_W - leftW - gap;
      const maxH = hasWinner ? 176 : 148;
      const peerH = 148;
      const bottomY = y + maxH;

      const specs = [
        { racer: ordered[0]!, x: CONTENT_X, w: leftW },
        { racer: ordered[1]!, x: CONTENT_X + leftW + gap, w: rightW },
      ];
      specs.forEach(({ racer, x, w }) => {
        const h = racer.isWinner ? maxH : peerH;
        body.push(renderPodiumPlinth(racer, x, bottomY - h, w, h, theme, nextUid(), defs, m));
      });
      y = bottomY + 24;
    } else {
      const only = ordered[0]!;
      const h = only.isWinner ? 172 : 148;
      body.push(renderPodiumPlinth(only, CONTENT_X, y, CONTENT_W, h, theme, nextUid(), defs, m));
      y += h + 24;
    }
  }

  // ==================== Zone 3: Crew Delivery Relay / Pit Wall ====================
  const hasBuilder = model.supportRoles.some((s) => s.roleKey === 'builder');
  const auditors = model.supportRoles.filter((s) => s.roleKey === 'auditor');
  const judgeRole = model.supportRoles.find((s) => s.roleKey === 'judge');
  const preJudgeRole = model.supportRoles.find((s) => s.roleKey === 'preJudge');
  const isHeroCrew = model.racers.length === 0;

  if (isHeroCrew && (hasBuilder || auditors.length > 0 || model.audit.loop)) {
    // build_audit / audit_repair：无领奖台，交付接力本身作为主角卡片群
    const cols: Array<'builder' | 'audit' | 'loop'> = [];
    if (hasBuilder) cols.push('builder');
    if (auditors.length > 0 || model.audit.votes.length > 0) cols.push('audit');
    if (model.audit.loop) cols.push('loop');

    const gap = 16;
    const baseW = Math.floor((CONTENT_W - gap * (cols.length - 1)) / cols.length);
    const cardH = Math.max(100, 52 + Math.max(1, model.audit.votes.length || auditors.length) * 34);
    let cx = CONTENT_X;

    cols.forEach((col, idx) => {
      const cw = idx === cols.length - 1 ? CONTENT_X + CONTENT_W - cx : baseW;
      if (col === 'loop' && model.audit.loop) {
        body.push(renderLoopIndicator(model.audit.loop, cx, y, cw, cardH, true, theme, m));
      } else if (col === 'builder') {
        const b = model.supportRoles.find((s) => s.roleKey === 'builder')!;
        const topOffset = Math.round((cardH - 64) / 2);
        body.push(
          `<rect x="${cx}" y="${y}" width="${cw}" height="${cardH}" rx="16" fill="${theme.surface}" stroke="${theme.border}" stroke-width="1"/>`,
        );
        body.push(
          `<text x="${cx + 18}" y="${y + topOffset + 10}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(b.roleLabel)}</text>`,
        );
        if (b.effort) {
          body.push(
            `<text x="${cx + cw - 18}" y="${y + topOffset + 10}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(b.effort)}</text>`,
          );
        }
        const g = renderEngineGlyphSvg(b.engine, cx + 18, y + topOffset + 22, 16, theme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        body.push(
          `<text x="${cx + 40}" y="${y + topOffset + 35}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(b.engineName, cw - 58, 12, { fontWeight: 500, measure: m }))}</text>`,
        );
        body.push(
          `<text x="${cx + 18}" y="${y + topOffset + 60}" font-family="${SVG_FONT_SANS}" font-size="15.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(b.modelName, cw - 36, 15.5, { fontWeight: 600, measure: m }))}</text>`,
        );
      } else {
        const itemCount = Math.max(1, model.audit.votes.length || auditors.length);
        const contentH = 22 + itemCount * 34 - 8;
        const blockTop = y + Math.round((cardH - contentH) / 2);
        body.push(
          `<rect x="${cx}" y="${y}" width="${cw}" height="${cardH}" rx="16" fill="${theme.surface}" stroke="${theme.border}" stroke-width="1"/>`,
        );
        body.push(
          `<text x="${cx + 18}" y="${blockTop + 10}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.roleAuditor)}</text>`,
        );
        const list = renderAuditCrewList(
          model.audit.votes,
          auditors,
          cx + 18,
          blockTop + 22,
          cw - 36,
          true,
          theme,
          nextUid,
          defs,
          m,
        );
        body.push(list.svg);
      }
      cx += cw + gap;
    });
    y += cardH + 26;
  } else if (model.racers.length > 0 && (hasBuilder || auditors.length > 0 || model.audit.loop)) {
    // full 模式：优雅极简横向接力条（仅一条顶分割线，无重边框盒子）
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
    y += 18;

    const crewCols: Array<{ kind: 'single'; role: BattleSupportRoleItem } | { kind: 'audit' } | { kind: 'loop' }> = [];
    if (judgeRole) crewCols.push({ kind: 'single', role: judgeRole });
    if (hasBuilder) {
      const b = model.supportRoles.find((s) => s.roleKey === 'builder')!;
      crewCols.push({ kind: 'single', role: b });
    }
    if (auditors.length > 0 || model.audit.votes.length > 0) crewCols.push({ kind: 'audit' });
    if (model.audit.loop) crewCols.push({ kind: 'loop' });

    const gap = 26;
    const usableW = CONTENT_W - gap * (crewCols.length - 1);
    const weightOf = (col: (typeof crewCols)[number]): number => {
      if (col.kind === 'loop') return 1.46;
      if (col.kind === 'audit') return 1.22;
      return 0.92;
    };
    const sumWeight = crewCols.reduce((sum, c) => sum + weightOf(c), 0);
    const colWidths = crewCols.map((c) => Math.floor((weightOf(c) / sumWeight) * usableW));
    const widthDiff = usableW - colWidths.reduce((a, b) => a + b, 0);
    if (colWidths.length > 0 && widthDiff !== 0) {
      colWidths[colWidths.length - 1] = colWidths[colWidths.length - 1]! + widthDiff;
    }

    let maxH = 44;
    let cx = CONTENT_X;

    crewCols.forEach((col, idx) => {
      const cw = colWidths[idx]!;
      if (idx > 0) {
        body.push(renderMiniIconSvg('arrow', cx - Math.round(gap / 2) - 5, y + 22.5, 10, theme.inkMuted));
      }
      if (col.kind === 'single') {
        body.push(
          `<text x="${cx}" y="${y + 11}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(col.role.roleLabel)}</text>`,
        );
        const g = renderEngineGlyphSvg(col.role.engine, cx, y + 20, 14, theme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        body.push(
          `<text x="${cx + 19}" y="${y + 32}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(col.role.modelName, Math.max(40, cw - 22), 12.5, { fontWeight: 600, measure: m }))}</text>`,
        );
        maxH = Math.max(maxH, 42);
      } else if (col.kind === 'audit') {
        body.push(
          `<text x="${cx}" y="${y + 11}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.roleAuditor)}</text>`,
        );
        const list = renderAuditCrewList(
          model.audit.votes,
          auditors,
          cx,
          y + 20,
          cw,
          false,
          theme,
          nextUid,
          defs,
          m,
        );
        body.push(list.svg);
        maxH = Math.max(maxH, 20 + list.height);
      } else if (model.audit.loop) {
        body.push(
          `<text x="${cx}" y="${y + 11}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.repairColLabel)}</text>`,
        );
        body.push(renderLoopIndicator(model.audit.loop, cx, y + 20, cw, 36, false, theme, m));
        maxH = Math.max(maxH, 56);
      }
      cx += cw + gap;
    });

    y += maxH + (preJudgeRole ? 10 : 18);
    if (preJudgeRole) {
      const pjLabelW = measure(preJudgeRole.roleLabel, 11, 500, false, m);
      body.push(
        `<text x="${CONTENT_X}" y="${y + 9}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(preJudgeRole.roleLabel)}</text>`,
      );
      const pg = renderEngineGlyphSvg(preJudgeRole.engine, CONTENT_X + pjLabelW + 8, y - 2, 13, theme, nextUid());
      if (pg.defs) defs.push(pg.defs);
      body.push(pg.body);
      body.push(
        `<text x="${CONTENT_X + pjLabelW + 25}" y="${y + 9}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(preJudgeRole.displayIdentity, CONTENT_W - pjLabelW - 30, 11, { fontWeight: 500, measure: m }))}</text>`,
      );
      y += 22;
    }
  } else if (judgeRole || preJudgeRole) {
    // plan_only：安静的一行裁判归属（动态平分预算，绝不超出 CONTENT_X + CONTENT_W）
    body.push(
      `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );
    y += 20;
    const inlineRoles = [preJudgeRole, judgeRole].filter((r): r is BattleSupportRoleItem => Boolean(r));
    const fixedOverhead = inlineRoles.reduce(
      (sum, role, idx) =>
        sum + measure(role.roleLabel, 11.5, 500, false, m) + 29 + (idx > 0 ? 34 : 0),
      0,
    );
    const perRoleBudget =
      inlineRoles.length > 1
        ? Math.floor((CONTENT_W - fixedOverhead) / inlineRoles.length)
        : CONTENT_W - fixedOverhead;
    let rx = CONTENT_X;
    inlineRoles.forEach((role, idx) => {
      if (idx > 0) {
        body.push(
          `<line x1="${rx}" y1="${y - 11}" x2="${rx}" y2="${y + 3}" stroke="${theme.border}" stroke-width="1"/>`,
        );
        rx += 16;
      }
      const lblW = measure(role.roleLabel, 11.5, 500, false, m);
      body.push(
        `<text x="${rx}" y="${y}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(role.roleLabel)}</text>`,
      );
      rx += lblW + 10;
      const g = renderEngineGlyphSvg(role.engine, rx, y - 11, 14, theme, nextUid());
      if (g.defs) defs.push(g.defs);
      body.push(g.body);
      rx += 19;
      const maxIdentityW = Math.max(80, Math.min(perRoleBudget, CONTENT_X + CONTENT_W - rx));
      const nameFit = fitSvgLine(role.displayIdentity, maxIdentityW, 12, { fontWeight: 500, measure: m });
      const nw = measure(nameFit, 12, 500, false, m);
      body.push(
        `<text x="${rx}" y="${y}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(nameFit)}</text>`,
      );
      rx += nw + 18;
    });
    y += 20;
  }

  // ==================== Zone 4: Apple Specs-Bar KPI Row (Open Typography, Zero Nested Boxes) ====================
  body.push(
    `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );
  y += 24;

  const kpis: Array<{
    label: string;
    value: string;
    unit?: string;
    sub?: string;
    subMono?: boolean;
    accent?: boolean;
  }> = [
    {
      label: S.kpiDuration,
      value: model.telemetry.totalDurationText,
      sub: S.kpiDurationSub,
    },
    {
      label: S.kpiTokens,
      value: model.telemetry.totalTokensText,
      sub: model.telemetry.tokenBreakdownText !== '—' ? model.telemetry.tokenBreakdownText : undefined,
      subMono: true,
    },
  ];
  if (!model.telemetry.costHidden) {
    kpis.push({
      label: S.kpiCost,
      value: model.telemetry.totalCostText,
      sub: model.telemetry.secondaryCostText,
      subMono: Boolean(model.telemetry.secondaryCostText?.startsWith('≈')),
      accent: true,
    });
  }
  if (model.telemetry.filesChangedCount && model.telemetry.filesChangedCount > 0) {
    kpis.push({
      label: S.kpiFilesChanged,
      value: model.lang === 'zh' ? String(model.telemetry.filesChangedCount) : S.kpiFilesChangedValue(model.telemetry.filesChangedCount),
      unit: model.lang === 'zh' ? '个' : undefined,
      sub: S.kpiFilesChangedSub,
    });
  }

  const colW = CONTENT_W / kpis.length;
  kpis.forEach((kpi, idx) => {
    const kx = Math.round(CONTENT_X + idx * colW);
    body.push(
      `<text x="${kx}" y="${y + 11}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(kpi.label)}</text>`,
    );
    const unitReserve = kpi.unit ? 22 : 0;
    const fittedVal = fitSvgLine(kpi.value, Math.round(colW) - 18 - unitReserve, 24, {
      fontWeight: 600,
      mono: true,
      measure: m,
    });
    const unitSvg = kpi.unit
      ? `<tspan dx="4" font-family="${SVG_FONT_SANS}" font-size="14" font-weight="500" letter-spacing="0" fill="${theme.inkSoft}">${escapeXmlSafe(kpi.unit)}</tspan>`
      : '';
    body.push(
      `<text x="${kx}" y="${y + 42}" font-family="${SVG_FONT_MONO}" font-size="24" font-weight="600" letter-spacing="-0.4" fill="${kpi.accent ? theme.accent : theme.ink}">${escapeXmlSafe(fittedVal)}${unitSvg}</text>`,
    );
    if (kpi.sub) {
      const subFontSize = kpi.subMono ? 10 : 11;
      body.push(
        `<text x="${kx}" y="${y + 62}" font-family="${kpi.subMono ? SVG_FONT_MONO : SVG_FONT_SANS}" font-size="${subFontSize}" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(kpi.sub, Math.round(colW) - 14, subFontSize, { mono: kpi.subMono, measure: m }))}</text>`,
      );
    }
  });
  y += 86;

  // ==================== Zone 5: Quiet Brand Signature Footer ====================
  const hasQr = Boolean(options.qrMatrix && options.qrMatrix.size > 0);
  body.push(
    `<line x1="${CONTENT_X}" y1="${y}" x2="${CONTENT_X + CONTENT_W}" y2="${y}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );

  const qrSize = hasQr ? 64 : 0;
  const footerMidY = y + (hasQr ? 48 : 30);

  body.push(renderBrandMarkSvg(CONTENT_X, footerMidY - 10, 20, theme.inkMuted));
  const brandWordX = CONTENT_X + 26;
  const brandWordW = measure('CyberSlots', 12.5, 600, false, m);
  body.push(
    `<text x="${brandWordX}" y="${footerMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="600" fill="${theme.inkSoft}">CyberSlots</text>`,
  );

  const repoRightX = hasQr ? CONTENT_X + CONTENT_W - qrSize - 16 : CONTENT_X + CONTENT_W;
  const repoW = measure(CYBERSLOTS_REPO_LABEL, 11, 500, true, m);
  const taglineX = brandWordX + brandWordW + 8;
  const taglineBudget = repoRightX - repoW - taglineX - 16;
  if (taglineBudget >= 64) {
    const taglineText = fitSvgLine(`· ${S.footerTagline}`, taglineBudget, 11, { measure: m });
    body.push(
      `<text x="${taglineX.toFixed(1)}" y="${footerMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(taglineText)}</text>`,
    );
  }
  body.push(
    `<text x="${repoRightX}" y="${footerMidY + 4}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="400" fill="${theme.inkMuted}">${CYBERSLOTS_REPO_LABEL}</text>`,
  );

  if (hasQr && options.qrMatrix) {
    body.push(
      renderQrMatrixSvg(
        options.qrMatrix,
        CONTENT_X + CONTENT_W - qrSize,
        y + 16,
        qrSize,
        theme.qrFg,
        theme.qrBg,
        theme.qrBorder,
      ),
    );
  }

  const cardBottom = y + (hasQr ? 98 : 60);
  const cardH = cardBottom - OUTER_PAD;
  const totalH = cardBottom + OUTER_PAD;

  const shadowId = `${prefix}-card-shadow`;
  const preambleDefs = [
    `<filter id="${shadowId}" x="-8%" y="-8%" width="116%" height="124%"><feDropShadow dx="0" dy="6" stdDeviation="14" flood-color="${theme.cardShadow}"/></filter>`,
    ...defs,
  ].join('');

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${totalH}" viewBox="0 0 ${CANVAS_W} ${totalH}">`,
    `<defs>${preambleDefs}</defs>`,
    `<rect width="${CANVAS_W}" height="${totalH}" fill="${theme.outerBg}"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="24" fill="${theme.cardBg}" stroke="${theme.cardBorder}" stroke-width="1" filter="url(#${shadowId})"/>`,
    body.join(''),
    '</svg>',
  ].join('');

  return { svg, width: CANVAS_W, height: totalH };
}
