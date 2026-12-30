/**
 * raceBattleReportTheme — 赛马战报的三套克制现代视觉皮肤与纯矢量 SVG 图标原语（零平台依赖）。
 *
 * 设计语言：Apple 现代极简、克制留白、无多余装饰横条与点阵底纹。
 * 对比度纪律：
 *  - 全三套皮肤主墨、次墨、弱化墨（`inkMuted`）与强调色在各自底色上均达到 WCAG AA ≥ 4.5:1；
 *  - 二维码在浅色与深色皮肤下**一律**采用深色码点 + 浅色静区底框，确保微信及严苛扫码器 100% 可扫；
 *  - 引擎图标复用 `@shared/engineGlyphs` 且由 `Record<EngineId, ...>` 完备映射，零字面量比较。
 */

import {
  ACP_FALLBACK_GLYPH_PATH,
  ACP_FALLBACK_GLYPH_VIEWBOX,
  AGY_ARCH_PATH,
  AGY_STOPS,
  ENGINE_GLYPH_PATHS,
  METAL_STOPS,
  OMP_STOPS,
  PI_MARK_PATHS,
  PI_MARK_VIEWBOX,
  engineGlyphInkTransform,
  type EngineGlyphId,
} from './engineGlyphs';
import type { BattleReportThemeId, BattleVerdictTone } from './raceBattleReport';
import { starPath } from './starGlyphs';
import { coerceEngineId, type EngineId } from './types';

export interface BattleToneStyle {
  fg: string;
  bg: string;
  border: string;
}

export interface BattleReportThemePalette {
  id: BattleReportThemeId;
  isDark: boolean;
  outerBg: string;
  cardBg: string;
  cardBorder: string;
  cardShadow: string;
  podiumP1Bg: string;
  podiumP1Border: string;
  podiumPeerBg: string;
  podiumPeerBorder: string;
  surface: string;
  border: string;
  borderSoft: string;
  ink: string;
  inkSoft: string;
  inkMuted: string;
  accent: string;
  accentSoft: string;
  accentBorder: string;
  claudeColor: string;
  tones: Record<BattleVerdictTone, BattleToneStyle>;
  qrFg: string;
  qrBg: string;
  qrBorder: string;
}

/** 浅色白底上的高对比度金属灰渐变（视觉重量与 dsh/omp 图标均衡）。 */
const LIGHT_METAL_STOPS: ReadonlyArray<[string, string]> = [
  ['0%', '#666E7C'],
  ['48%', '#525967'],
  ['62%', '#484F5C'],
  ['100%', '#5D6573'],
];

export const BATTLE_REPORT_THEMES: Readonly<Record<BattleReportThemeId, BattleReportThemePalette>> = {
  'editorial-light': {
    id: 'editorial-light',
    isDark: false,
    outerBg: '#F4F3EF',
    cardBg: '#FFFFFF',
    cardBorder: '#E7E5DF',
    cardShadow: 'rgba(18, 18, 16, 0.045)',
    podiumP1Bg: '#FAF7F1',
    podiumP1Border: '#DECBA4',
    podiumPeerBg: '#F7F6F3',
    podiumPeerBorder: '#ECEAE4',
    surface: '#F7F6F3',
    border: '#E5E2DC',
    borderSoft: '#ECEAE4',
    ink: '#1D1D1F',
    inkSoft: '#4A4A4F',
    inkMuted: '#6E6E73',
    accent: '#7D5E24',
    accentSoft: '#F6F0E2',
    accentBorder: '#DECBA4',
    claudeColor: '#C4532B',
    tones: {
      ok: { fg: '#1A6B40', bg: '#EDF7F1', border: '#C7E5D3' },
      accent: { fg: '#7D5E24', bg: '#F6F0E2', border: '#DECBA4' },
      warn: { fg: '#9A4D09', bg: '#FDF5E9', border: '#EED2A5' },
      err: { fg: '#B4322B', bg: '#FDF1F0', border: '#F0C7C4' },
      neutral: { fg: '#4A4A4F', bg: '#F2F1EE', border: '#E2E0DA' },
    },
    qrFg: '#1D1D1F',
    qrBg: '#FFFFFF',
    qrBorder: '#DDDAD2',
  },
  'pure-studio': {
    id: 'pure-studio',
    isDark: false,
    outerBg: '#F2F2F7',
    cardBg: '#FFFFFF',
    cardBorder: '#E5E5EA',
    cardShadow: 'rgba(0, 0, 0, 0.04)',
    podiumP1Bg: '#F4F8FF',
    podiumP1Border: '#BFD7F5',
    podiumPeerBg: '#F7F7FA',
    podiumPeerBorder: '#E8E8ED',
    surface: '#F7F7FA',
    border: '#E5E5EA',
    borderSoft: '#ECECF1',
    ink: '#1D1D1F',
    inkSoft: '#48484A',
    inkMuted: '#6E6E73',
    accent: '#0066CC',
    accentSoft: '#EDF4FC',
    accentBorder: '#BFD7F5',
    claudeColor: '#C4552D',
    tones: {
      ok: { fg: '#166A3E', bg: '#EDF8F1', border: '#C4E4D1' },
      accent: { fg: '#0066CC', bg: '#EDF4FC', border: '#BFD7F5' },
      warn: { fg: '#9A4D09', bg: '#FDF5E8', border: '#F0D2A2' },
      err: { fg: '#B42E24', bg: '#FEF1F0', border: '#F0C5C2' },
      neutral: { fg: '#48484A', bg: '#F2F2F7', border: '#DFDFE5' },
    },
    qrFg: '#1D1D1F',
    qrBg: '#FFFFFF',
    qrBorder: '#DCDBE3',
  },
  'onyx-gold': {
    id: 'onyx-gold',
    isDark: true,
    outerBg: '#0C0C0E',
    cardBg: '#161618',
    cardBorder: '#2C2C2E',
    cardShadow: 'rgba(0, 0, 0, 0.42)',
    podiumP1Bg: '#1F1D19',
    podiumP1Border: '#574B36',
    podiumPeerBg: '#1C1C1F',
    podiumPeerBorder: '#2C2C2F',
    surface: '#1C1C1F',
    border: '#2E2E31',
    borderSoft: '#252528',
    ink: '#F5F5F7',
    inkSoft: '#C7C7CC',
    inkMuted: '#98989D',
    accent: '#D2B47C',
    accentSoft: '#27231B',
    accentBorder: '#574B36',
    claudeColor: '#E1825E',
    tones: {
      ok: { fg: '#6CD08E', bg: '#18281E', border: '#2A4A35' },
      accent: { fg: '#D2B47C', bg: '#27231B', border: '#574B36' },
      warn: { fg: '#E6AE54', bg: '#2A2216', border: '#574321' },
      err: { fg: '#EB7E75', bg: '#2B1B1A', border: '#58302C' },
      neutral: { fg: '#C7C7CC', bg: '#222225', border: '#353539' },
    },
    // 深色主题下 QR 始终保持「深码点 + 亮底静区」（#161618 on #E8E8EC ≈ 14.79:1，兼顾可扫性与柔和质感）
    qrFg: '#161618',
    qrBg: '#E8E8EC',
    qrBorder: '#3A3A40',
  },
};

export const BATTLE_REPORT_THEME_IDS: readonly BattleReportThemeId[] = [
  'editorial-light',
  'pure-studio',
  'onyx-gold',
] as const;

type EngineGlyphSpec =
  | { kind: 'mono'; glyphId: EngineGlyphId; viewBox: string; colorRole: 'ink' | 'claude' }
  | { kind: 'metal'; glyphId: EngineGlyphId; viewBox: string }
  | { kind: 'omp'; glyphId: EngineGlyphId; viewBox: string }
  | { kind: 'pi' }
  | { kind: 'antigravity' }
  | { kind: 'acp' };

/** 全引擎声明式图标规格表（Record<EngineId, ...> 强制完备，零字面量分支）。 */
const ENGINE_GLYPH_SPECS: Readonly<Record<EngineId, EngineGlyphSpec>> = {
  codex: { kind: 'mono', glyphId: 'codex', viewBox: '0 0 24 24', colorRole: 'ink' },
  kimi: { kind: 'mono', glyphId: 'kimi', viewBox: '0 0 24 24', colorRole: 'ink' },
  opencode: { kind: 'metal', glyphId: 'opencode', viewBox: '0 0 24 24' },
  omp: { kind: 'omp', glyphId: 'omp', viewBox: '0 0 24 24' },
  claude: { kind: 'mono', glyphId: 'claude', viewBox: '0 0 24 24', colorRole: 'claude' },
  dsh: { kind: 'mono', glyphId: 'dsh', viewBox: '0 0 50 50', colorRole: 'ink' },
  pi: { kind: 'pi' },
  antigravity: { kind: 'antigravity' },
  acp: { kind: 'acp' },
};

/** 生成内联引擎 SVG 片段（供战报 SVG 嵌入，零外部资源依赖）。 */
export function renderEngineGlyphSvg(
  rawEngine: EngineId | string,
  x: number,
  y: number,
  size: number,
  theme: BattleReportThemePalette,
  uid: string,
): { defs: string; body: string } {
  const rawCoerced = coerceEngineId(rawEngine);
  const engine: EngineId = Object.prototype.hasOwnProperty.call(ENGINE_GLYPH_SPECS, rawCoerced)
    ? rawCoerced
    : 'acp';
  const spec = ENGINE_GLYPH_SPECS[engine];
  const inkTransform = engineGlyphInkTransform(engine);
  const wrap = (inner: string): string =>
    inkTransform ? `<g transform="${inkTransform}">${inner}</g>` : inner;

  switch (spec.kind) {
    case 'antigravity': {
      const gradId = `agy-${uid}`;
      const stops = AGY_STOPS.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('');
      const defs = `<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="2.5" y1="20.5" x2="21.5" y2="3.5">${stops}</linearGradient>`;
      const body = `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24">${wrap(
        `<path d="${AGY_ARCH_PATH}" fill="none" stroke="url(#${gradId})" stroke-width="3" stroke-linecap="round"/>`,
      )}</svg>`;
      return { defs, body };
    }
    case 'omp': {
      const gradId = `omp-${uid}`;
      const stops = OMP_STOPS.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('');
      const defs = `<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="5.25" y1="6" x2="18.75" y2="21">${stops}</linearGradient>`;
      const body = `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${spec.viewBox}">${wrap(
        `<path d="${ENGINE_GLYPH_PATHS[spec.glyphId]}" fill="url(#${gradId})"/>`,
      )}</svg>`;
      return { defs, body };
    }
    case 'metal': {
      const gradId = `metal-${uid}`;
      const metalStops = theme.isDark ? METAL_STOPS : LIGHT_METAL_STOPS;
      const stops = metalStops.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('');
      const defs = `<linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient>`;
      const body = `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${spec.viewBox}">${wrap(
        `<path d="${ENGINE_GLYPH_PATHS[spec.glyphId]}" fill="url(#${gradId})"/>`,
      )}</svg>`;
      return { defs, body };
    }
    case 'pi': {
      const paths = PI_MARK_PATHS.map((p) => `<path d="${p.d}" fill="${p.fill}"/>`).join('');
      return {
        defs: '',
        body: `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${PI_MARK_VIEWBOX}">${wrap(paths)}</svg>`,
      };
    }
    case 'acp': {
      return {
        defs: '',
        body: `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${ACP_FALLBACK_GLYPH_VIEWBOX}">${wrap(
          `<path d="${ACP_FALLBACK_GLYPH_PATH}" fill="${theme.ink}"/>`,
        )}</svg>`,
      };
    }
    case 'mono': {
      const fill = spec.colorRole === 'claude' ? theme.claudeColor : theme.ink;
      return {
        defs: '',
        body: `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${spec.viewBox}">${wrap(
          `<path d="${ENGINE_GLYPH_PATHS[spec.glyphId]}" fill="${fill}"/>`,
        )}</svg>`,
      };
    }
  }
}

/** 生成内联单色着色引擎 SVG 片段（复用 ENGINE_GLYPH_SPECS 与光学缩放真源，供主角光影图标框使用）。 */
export function renderTintedEngineGlyphSvg(
  rawEngine: EngineId | string,
  x: number,
  y: number,
  size: number,
  color: string,
): string {
  const rawCoerced = coerceEngineId(rawEngine);
  const engine: EngineId = Object.prototype.hasOwnProperty.call(ENGINE_GLYPH_SPECS, rawCoerced)
    ? rawCoerced
    : 'acp';
  const spec = ENGINE_GLYPH_SPECS[engine];
  const inkTransform = engineGlyphInkTransform(engine);
  const wrap = (inner: string): string =>
    inkTransform ? `<g transform="${inkTransform}">${inner}</g>` : inner;

  switch (spec.kind) {
    case 'antigravity':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none">${wrap(
        `<path d="${AGY_ARCH_PATH}" fill="none" stroke="${color}" stroke-width="2.8" stroke-linecap="round"/>`,
      )}</svg>`;
    case 'pi':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${PI_MARK_VIEWBOX}">${wrap(
        PI_MARK_PATHS.map((p) => `<path d="${p.d}" fill="${color}"/>`).join(''),
      )}</svg>`;
    case 'acp':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${ACP_FALLBACK_GLYPH_VIEWBOX}">${wrap(
        `<path d="${ACP_FALLBACK_GLYPH_PATH}" fill="${color}"/>`,
      )}</svg>`;
    case 'mono':
    case 'metal':
    case 'omp':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${spec.viewBox}">${wrap(
        `<path d="${ENGINE_GLYPH_PATHS[spec.glyphId]}" fill="${color}"/>`,
      )}</svg>`;
  }
}

/** CyberSlots 品牌老虎机矢量图标（与 `brand.tsx` + `starGlyphs.ts` 几何逐像素同源）。 */
export function renderBrandMarkSvg(x: number, y: number, size: number, color: string): string {
  const stars = [8.6, 10.6, 12.6]
    .map((cx) => `<path d="${starPath(0.7)}" transform="translate(${cx} 9.8)" fill="${color}"/>`)
    .join('');
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 24 24">
    <rect x="5.42" y="6.52" width="10.36" height="11.56" rx="1.8" fill="none" stroke="${color}" stroke-width="1.35"/>
    <rect x="7.4" y="8.3" width="6.4" height="3" rx="0.75" fill="none" stroke="${color}" stroke-width="1.05"/>
    ${stars}
    <line x1="16.2" y1="12.3" x2="18.8" y2="12.3" stroke="${color}" stroke-width="1.35" stroke-linecap="round"/>
    <line x1="18.8" y1="12.3" x2="18.8" y2="7.6" stroke="${color}" stroke-width="1.35" stroke-linecap="round"/>
    <circle cx="18.8" cy="6.5" r="1.2" fill="${color}"/>
  </svg>`;
}

export type BattleMiniIconKind =
  | 'check'
  | 'warn'
  | 'fail'
  | 'trophy'
  | 'star'
  | 'shield'
  | 'sparkle'
  | 'arrow'
  | 'loop';

/** 纯几何小图标（跨平台无字体差异）。 */
export function renderMiniIconSvg(
  kind: BattleMiniIconKind,
  x: number,
  y: number,
  size: number,
  color: string,
): string {
  switch (kind) {
    case 'check':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'warn':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M8 2.2L14 13H2L8 2.2Z" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/><line x1="8" y1="6.3" x2="8" y2="9.4" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.3" r="0.85" fill="${color}"/></svg>`;
    case 'fail':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M4.2 4.2L11.8 11.8M11.8 4.2L4.2 11.8" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/></svg>`;
    case 'trophy':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M4.5 2.5H11.5V6.2C11.5 8.1 9.9 9.7 8 9.7C6.1 9.7 4.5 8.1 4.5 6.2V2.5Z" stroke="${color}" stroke-width="1.45" stroke-linejoin="round"/><path d="M4.5 4H2.7C2.7 5.8 3.4 6.8 4.5 7M11.5 4H13.3C13.3 5.8 12.6 6.8 11.5 7" stroke="${color}" stroke-width="1.35" stroke-linecap="round"/><path d="M8 9.7V13M5.5 13H10.5" stroke="${color}" stroke-width="1.45" stroke-linecap="round"/></svg>`;
    case 'star':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16"><path d="${starPath(6.2)}" transform="translate(8 8)" fill="${color}"/></svg>`;
    case 'shield':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M8 1.8L13 3.9V7.7C13 10.9 10.9 13.3 8 14.3C5.1 13.3 3 10.9 3 7.7V3.9L8 1.8Z" stroke="${color}" stroke-width="1.45" stroke-linejoin="round"/></svg>`;
    case 'sparkle':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16"><path d="${starPath(5.4)}" transform="translate(8 8)" fill="${color}"/></svg>`;
    case 'arrow':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M3 8H12.5M9.5 4.8L12.7 8L9.5 11.2" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case 'loop':
      return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><path d="M12.6 6.2A4.8 4.8 0 1 0 12.9 9.5" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/><path d="M10.4 6.2H12.9V3.7" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
}

export interface BattleQrMatrix {
  size: number;
  data: ArrayLike<number>;
}

/**
 * 现代雕塑感香槟金冠军奖杯 + 克制悬浮金粉微粒（纯矢量 SVG，零位图、零文字/无 F1/P1 字样）。
 * 灵感源自当代赛事奖杯：三条扭转交织的拉丝金属飘带自阶梯底座优雅盘升，
 * 辅以极淡的柔光氛围晕与少量悬浮星芒，严禁廉价彩虹纸屑或遮挡文字。
 */
export function renderSculptedTrophySvg(
  x: number,
  y: number,
  width: number,
  height: number,
  theme: BattleReportThemePalette,
  uid: () => string,
  defs: string[],
): string {
  const isDark = theme.isDark;
  const gA = uid();
  const gB = uid();
  const gC = uid();
  const gBase = uid();
  const gRim = uid();
  const gAura = uid();

  const auraColor = isDark ? '#F0CE82' : theme.accent;
  const auraPeak = isDark ? '0.24' : '0.15';
  const auraMid = isDark ? '0.07' : '0.04';

  defs.push(
    `<radialGradient id="${gAura}" cx="50%" cy="48%" r="46%">` +
      `<stop offset="0%" stop-color="${auraColor}" stop-opacity="${auraPeak}"/>` +
      `<stop offset="50%" stop-color="${auraColor}" stop-opacity="${auraMid}"/>` +
      `<stop offset="90%" stop-color="${auraColor}" stop-opacity="0"/>` +
      `<stop offset="100%" stop-color="${auraColor}" stop-opacity="0"/>` +
      `</radialGradient>`,
  );

  if (isDark) {
    defs.push(
      `<linearGradient id="${gA}" x1="0.1" y1="0" x2="0.9" y2="1">` +
        `<stop offset="0%" stop-color="#FFF2CC"/>` +
        `<stop offset="30%" stop-color="#E7C274"/>` +
        `<stop offset="68%" stop-color="#AE8032"/>` +
        `<stop offset="100%" stop-color="#6F4D17"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gB}" x1="0.85" y1="0.05" x2="0.15" y2="0.95">` +
        `<stop offset="0%" stop-color="#FFE7A8"/>` +
        `<stop offset="40%" stop-color="#C99742"/>` +
        `<stop offset="82%" stop-color="#8A611E"/>` +
        `<stop offset="100%" stop-color="#4B340E"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gC}" x1="0" y1="0" x2="1" y2="0.8">` +
        `<stop offset="0%" stop-color="#8B6320"/>` +
        `<stop offset="50%" stop-color="#F6DC9B"/>` +
        `<stop offset="100%" stop-color="#9B6F28"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gBase}" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="#3C3221"/>` +
        `<stop offset="55%" stop-color="#1E1A13"/>` +
        `<stop offset="100%" stop-color="#110F0B"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gRim}" x1="0" y1="0" x2="1" y2="0">` +
        `<stop offset="0%" stop-color="#9A702A"/>` +
        `<stop offset="45%" stop-color="#FFF4CF"/>` +
        `<stop offset="100%" stop-color="#8B621F"/>` +
        `</linearGradient>`,
    );
  } else if (theme.id === 'pure-studio') {
    defs.push(
      `<linearGradient id="${gA}" x1="0.1" y1="0" x2="0.9" y2="1">` +
        `<stop offset="0%" stop-color="#F1CF82"/>` +
        `<stop offset="38%" stop-color="#CA9639"/>` +
        `<stop offset="78%" stop-color="#996B1E"/>` +
        `<stop offset="100%" stop-color="#6F4A12"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gB}" x1="0.85" y1="0.05" x2="0.15" y2="0.95">` +
        `<stop offset="0%" stop-color="#DFB864"/>` +
        `<stop offset="48%" stop-color="#B17F2B"/>` +
        `<stop offset="100%" stop-color="#6E4912"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gC}" x1="0" y1="0" x2="1" y2="0.8">` +
        `<stop offset="0%" stop-color="#95671B"/>` +
        `<stop offset="50%" stop-color="#F0D08A"/>` +
        `<stop offset="100%" stop-color="#8D6119"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gBase}" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="#3B3A40"/>` +
        `<stop offset="60%" stop-color="#26262B"/>` +
        `<stop offset="100%" stop-color="#19191D"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gRim}" x1="0" y1="0" x2="1" y2="0">` +
        `<stop offset="0%" stop-color="#A57727"/>` +
        `<stop offset="48%" stop-color="#F5DC9B"/>` +
        `<stop offset="100%" stop-color="#8F631B"/>` +
        `</linearGradient>`,
    );
  } else {
    defs.push(
      `<linearGradient id="${gA}" x1="0.1" y1="0" x2="0.9" y2="1">` +
        `<stop offset="0%" stop-color="#ECD08C"/>` +
        `<stop offset="36%" stop-color="#C8953A"/>` +
        `<stop offset="74%" stop-color="#9B6C1E"/>` +
        `<stop offset="100%" stop-color="#6D4911"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gB}" x1="0.85" y1="0.05" x2="0.15" y2="0.95">` +
        `<stop offset="0%" stop-color="#DEB662"/>` +
        `<stop offset="48%" stop-color="#AF7C29"/>` +
        `<stop offset="100%" stop-color="#6C4811"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gC}" x1="0" y1="0" x2="1" y2="0.8">` +
        `<stop offset="0%" stop-color="#91641B"/>` +
        `<stop offset="50%" stop-color="#F3D691"/>` +
        `<stop offset="100%" stop-color="#895E19"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gBase}" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0%" stop-color="#4A3C26"/>` +
        `<stop offset="60%" stop-color="#2E2416"/>` +
        `<stop offset="100%" stop-color="#1E170E"/>` +
        `</linearGradient>`,
      `<linearGradient id="${gRim}" x1="0" y1="0" x2="1" y2="0">` +
        `<stop offset="0%" stop-color="#A17425"/>` +
        `<stop offset="48%" stop-color="#F4DA97"/>` +
        `<stop offset="100%" stop-color="#885E18"/>` +
        `</linearGradient>`,
    );
  }

  const dustBright = isDark ? '#FFF2C6' : '#CC9938';
  const dustMid = isDark ? '#E7C274' : '#B48228';
  const dustSoft = isDark ? '#C79B48' : '#D5AA56';

  const glint = (gx: number, gy: number, r: number, op: number, col: string): string =>
    `<path d="M${gx} ${gy - r} Q${gx} ${gy} ${gx + r} ${gy} Q${gx} ${gy} ${gx} ${gy + r} Q${gx} ${gy} ${gx - r} ${gy} Q${gx} ${gy} ${gx} ${gy - r}Z" fill="${col}" opacity="${op}"/>`;

  const dustDots: ReadonlyArray<[number, number, number, number, string]> = [
    [28, 36, 1.0, 0.26, dustSoft],
    [40, 22, 1.35, 0.44, dustBright],
    [52, 46, 0.85, 0.34, dustMid],
    [60, 14, 1.15, 0.50, dustBright],
    [74, 9, 0.8, 0.34, dustMid],
    [90, 6, 1.2, 0.42, dustBright],
    [108, 12, 0.95, 0.48, dustMid],
    [124, 21, 1.45, 0.56, dustBright],
    [136, 15, 0.85, 0.32, dustSoft],
    [144, 32, 1.15, 0.44, dustMid],
    [152, 46, 0.8, 0.26, dustSoft],
    [34, 62, 1.05, 0.28, dustMid],
    [44, 84, 0.8, 0.22, dustSoft],
    [130, 52, 1.2, 0.48, dustBright],
    [140, 72, 0.9, 0.30, dustMid],
    [126, 94, 1.0, 0.28, dustSoft],
    [24, 52, 0.7, 0.20, dustSoft],
    [66, 26, 0.75, 0.38, dustBright],
    [114, 28, 0.85, 0.44, dustBright],
    [98, 18, 0.7, 0.32, dustMid],
    [48, 108, 0.8, 0.20, dustSoft],
    [138, 108, 0.75, 0.22, dustSoft],
  ];

  const foilFlecks: ReadonlyArray<[number, number, number, number, number, number, string]> = [
    [44, 34, 3.4, 1.05, -28, 0.44, dustBright],
    [128, 35, 3.8, 1.1, 24, 0.50, dustBright],
    [142, 52, 2.8, 0.95, -38, 0.34, dustMid],
    [34, 48, 2.6, 0.9, 32, 0.30, dustMid],
    [116, 16, 3.0, 0.95, -16, 0.38, dustBright],
    [60, 38, 2.5, 0.85, 40, 0.32, dustMid],
  ];

  const inner: string[] = [
    // Seamless spotlight aura (oversized rect so zero ellipse boundary is ever visible)
    `<rect x="-24" y="-24" width="208" height="196" fill="url(#${gAura})"/>`,
    // Floor contact shadow under plinth
    `<ellipse cx="86" cy="144" rx="42" ry="5" fill="${isDark ? '#000000' : '#4A3B23'}" opacity="${isDark ? '0.52' : '0.16'}"/>`,
  ];

  for (const [cx, cy, r, op, col] of dustDots) {
    inner.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}" opacity="${op}"/>`);
  }
  for (const [fx, fy, fw, fh, rot, op, col] of foilFlecks) {
    inner.push(
      `<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" rx="0.5" fill="${col}" opacity="${op}" transform="rotate(${rot} ${fx} ${fy})"/>`,
    );
  }
  inner.push(
    glint(50, 26, 4.4, isDark ? 0.84 : 0.70, dustBright),
    glint(123, 25, 5.2, isDark ? 0.90 : 0.78, dustBright),
    glint(138, 58, 3.4, isDark ? 0.62 : 0.50, dustMid),
    glint(38, 72, 3.0, isDark ? 0.50 : 0.42, dustMid),
  );

  // --- Sculptural Contemporary Twisted Trophy (elongated F1-sculpture silhouette, ZERO text!) ---
  inner.push(
    // Rear shadow S-curve ribbon wrapping from back left to inner chalice hollow
    `<path d="M80 116 C75 94 64 76 62 51 C60 32 70 16 84 12 C74 25 71 42 79 60 C87 77 95 95 93 116 Z" fill="url(#${gB})"/>`,
    // Right rear sculptural wrap ribbon creating deep interior champagne cavity
    `<path d="M84 116 C87 95 94 79 102 62 C111 43 107 23 95 13 C113 18 121 38 113 61 C106 81 94 97 92 116 Z" fill="url(#${gC})"/>`,
    // Primary foreground sweeping diagonal champagne ribbon (cinched waist -> flared sculpted crown)
    `<path d="M77 116 C76 92 80 73 91 54 C100 38 104 22 97 10 C106 18 108 35 101 52 C92 73 84 93 84 116 Z" fill="url(#${gA})"/>`,
    // Left foreground sweeping helix wing hugging the crown
    `<path d="M89 116 C85 95 72 78 63 59 C54 40 57 22 71 14 C65 26 67 42 76 58 C86 76 95 95 96 116 Z" fill="url(#${gA})"/>`,
    // Soft metallic specular rim highlights along twisted facets
    `<path d="M68 18 C62 29 63 45 72 62 C80 78 88 94 91 110" fill="none" stroke="#FFF8DF" stroke-width="1.25" opacity="${isDark ? '0.72' : '0.62'}" stroke-linecap="round"/>`,
    `<path d="M98 14 C104 25 102 41 94 58 C86 75 81 92 81 109" fill="none" stroke="#FFF6D6" stroke-width="1.1" opacity="${isDark ? '0.62' : '0.52'}" stroke-linecap="round"/>`,
    `<path d="M108 24 C115 37 113 53 105 71 C98 86 92 98 90 110" fill="none" stroke="#FFEBB3" stroke-width="0.9" opacity="${isDark ? '0.45' : '0.38'}" stroke-linecap="round"/>`,
    // Thin chamfered collar ring seating sculpture into plinth
    `<rect x="70" y="114.5" width="32" height="3.8" rx="1.9" fill="url(#${gRim})"/>`,
    // Sleek stepped dark/walnut sculptural pedestal (zero text, clean subtle diamond glint)
    `<path d="M62 118.5 L110 118.5 L115 124 L57 124 Z" fill="url(#${gRim})" opacity="0.92"/>`,
    `<rect x="52" y="124" width="68" height="18" rx="3" fill="url(#${gBase})" stroke="url(#${gRim})" stroke-width="0.9"/>`,
    `<rect x="74" y="130" width="24" height="5" rx="1.4" fill="url(#${gRim})" opacity="0.86"/>`,
    glint(86, 132.5, 1.9, 0.78, isDark ? '#1E160A' : '#231A0C'),
  );

  return `<svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="0 0 160 152" overflow="visible">${inner.join('')}</svg>`;
}

/** 渲染纯矢量二维码方块矩阵（含 ISO 标准 ≥4 模块浅色静区，无外部图片依赖，永不模糊）。 */
export function renderQrMatrixSvg(
  qr: BattleQrMatrix,
  x: number,
  y: number,
  boxSize: number,
  fg: string,
  bg: string,
  border: string,
): string {
  const n = qr.size;
  if (!Number.isFinite(n) || n <= 0) return '';
  const pad = Math.max(7, Math.round((boxSize / (n + 8)) * 4));
  const inner = Math.max(12, boxSize - pad * 2);
  const cell = inner / n;
  const rects: string[] = [
    `<rect x="${x}" y="${y}" width="${boxSize}" height="${boxSize}" rx="8" fill="${bg}" stroke="${border}" stroke-width="1"/>`,
  ];
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (qr.data[row * n + col]) {
        const rx = (x + pad + col * cell).toFixed(2);
        const ry = (y + pad + row * cell).toFixed(2);
        const rw = (cell + 0.08).toFixed(2);
        rects.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rw}" fill="${fg}"/>`);
      }
    }
  }
  return rects.join('');
}
