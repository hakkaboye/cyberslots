/**
 * raceBattleReportSvg — 出版级赛马战报纯矢量 SVG 渲染引擎（零 DOM / React 依赖）。
 *
 * 架构亮点：
 *  - 纯声明式坐标流式排版：从顶部逐块推进 `cursorY`，高度完全自适应、整数像素对齐、永不重叠；
 *  - 支持 `card`（精简战绩卡，适合群聊/X/Reddit 一屏速览）与 `poster`（完整复盘长图）；
 *  - 复用 `svgTextLayout` 的字体栈、XML 1.0 安全转义与测宽算法，自带 per-SVG 唯一 `idPrefix` 防多图内联冲突；
 *  - 全部图标、品牌标志与可选二维码（深码浅静区）均为纯矢量 SVG，100% 所见即所得并支持 2× PNG 无损导出。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  type BattleHighlightView,
  type BattleRacerItem,
  type BattleReportLayout,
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
  layout: BattleReportLayout;
  measure?: SvgTextMeasureFn;
  qrMatrix?: BattleQrMatrix;
  /** 可选 SVG defs 前缀（防同页内联多张战报 SVG 时 gradient/clipPath/filter id 碰撞）。 */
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
const INNER_PAD = 32;
const CONTENT_X = CARD_X + INNER_PAD; // 60
const CONTENT_W = CARD_W - INNER_PAD * 2; // 760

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
  const height = opts.height ?? 24;
  const padX = opts.padX ?? 10;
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

function renderRacerCard(
  racer: BattleRacerItem,
  x: number,
  y: number,
  w: number,
  h: number,
  compact: boolean,
  theme: BattleReportThemePalette,
  racerPrefix: string,
  uid: string,
  defs: string[],
  measureFn?: SvgTextMeasureFn,
): string {
  const fill = racer.isPrimaryWinner ? theme.accentSoft : theme.surface;
  const stroke = racer.isPrimaryWinner ? theme.accentBorder : theme.border;
  const opacity = racer.eliminated ? ' opacity="0.68"' : '';
  const pad = compact ? 12 : 14;
  const parts: string[] = [
    `<g${opacity}>`,
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${fill}" stroke="${stroke}" stroke-width="${racer.isPrimaryWinner ? 1.4 : 1}"/>`,
  ];

  const iconBox = 30;
  const ix = x + pad;
  const iy = y + 14;
  parts.push(
    `<rect x="${ix}" y="${iy}" width="${iconBox}" height="${iconBox}" rx="8" fill="${theme.cardBg}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );
  const glyph = renderEngineGlyphSvg(racer.engine, ix + 6, iy + 6, 18, theme, uid);
  if (glyph.defs) defs.push(glyph.defs);
  parts.push(glyph.body);

  let winnerTagW = 0;
  if (racer.winnerTag) {
    const tagIconSize = racer.eliminated ? 0 : 10;
    const tagIconGap = racer.eliminated ? 0 : 4;
    winnerTagW = Math.ceil(14 + tagIconSize + tagIconGap + measure(racer.winnerTag, 10.5, 600, false, measureFn));
  }

  const labelX = ix + iconBox + 10;
  const headerTextBudget = Math.max(46, w - (labelX - x) - (winnerTagW > 0 ? winnerTagW + pad + 6 : pad));
  const labelText = `${racerPrefix} ${racer.letter}`;
  parts.push(
    `<text x="${labelX}" y="${iy + 12}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(labelText, headerTextBudget, 11.5, { fontWeight: 600, measure: measureFn }))}</text>`,
  );
  parts.push(
    `<text x="${labelX}" y="${iy + 27}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(racer.engineName, headerTextBudget, 11, { measure: measureFn }))}</text>`,
  );

  if (racer.winnerTag) {
    const tagTone = racer.eliminated ? theme.tones.neutral : theme.tones.accent;
    const tagIconSize = racer.eliminated ? 0 : 10;
    const tagIconGap = racer.eliminated ? 0 : 4;
    const tx = x + w - pad - winnerTagW;
    const ty = iy + 2;
    const iconStr = racer.eliminated ? '' : renderMiniIconSvg('star', tx + 7, ty + 5, 10, tagTone.fg);
    const pill = pillSvg({
      x: tx,
      y: ty,
      text: racer.winnerTag,
      fg: tagTone.fg,
      bg: racer.eliminated ? tagTone.bg : theme.cardBg,
      border: tagTone.border,
      fontSize: 10.5,
      fontWeight: 600,
      height: 20,
      padX: 7,
      iconSvg: iconStr,
      iconSize: tagIconSize,
      iconGap: tagIconGap,
      measureFn,
    });
    parts.push(pill.svg);
  }

  // 主模型名 + 思考档位（3 选手窄卡下微调字号并封顶 effort 胶囊宽度防挤压）
  const modelFontSize = compact ? 13.5 : 14.5;
  const modelY = y + 66;
  const effortMaxW = compact ? 64 : 88;
  const effortFit = racer.effort
    ? fitSvgLine(racer.effort, effortMaxW - 14, 10, { fontWeight: 600, mono: true, measure: measureFn })
    : undefined;
  const effortW = effortFit ? Math.ceil(14 + measure(effortFit, 10, 600, true, measureFn)) : 0;
  const modelBudget = Math.max(64, w - pad * 2 - (effortW > 0 ? effortW + 8 : 0));
  const modelFit = fitSvgLine(racer.modelName, modelBudget, modelFontSize, {
    fontWeight: 700,
    measure: measureFn,
  });
  parts.push(
    `<text x="${x + pad}" y="${modelY}" font-family="${SVG_FONT_SANS}" font-size="${modelFontSize}" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(modelFit)}</text>`,
  );
  if (effortFit) {
    const ex = x + w - pad - effortW;
    const ep = pillSvg({
      x: ex,
      y: modelY - 14,
      text: effortFit,
      fg: theme.inkSoft,
      bg: theme.cardBg,
      border: theme.border,
      fontSize: 10,
      fontWeight: 600,
      height: 19,
      padX: 7,
      mono: true,
      measureFn,
    });
    parts.push(ep.svg);
  }

  // 底部硬核数字摘要（单空格间隔避免 SVG 空白折叠导致测宽偏差）
  const statsPieces = [racer.durationText, racer.tokensText, racer.costText].filter(Boolean);
  const statsLine = statsPieces.length > 0 ? statsPieces.join(' · ') : '—';
  const statsFit = fitSvgLine(statsLine, w - pad * 2, 11, { mono: true, measure: measureFn });
  parts.push(
    `<text x="${x + pad}" y="${y + h - 14}" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(statsFit)}</text>`,
  );

  parts.push('</g>');
  return parts.join('');
}

function renderHighlightsBlock(
  items: readonly BattleHighlightView[],
  yStart: number,
  sectionTitle: string,
  theme: BattleReportThemePalette,
  measureFn?: SvgTextMeasureFn,
): { svg: string; nextY: number } {
  if (items.length === 0) return { svg: '', nextY: yStart };
  const parts: string[] = [];
  let y = yStart;

  parts.push(renderMiniIconSvg('sparkle', CONTENT_X, y - 11, 13, theme.accent));
  parts.push(
    `<text x="${CONTENT_X + 19}" y="${y}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(sectionTitle)}</text>`,
  );
  y += 14;

  // 公理 A4：统一计算最大标签宽度，让所有看点正文严格对齐在同一条垂直基准线上
  const tagWidths = items.map((item) => Math.ceil(16 + measure(item.tag, 10.5, 600, false, measureFn)));
  const alignedColW = Math.min(130, Math.max(58, ...tagWidths));
  const textX = CONTENT_X + alignedColW + 12;
  const textMaxW = Math.max(200, CONTENT_W - alignedColW - 12);

  for (const item of items) {
    const st = theme.highlightStyles[item.kind];
    const tagFit = fitSvgLine(item.tag, alignedColW - 14, 10.5, { fontWeight: 600, measure: measureFn });
    const tagPill = pillSvg({
      x: CONTENT_X,
      y: y + 1,
      text: tagFit,
      fg: st.fg,
      bg: st.bg,
      border: st.border,
      fontSize: 10.5,
      fontWeight: 600,
      height: 21,
      padX: 8,
      measureFn,
    });
    const wrapped = wrapSvgText(item.text, textMaxW, 12.5, {
      maxLines: 2,
      fontWeight: 400,
      measure: measureFn,
    });

    parts.push(tagPill.svg);
    wrapped.lines.forEach((line, idx) => {
      const ly = y + 16 + idx * 18;
      parts.push(
        `<text x="${textX}" y="${ly}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
      );
    });
    const rowH = Math.max(24, wrapped.lines.length * 18 + 6);
    y += rowH + 6;
  }

  return { svg: parts.join(''), nextY: y + 4 };
}

/** 计算等比分配后的整数列宽（保证 `sum(widths) === totalWidth` 且无窄列浪费）。 */
function allocateProportionalWidths(weights: readonly number[], totalWidth: number, minWidth: number): number[] {
  const n = weights.length;
  if (n === 0) return [];
  if (n === 1) return [totalWidth];
  const clampedMin = Math.min(minWidth, Math.floor(totalWidth / n));
  const sumW = weights.reduce((a, b) => a + Math.max(1, b), 0);
  const raw = weights.map((w) => Math.max(clampedMin, Math.round((Math.max(1, w) / sumW) * totalWidth)));
  let diff = totalWidth - raw.reduce((a, b) => a + b, 0);
  // 从最宽列做差额归一，保证总宽精确等于 totalWidth
  while (diff !== 0) {
    let targetIdx = 0;
    for (let i = 1; i < raw.length; i++) {
      if (diff > 0 ? raw[i]! < raw[targetIdx]! : raw[i]! > raw[targetIdx]!) {
        targetIdx = i;
      }
    }
    raw[targetIdx] = raw[targetIdx]! + (diff > 0 ? 1 : -1);
    diff += diff > 0 ? -1 : 1;
  }
  return raw;
}

function formatSupportStripText(sr: BattleSupportRoleItem): string {
  if (sr.roleKey === 'auditor' && sr.detail) {
    return `${sr.detail}: ${sr.modelName}`;
  }
  return `${sr.roleLabel}: ${sr.modelName}`;
}

/** 生成赛马结果战报的完整自包含纯矢量 SVG。 */
export function renderRaceBattleReportSvg(
  model: RaceBattleReportModel,
  options: RenderBattleReportSvgOptions,
): RenderedBattleReportSvg {
  const theme = BATTLE_REPORT_THEMES[options.theme] ?? BATTLE_REPORT_THEMES['editorial-light'];
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const isPoster = options.layout === 'poster';
  const m = options.measure;
  const prefix = sanitizeIdPrefix(options.idPrefix ?? model.raceId);

  const defs: string[] = [];
  const body: string[] = [];
  let uidSeq = 0;
  const nextUid = (): string => `${prefix}-u${++uidSeq}`;

  let y = OUTER_PAD + 30;

  // ==================== Zone 1: Header & Verdict ====================
  const modePill = pillSvg({
    x: CONTENT_X,
    y,
    text: model.modeLabel,
    fg: theme.accent,
    bg: theme.accentSoft,
    border: theme.accentBorder,
    fontSize: 11,
    fontWeight: 600,
    height: 24,
    padX: 10,
    measureFn: m,
  });
  body.push(modePill.svg);

  if (model.dateLabel) {
    body.push(
      `<text x="${CONTENT_X + modePill.width + 12}" y="${y + 16}" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(model.dateLabel)}</text>`,
    );
  }

  const verdictTone = theme.tones[model.verdict.tone];
  const verdictTextW = measure(model.verdict.label, 11.5, 700, false, m);
  const verdictW = Math.ceil(20 + 13 + 5 + verdictTextW);
  const vx = CONTENT_X + CONTENT_W - verdictW;
  const vIcon = renderMiniIconSvg(model.verdict.icon, vx + 9, y + 5.5, 13, verdictTone.fg);
  const verdictPill = pillSvg({
    x: vx,
    y,
    text: model.verdict.label,
    fg: verdictTone.fg,
    bg: verdictTone.bg,
    border: verdictTone.border,
    fontSize: 11.5,
    fontWeight: 700,
    height: 24,
    padX: 10,
    iconSvg: vIcon,
    iconSize: 13,
    iconGap: 5,
    measureFn: m,
  });
  body.push(verdictPill.svg);

  const dateEndX = model.dateLabel
    ? CONTENT_X + modePill.width + 12 + measure(model.dateLabel, 11.5, 500, true, m)
    : CONTENT_X + modePill.width;

  if (model.featureTag) {
    const ftTone = theme.tones[model.featureTag.tone];
    const ftW = Math.ceil(18 + measure(model.featureTag.label, 11, 600, false, m));
    const fx = vx - ftW - 8;
    if (fx > dateEndX + 12) {
      const ftPill = pillSvg({
        x: fx,
        y,
        text: model.featureTag.label,
        fg: ftTone.fg,
        bg: ftTone.bg,
        border: ftTone.border,
        fontSize: 11,
        fontWeight: 600,
        height: 24,
        padX: 9,
        measureFn: m,
      });
      body.push(ftPill.svg);
    }
  }

  y += 40;

  // 主标题（最多 2 行，宽松杂志感行高）
  const titleWrap = wrapSvgText(model.title, CONTENT_W, 21, {
    maxLines: 2,
    fontWeight: 700,
    measure: m,
  });
  titleWrap.lines.forEach((line, idx) => {
    body.push(
      `<text x="${CONTENT_X}" y="${y + 18 + idx * 29}" font-family="${SVG_FONT_SANS}" font-size="21" font-weight="700" letter-spacing="-0.2" fill="${theme.ink}">${escapeXmlSafe(line)}</text>`,
    );
  });
  y += titleWrap.lines.length * 29 + 4;

  if (model.adoptSummary) {
    const adoptFit = fitSvgLine(model.adoptSummary, CONTENT_W, 12.5, { measure: m });
    body.push(
      `<text x="${CONTENT_X}" y="${y + 13}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(adoptFit)}</text>`,
    );
    y += 22;
  }

  y += 14;

  // ==================== Zone 2: Lineup ====================
  if (model.racers.length > 0) {
    const count = model.racers.length;
    const isThree = count >= 3;
    const gap = isThree ? 16 : 18;
    const baseW = Math.floor((CONTENT_W - gap * (count - 1)) / count);
    const cardH = 104;

    const cardRects: Array<{ x: number; w: number }> = [];
    let cxAcc = CONTENT_X;
    for (let i = 0; i < count; i++) {
      const w = i === count - 1 ? CONTENT_X + CONTENT_W - cxAcc : baseW;
      cardRects.push({ x: cxAcc, w });
      cxAcc += w + gap;
    }

    model.racers.forEach((racer, idx) => {
      const rect = cardRects[idx]!;
      body.push(
        renderRacerCard(
          racer,
          rect.x,
          y,
          rect.w,
          cardH,
          isThree,
          theme,
          S.racerPrefix,
          nextUid(),
          defs,
          m,
        ),
      );
    });

    // 卡片间精巧 VS 圆徽（3 选手下适度收紧半径并抬高至头部槽位中线，零侵入模型名与思考档）
    const vsRadius = isThree ? 10.5 : 13;
    const vsFontSize = isThree ? 8.5 : 9.5;
    const vsCy = isThree ? y + 29 : y + cardH / 2;
    for (let i = 0; i < count - 1; i++) {
      const leftRect = cardRects[i]!;
      const cx = leftRect.x + leftRect.w + gap / 2;
      body.push(
        `<circle cx="${cx.toFixed(1)}" cy="${vsCy.toFixed(1)}" r="${vsRadius}" fill="${theme.cardBg}" stroke="${theme.accentBorder}" stroke-width="1.2"/>`,
      );
      body.push(
        `<text x="${cx.toFixed(1)}" y="${(vsCy + vsFontSize * 0.36).toFixed(1)}" text-anchor="middle" font-family="${SVG_FONT_MONO}" font-size="${vsFontSize}" font-weight="700" fill="${theme.accent}">VS</text>`,
      );
    }

    y += cardH + 12;
  }

  // 职能条（build_audit / audit_repair 渲染为主阵容网格卡；full / plan_only 渲染为紧凑职能条）
  if (model.supportRoles.length > 0) {
    const isPrimaryCast = model.racers.length === 0;
    if (isPrimaryCast) {
      const cols = Math.min(2, model.supportRoles.length);
      const gap = 14;
      const colW = Math.floor((CONTENT_W - gap * (cols - 1)) / cols);
      const rowH = 68;
      model.supportRoles.forEach((sr, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const sx = CONTENT_X + col * (colW + gap);
        const w = col === cols - 1 ? CONTENT_X + CONTENT_W - sx : colW;
        const sy = y + row * (rowH + 10);
        body.push(
          `<rect x="${sx}" y="${sy}" width="${w}" height="${rowH}" rx="12" fill="${theme.surface}" stroke="${theme.border}" stroke-width="1"/>`,
        );
        // 垂直居中 28×28 图标槽（(68 - 28) / 2 = 20）
        body.push(
          `<rect x="${sx + 14}" y="${sy + 20}" width="28" height="28" rx="7" fill="${theme.cardBg}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
        );
        const g = renderEngineGlyphSvg(sr.engine, sx + 20, sy + 26, 16, theme, nextUid());
        if (g.defs) defs.push(g.defs);
        body.push(g.body);
        const roleTag = sr.detail ? `${sr.roleLabel} · ${sr.detail}` : sr.roleLabel;
        body.push(
          `<text x="${sx + 52}" y="${sy + 28}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(roleTag, w - 66, 11, { measure: m }))}</text>`,
        );
        const modelText = sr.effort ? `${sr.modelName} · ${sr.effort}` : sr.modelName;
        body.push(
          `<text x="${sx + 52}" y="${sy + 48}" font-family="${SVG_FONT_SANS}" font-size="13.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(modelText, w - 66, 13.5, { fontWeight: 700, measure: m }))}</text>`,
        );
      });
      const rowsCount = Math.ceil(model.supportRoles.length / cols);
      y += rowsCount * rowH + (rowsCount - 1) * 10 + 18;
    } else {
      // 超出 3 项（如含初审 + 裁判 + 执行 + 多路审计）自动拆为最多两行，每行按文案宽度比例分配空间
      const maxPerRow = 3;
      const stripRows: BattleSupportRoleItem[][] = [];
      for (let i = 0; i < model.supportRoles.length; i += maxPerRow) {
        stripRows.push(model.supportRoles.slice(i, i + maxPerRow));
      }
      const stripH = 34;
      stripRows.forEach((rowItems, rowIdx) => {
        const ry = y + rowIdx * (stripH + 6);
        body.push(
          `<rect x="${CONTENT_X}" y="${ry}" width="${CONTENT_W}" height="${stripH}" rx="10" fill="${theme.surface}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
        );
        const texts = rowItems.map(formatSupportStripText);
        const weights = texts.map((txt) => Math.max(100, measure(txt, 11.5, 500, false, m) + 42));
        const colWidths = allocateProportionalWidths(weights, CONTENT_W, 140);
        let accX = CONTENT_X;
        rowItems.forEach((sr, idx) => {
          const cw = colWidths[idx]!;
          if (idx > 0) {
            body.push(
              `<line x1="${accX}" y1="${ry + 8}" x2="${accX}" y2="${ry + stripH - 8}" stroke="${theme.border}" stroke-width="1"/>`,
            );
          }
          const sx = accX + 12;
          const g = renderEngineGlyphSvg(sr.engine, sx, ry + 10, 14, theme, nextUid());
          if (g.defs) defs.push(g.defs);
          body.push(g.body);
          const fit = fitSvgLine(texts[idx]!, Math.max(40, cw - 36), 11.5, { measure: m });
          body.push(
            `<text x="${sx + 19}" y="${ry + 21}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fit)}</text>`,
          );
          accX += cw;
        });
      });
      y += stripRows.length * stripH + (stripRows.length - 1) * 6 + 18;
    }
  }

  // ==================== Zone 3: Design Provenance Bar ====================
  if (model.provenance && model.provenance.totalPoints > 0) {
    const prov = model.provenance;
    body.push(
      `<text x="${CONTENT_X}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(S.provenanceTitle)}</text>`,
    );
    const subCount = S.provenanceCount(prov.totalPoints);
    body.push(
      `<text x="${CONTENT_X + CONTENT_W}" y="${y + 12}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(subCount)}</text>`,
    );
    y += 22;

    const barH = 11;
    const clipId = `prov-clip-${nextUid()}`;
    defs.push(
      `<clipPath id="${clipId}"><rect x="${CONTENT_X}" y="${y}" width="${CONTENT_W}" height="${barH}" rx="5.5"/></clipPath>`,
    );
    const segGap = 2;
    const usableW = CONTENT_W - segGap * Math.max(0, prov.segments.length - 1);
    const segWidths = allocateProportionalWidths(
      prov.segments.map((s) => Math.max(1, s.pct)),
      usableW,
      10,
    );
    let sx = CONTENT_X;
    const segRects: string[] = [];
    prov.segments.forEach((seg, idx) => {
      const sw = segWidths[idx]!;
      segRects.push(
        `<rect x="${sx}" y="${y}" width="${sw}" height="${barH}" fill="${theme.provenanceColors[seg.source]}"/>`,
      );
      sx += sw + segGap;
    });
    body.push(`<g clip-path="url(#${clipId})">${segRects.join('')}</g>`);
    y += barH + 10;

    // 图例行
    let lx = CONTENT_X;
    for (const seg of prov.segments) {
      const color = theme.provenanceColors[seg.source];
      const lbl = `${S.provenanceSource[seg.source]} ${seg.pct}%`;
      const lw = Math.ceil(14 + measure(lbl, 11.5, 500, false, m));
      if (lx + lw > CONTENT_X + CONTENT_W) {
        lx = CONTENT_X;
        y += 18;
      }
      body.push(`<circle cx="${lx + 4}" cy="${y + 6}" r="4" fill="${color}"/>`);
      body.push(
        `<text x="${lx + 13}" y="${y + 10}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(lbl)}</text>`,
      );
      lx += lw + 14;
    }
    y += 24;

    // 完整长图展开设计溯源清单（最多 6 条，超出显式附尾行说明）
    if (isPoster && prov.rows.length > 0) {
      const rowsToShow = prov.rows.slice(0, 6);
      const hiddenRows = prov.rows.length - rowsToShow.length;
      const rowHeight = 28;
      const footerNoteH = hiddenRows > 0 ? 24 : 0;
      const boxH = 12 + rowsToShow.length * rowHeight + footerNoteH;
      body.push(
        `<rect x="${CONTENT_X}" y="${y}" width="${CONTENT_W}" height="${boxH}" rx="12" fill="${theme.surface}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
      );
      const srcColX = CONTENT_X + 296;
      const noteColX = CONTENT_X + 392;
      rowsToShow.forEach((row, idx) => {
        const rowTop = y + 6 + idx * rowHeight;
        const textY = rowTop + 18;
        if (idx > 0) {
          body.push(
            `<line x1="${CONTENT_X + 14}" y1="${rowTop}" x2="${CONTENT_X + CONTENT_W - 14}" y2="${rowTop}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
          );
        }
        const dotColor = theme.provenanceColors[row.source];
        const textColor = theme.provenanceTextColors[row.source];
        const srcLbl = fitSvgLine(S.provenanceSource[row.source], noteColX - srcColX - 10, 11, {
          fontWeight: 600,
          measure: m,
        });
        body.push(`<circle cx="${CONTENT_X + 20}" cy="${rowTop + 14}" r="3.5" fill="${dotColor}"/>`);
        body.push(
          `<text x="${CONTENT_X + 30}" y="${textY}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(row.point, srcColX - CONTENT_X - 42, 11.5, { fontWeight: 600, measure: m }))}</text>`,
        );
        body.push(
          `<text x="${srcColX}" y="${textY}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="600" fill="${textColor}">${escapeXmlSafe(srcLbl)}</text>`,
        );
        if (row.note) {
          body.push(
            `<text x="${noteColX}" y="${textY}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(row.note, CONTENT_X + CONTENT_W - noteColX - 14, 11, { measure: m }))}</text>`,
          );
        }
      });
      if (hiddenRows > 0) {
        const moreTop = y + 6 + rowsToShow.length * rowHeight;
        body.push(
          `<line x1="${CONTENT_X + 14}" y1="${moreTop}" x2="${CONTENT_X + CONTENT_W - 14}" y2="${moreTop}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
        );
        body.push(
          `<text x="${CONTENT_X + 18}" y="${moreTop + 16}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(S.provenanceMore(hiddenRows))}</text>`,
        );
      }
      y += boxH + 18;
    }
  }

  // ==================== Zone 4A: Key Critiques & Decisions ====================
  const maxHighlights = isPoster ? 6 : 3;
  // 完整长图下方审计区会直接展开审计条目，高亮区自动去重避免同条刷两次
  const posterShowsAuditBullets = isPoster && model.audit.ran && !model.audit.issuesHiddenByPrivacy && model.audit.topIssues.length > 0;
  const candidateHighlights = posterShowsAuditBullets
    ? model.visibleHighlights.filter((h) => h.kind !== 'audit')
    : model.visibleHighlights;
  const highlightsToRender = candidateHighlights.slice(0, maxHighlights);
  if (highlightsToRender.length > 0) {
    const hl = renderHighlightsBlock(highlightsToRender, y + 12, S.highlightsTitle, theme, m);
    body.push(hl.svg);
    y = hl.nextY + 8;
  }

  // ==================== Zone 4B: Independent Audit & Repair Loop ====================
  if (model.audit.ran) {
    body.push(renderMiniIconSvg('shield', CONTENT_X, y + 1, 13, theme.accent));
    body.push(
      `<text x="${CONTENT_X + 19}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(S.auditSectionTitle)}</text>`,
    );

    const titleEndX = CONTENT_X + 19 + measure(S.auditSectionTitle, 12.5, 700, false, m) + 14;
    if (model.audit.votes.length > 0) {
      const votePills = model.audit.votes.map((v) => {
        const vTone =
          v.status === 'pass'
            ? theme.tones.ok
            : v.status === 'fault'
              ? theme.tones.warn
              : theme.tones.err;
        const statusStr =
          v.status === 'pass'
            ? S.auditPass
            : v.status === 'fault'
              ? S.auditFault
              : v.issueCountText
                ? S.auditFailCount(v.issueCountText)
                : S.auditFailPlain;
        const safeLabel = fitSvgLine(v.label, 120, 10.5, { fontWeight: 600, measure: m });
        const txt = `${safeLabel} · ${statusStr}`;
        const width = Math.ceil(16 + measure(txt, 10.5, 600, false, m));
        return { txt, width, tone: vTone };
      });

      const totalVotesW = votePills.reduce((sum, p) => sum + p.width, 0) + Math.max(0, votePills.length - 1) * 6;
      const fitsInline = CONTENT_X + CONTENT_W - totalVotesW >= titleEndX;

      if (fitsInline) {
        let vxCur = CONTENT_X + CONTENT_W - totalVotesW;
        for (const vp of votePills) {
          const p = pillSvg({
            x: vxCur,
            y: y - 3,
            text: vp.txt,
            fg: vp.tone.fg,
            bg: vp.tone.bg,
            border: vp.tone.border,
            fontSize: 10.5,
            fontWeight: 600,
            height: 21,
            padX: 8,
            measureFn: m,
          });
          body.push(p.svg);
          vxCur += vp.width + 6;
        }
        y += 24;
      } else {
        // 英文长标题或 3 路专家票数过宽时：完整换行在标题下方，绝不重叠也不静默丢票
        y += 22;
        let vxCur = CONTENT_X;
        for (const vp of votePills) {
          if (vxCur > CONTENT_X && vxCur + vp.width > CONTENT_X + CONTENT_W) {
            vxCur = CONTENT_X;
            y += 25;
          }
          const p = pillSvg({
            x: vxCur,
            y,
            text: vp.txt,
            fg: vp.tone.fg,
            bg: vp.tone.bg,
            border: vp.tone.border,
            fontSize: 10.5,
            fontWeight: 600,
            height: 21,
            padX: 8,
            measureFn: m,
          });
          body.push(p.svg);
          vxCur += vp.width + 6;
        }
        y += 29;
      }
    } else {
      y += 24;
    }

    if (model.audit.timeline.length > 0) {
      const steps = model.audit.timeline;
      const arrowW = 18;
      const stepBaseW = Math.floor((CONTENT_W - arrowW * (steps.length - 1)) / steps.length);
      const stepH = 44;
      let sxAcc = CONTENT_X;
      steps.forEach((st, idx) => {
        const sw = idx === steps.length - 1 ? CONTENT_X + CONTENT_W - sxAcc : stepBaseW;
        const stTone = theme.tones[st.tone];
        body.push(
          `<rect x="${sxAcc}" y="${y}" width="${sw}" height="${stepH}" rx="10" fill="${stTone.bg}" stroke="${stTone.border}" stroke-width="1"/>`,
        );
        body.push(
          `<text x="${(sxAcc + sw / 2).toFixed(1)}" y="${y + (st.sublabel ? 18 : 26)}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${stTone.fg}">${escapeXmlSafe(fitSvgLine(st.label, sw - 14, 11.5, { fontWeight: 600, measure: m }))}</text>`,
        );
        if (st.sublabel) {
          body.push(
            `<text x="${(sxAcc + sw / 2).toFixed(1)}" y="${y + 34}" text-anchor="middle" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(fitSvgLine(st.sublabel, sw - 14, 10.5, { measure: m }))}</text>`,
          );
        }
        if (idx < steps.length - 1) {
          body.push(renderMiniIconSvg('arrow', sxAcc + sw + 3, y + 16, 12, theme.inkMuted));
        }
        sxAcc += sw + arrowW;
      });
      y += stepH + 10;
    }

    if (model.audit.issuesHiddenByPrivacy) {
      const countText = model.audit.totalCaughtIssuesTruncated
        ? `${model.audit.totalCaughtIssues}+`
        : model.audit.totalCaughtIssues;
      const note = S.auditPrivacyMasked(countText);
      body.push(
        `<text x="${CONTENT_X}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(note)}</text>`,
      );
      y += 22;
    } else if (isPoster && model.audit.topIssues.length > 0) {
      for (const issue of model.audit.topIssues) {
        const wrapped = wrapSvgText(issue, CONTENT_W - 18, 12, { maxLines: 2, measure: m });
        body.push(`<circle cx="${CONTENT_X + 5}" cy="${y + 10}" r="2.5" fill="${theme.tones.warn.fg}"/>`);
        wrapped.lines.forEach((line, idx) => {
          body.push(
            `<text x="${CONTENT_X + 16}" y="${y + 14 + idx * 17}" font-family="${SVG_FONT_SANS}" font-size="12" font-weight="400" fill="${theme.inkSoft}">${escapeXmlSafe(line)}</text>`,
          );
        });
        y += wrapped.lines.length * 17 + 6;
      }
    }

    y += 10;
  }

  // ==================== Zone 5: Telemetry KPI Strip ====================
  const kpiCards: Array<{
    label: string;
    value: string;
    sub: string;
    subMono: boolean;
    accent?: boolean;
  }> = [
    {
      label: S.kpiDuration,
      value: model.telemetry.totalDurationText,
      sub: S.kpiDurationSub,
      subMono: false,
    },
    {
      label: S.kpiTokens,
      value: model.telemetry.totalTokensText,
      sub: model.telemetry.tokenBreakdownText,
      subMono: true,
    },
  ];
  if (!model.telemetry.costHidden) {
    kpiCards.push({
      label: S.kpiCost,
      value: model.telemetry.totalCostText,
      sub: model.telemetry.secondaryCostText ?? '—',
      subMono: Boolean(model.telemetry.secondaryCostText?.startsWith('≈')),
      accent: true,
    });
  }
  kpiCards.push({
    label: S.kpiOutcome,
    value: model.telemetry.outcomeMetricValue,
    sub: model.telemetry.outcomeMetricSub,
    subMono: false,
  });

  const kpiGap = 12;
  const kpiBaseW = Math.floor((CONTENT_W - kpiGap * (kpiCards.length - 1)) / kpiCards.length);
  const kpiH = 74;
  let kxAcc = CONTENT_X;

  kpiCards.forEach((kpi, idx) => {
    const kw = idx === kpiCards.length - 1 ? CONTENT_X + CONTENT_W - kxAcc : kpiBaseW;
    const fill = kpi.accent ? theme.accentSoft : theme.surface;
    const stroke = kpi.accent ? theme.accentBorder : theme.borderSoft;
    body.push(
      `<rect x="${kxAcc}" y="${y}" width="${kw}" height="${kpiH}" rx="12" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`,
    );
    body.push(
      `<text x="${kxAcc + 13}" y="${y + 21}" font-family="${SVG_FONT_SANS}" font-size="11" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(kpi.label)}</text>`,
    );
    body.push(
      `<text x="${kxAcc + 13}" y="${y + 45}" font-family="${SVG_FONT_MONO}" font-size="17.5" font-weight="700" fill="${kpi.accent ? theme.accent : theme.ink}">${escapeXmlSafe(fitSvgLine(kpi.value, kw - 26, 17.5, { fontWeight: 700, mono: true, measure: m }))}</text>`,
    );
    const subSize = kpi.subMono ? 10 : 10.5;
    body.push(
      `<text x="${kxAcc + 13}" y="${y + 63}" font-family="${kpi.subMono ? SVG_FONT_MONO : SVG_FONT_SANS}" font-size="${subSize}" font-weight="400" fill="${theme.inkMuted}">${escapeXmlSafe(fitSvgLine(kpi.sub, kw - 24, subSize, { mono: kpi.subMono, measure: m }))}</text>`,
    );
    kxAcc += kw + kpiGap;
  });
  y += kpiH + 16;

  // ==================== Zone 5B (Poster only): Stage-by-Stage Ledger ====================
  if (isPoster && model.telemetry.stages.length > 0) {
    body.push(
      `<text x="${CONTENT_X}" y="${y + 12}" font-family="${SVG_FONT_SANS}" font-size="12.5" font-weight="700" fill="${theme.ink}">${escapeXmlSafe(S.stageTableTitle)}</text>`,
    );
    y += 22;

    const stages = model.telemetry.stages;
    const headerH = 26;
    const rowH = 28;
    const tableH = headerH + stages.length * rowH + 8;
    body.push(
      `<rect x="${CONTENT_X}" y="${y}" width="${CONTENT_W}" height="${tableH}" rx="12" fill="${theme.surface}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
    );

    const colStageX = CONTENT_X + 14;
    const colBarX = CONTENT_X + 136;
    const colBarW = model.telemetry.costHidden ? 236 : 186;
    const colTimeX = model.telemetry.costHidden ? CONTENT_X + 502 : CONTENT_X + 422;
    const colInX = model.telemetry.costHidden ? CONTENT_X + 628 : CONTENT_X + 538;
    const colOutX = model.telemetry.costHidden ? CONTENT_X + CONTENT_W - 14 : CONTENT_X + 638;
    const colCostX = CONTENT_X + CONTENT_W - 14;

    const hy = y + 18;
    body.push(
      `<text x="${colStageX}" y="${hy}" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.colStage)}</text>`,
    );
    body.push(
      `<text x="${colTimeX}" y="${hy}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.colTime)}</text>`,
    );
    body.push(
      `<text x="${colInX}" y="${hy}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.colInput)}</text>`,
    );
    body.push(
      `<text x="${colOutX}" y="${hy}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.colOutput)}</text>`,
    );
    if (!model.telemetry.costHidden) {
      body.push(
        `<text x="${colCostX}" y="${hy}" text-anchor="end" font-family="${SVG_FONT_SANS}" font-size="10.5" font-weight="600" fill="${theme.inkMuted}">${escapeXmlSafe(S.colCost)}</text>`,
      );
    }

    stages.forEach((st, idx) => {
      const ry = y + headerH + idx * rowH;
      body.push(
        `<line x1="${CONTENT_X + 12}" y1="${ry}" x2="${CONTENT_X + CONTENT_W - 12}" y2="${ry}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
      );
      const ty = ry + 19;
      body.push(
        `<text x="${colStageX}" y="${ty}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(fitSvgLine(st.label, colBarX - colStageX - 10, 11.5, { fontWeight: 600, measure: m }))}</text>`,
      );
      body.push(
        `<rect x="${colBarX}" y="${ry + 11}" width="${colBarW}" height="6" rx="3" fill="${theme.barTrack}"/>`,
      );
      if (st.sharePct > 0) {
        const fillW = Math.max(6, Math.round((st.sharePct / 100) * colBarW));
        body.push(
          `<rect x="${colBarX}" y="${ry + 11}" width="${fillW}" height="6" rx="3" fill="${theme.accent}" opacity="0.82"/>`,
        );
      }
      body.push(
        `<text x="${colTimeX}" y="${ty}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(st.durationText)}</text>`,
      );
      body.push(
        `<text x="${colInX}" y="${ty}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(st.inputTokensText)}</text>`,
      );
      body.push(
        `<text x="${colOutX}" y="${ty}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="500" fill="${theme.inkSoft}">${escapeXmlSafe(st.outputTokensText)}</text>`,
      );
      if (!model.telemetry.costHidden) {
        body.push(
          `<text x="${colCostX}" y="${ty}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11.5" font-weight="600" fill="${theme.ink}">${escapeXmlSafe(st.costText)}</text>`,
        );
      }
    });

    y += tableH + 16;
  }

  // ==================== Zone 6: Subtle Brand Signature Footer ====================
  const hasQr = Boolean(options.qrMatrix && options.qrMatrix.size > 0);
  const footerTop = y + 4;
  body.push(
    `<line x1="${CONTENT_X}" y1="${footerTop}" x2="${CONTENT_X + CONTENT_W}" y2="${footerTop}" stroke="${theme.borderSoft}" stroke-width="1"/>`,
  );

  const qrSize = hasQr ? 66 : 0;
  const footerMidY = footerTop + (hasQr ? 47 : 27);

  body.push(renderBrandMarkSvg(CONTENT_X, footerMidY - 11, 22, theme.accent));
  const brandWordX = CONTENT_X + 27;
  const brandWordW = measure('CyberSlots', 13, 700, false, m) + 3;
  body.push(
    `<text x="${brandWordX}" y="${footerMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="13" font-weight="700" letter-spacing="0.2" fill="${theme.ink}">CyberSlots</text>`,
  );

  const repoRightX = hasQr ? CONTENT_X + CONTENT_W - qrSize - 14 : CONTENT_X + CONTENT_W;
  const repoW = measure(CYBERSLOTS_REPO_LABEL, 11, 500, true, m);
  const repoLeftX = repoRightX - repoW;
  const taglineX = brandWordX + brandWordW + 8;
  const taglineBudget = repoLeftX - taglineX - 16;
  if (taglineBudget >= 64) {
    const taglineText = fitSvgLine(`· ${S.footerTagline}`, taglineBudget, 11.5, { measure: m });
    body.push(
      `<text x="${taglineX.toFixed(1)}" y="${footerMidY + 4}" font-family="${SVG_FONT_SANS}" font-size="11.5" font-weight="500" fill="${theme.inkMuted}">${escapeXmlSafe(taglineText)}</text>`,
    );
  }

  body.push(
    `<text x="${repoRightX}" y="${footerMidY + 4}" text-anchor="end" font-family="${SVG_FONT_MONO}" font-size="11" font-weight="500" fill="${theme.inkMuted}">${CYBERSLOTS_REPO_LABEL}</text>`,
  );

  if (hasQr && options.qrMatrix) {
    body.push(
      renderQrMatrixSvg(
        options.qrMatrix,
        CONTENT_X + CONTENT_W - qrSize,
        footerTop + 14,
        qrSize,
        theme.qrFg,
        theme.qrBg,
        theme.qrBorder,
      ),
    );
  }

  // 底部呼吸留白对称（与卡片顶/左右留白均衡）
  const cardBottom = footerTop + (hasQr ? 96 : 54);
  const cardH = cardBottom - OUTER_PAD;
  const totalH = cardBottom + OUTER_PAD;

  const dotId = `${prefix}-bg-dots`;
  const shadowId = `${prefix}-card-shadow`;
  const accentGradId = `${prefix}-top-accent`;
  const cardClipId = `${prefix}-card-clip`;

  const preambleDefs = [
    `<pattern id="${dotId}" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="0.9" fill="${theme.outerDot}" opacity="0.65"/></pattern>`,
    `<filter id="${shadowId}" x="-8%" y="-8%" width="116%" height="124%"><feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="${theme.cardShadow}"/></filter>`,
    `<linearGradient id="${accentGradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${theme.topAccentStart}"/><stop offset="100%" stop-color="${theme.topAccentEnd}"/></linearGradient>`,
    `<clipPath id="${cardClipId}"><rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="20"/></clipPath>`,
    ...defs,
  ].join('');

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${totalH}" viewBox="0 0 ${CANVAS_W} ${totalH}">`,
    `<defs>${preambleDefs}</defs>`,
    `<rect width="${CANVAS_W}" height="${totalH}" fill="${theme.outerBg}"/>`,
    `<rect width="${CANVAS_W}" height="${totalH}" fill="url(#${dotId})"/>`,
    `<rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="${cardH}" rx="20" fill="${theme.cardBg}" stroke="${theme.cardBorder}" stroke-width="1" filter="url(#${shadowId})"/>`,
    `<g clip-path="url(#${cardClipId})"><rect x="${CARD_X}" y="${OUTER_PAD}" width="${CARD_W}" height="3.5" fill="url(#${accentGradId})"/></g>`,
    body.join(''),
    '</svg>',
  ].join('');

  return {
    svg,
    width: CANVAS_W,
    height: totalH,
  };
}
