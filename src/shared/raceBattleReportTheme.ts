/**
 * raceBattleReportTheme — 赛马战报的三套克制出版级视觉皮肤与纯矢量 SVG 图标原语（零平台依赖）。
 *
 * 对比度纪律：
 *  - 全三套皮肤主墨、次墨、弱化墨（`inkMuted`）、主色与溯源文字色（`provenanceTextColors`）
 *    在各自底色上均达到 WCAG AA ≥ 4.5:1 可读标准；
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
import type { HighlightKind, ProvenanceSourceKind } from './raceBattleReportParsers';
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
  outerDot: string;
  cardBg: string;
  cardBorder: string;
  cardShadow: string;
  topAccentStart: string;
  topAccentEnd: string;
  surface: string;
  surfaceStrong: string;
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
  /** 溯源进度条色块与圆点色（偏柔和高级）。 */
  provenanceColors: Record<ProvenanceSourceKind, string>;
  /** 溯源清单小字文字色（在 surface 上均满足 WCAG AA ≥ 4.5:1）。 */
  provenanceTextColors: Record<ProvenanceSourceKind, string>;
  highlightStyles: Record<HighlightKind, BattleToneStyle>;
  barTrack: string;
  qrFg: string;
  qrBg: string;
  qrBorder: string;
}

/** 浅色白底上的高对比度金属灰渐变（解决原亮银渐变在白底上对比度偏低问题）。 */
const LIGHT_METAL_STOPS: ReadonlyArray<[string, string]> = [
  ['0%', '#5B6270'],
  ['48%', '#3F4652'],
  ['62%', '#323842'],
  ['100%', '#535A68'],
];

export const BATTLE_REPORT_THEMES: Readonly<Record<BattleReportThemeId, BattleReportThemePalette>> = {
  'editorial-light': {
    id: 'editorial-light',
    isDark: false,
    outerBg: '#F2EFE8',
    outerDot: '#DDD7CB',
    cardBg: '#FFFFFF',
    cardBorder: '#E5DFD3',
    cardShadow: 'rgba(34, 30, 22, 0.08)',
    topAccentStart: '#C59532',
    topAccentEnd: '#855E12',
    surface: '#FAF8F4',
    surfaceStrong: '#F3EFE7',
    border: '#E6E0D5',
    borderSoft: '#EEEAE1',
    ink: '#1E1D1A',
    inkSoft: '#4E4A42',
    inkMuted: '#666057',
    accent: '#825B11',
    accentSoft: '#FBF5E6',
    accentBorder: '#E5D09D',
    claudeColor: '#C4532B',
    tones: {
      ok: { fg: '#176B40', bg: '#ECF8F1', border: '#B9E2CA' },
      accent: { fg: '#825B11', bg: '#FBF5E6', border: '#E5D09D' },
      warn: { fg: '#A34A08', bg: '#FEF6E7', border: '#F2CF96' },
      err: { fg: '#B8332D', bg: '#FDF1F0', border: '#F1C2BF' },
      neutral: { fg: '#4E4A42', bg: '#F4F1EA', border: '#E2DCD0' },
    },
    provenanceColors: {
      racerA: '#4369A0',
      racerB: '#C86747',
      racerC: '#34836D',
      source: '#765DA4',
      consensus: '#2A7F54',
      judge: '#B48424',
      user: '#787268',
    },
    provenanceTextColors: {
      racerA: '#315386',
      racerB: '#A3462A',
      racerC: '#1F6A56',
      source: '#5D458A',
      consensus: '#1B6B42',
      judge: '#825B11',
      user: '#5B564E',
    },
    highlightStyles: {
      rebuttal: { fg: '#B3392E', bg: '#FDF2F0', border: '#F0C7C2' },
      adopt: { fg: '#176B42', bg: '#EDF8F2', border: '#BCE2CC' },
      preJudge: { fg: '#825B11', bg: '#FBF5E6', border: '#E5D09D' },
      tradeoff: { fg: '#33538A', bg: '#EFF4FC', border: '#C3D5F1' },
      audit: { fg: '#9E470A', bg: '#FEF6E8', border: '#F1D09B' },
    },
    barTrack: '#EAE5DC',
    qrFg: '#1E1D1A',
    qrBg: '#FFFFFF',
    qrBorder: '#DDD7CB',
  },
  'pure-studio': {
    id: 'pure-studio',
    isDark: false,
    outerBg: '#F1F3F7',
    outerDot: '#D6DCE6',
    cardBg: '#FFFFFF',
    cardBorder: '#E2E6EE',
    cardShadow: 'rgba(15, 23, 42, 0.07)',
    topAccentStart: '#3B66F5',
    topAccentEnd: '#1E40AF',
    surface: '#F7F8FB',
    surfaceStrong: '#EFF2F7',
    border: '#E3E7EF',
    borderSoft: '#ECEFF5',
    ink: '#111827',
    inkSoft: '#454F5E',
    inkMuted: '#5C6574',
    accent: '#234EC9',
    accentSoft: '#EEF3FF',
    accentBorder: '#C5D5FD',
    claudeColor: '#C4552D',
    tones: {
      ok: { fg: '#136A40', bg: '#EBF8F1', border: '#B6E1C9' },
      accent: { fg: '#234EC9', bg: '#EEF3FF', border: '#C5D5FD' },
      warn: { fg: '#A34A08', bg: '#FEF5E7', border: '#F4CF95' },
      err: { fg: '#B83226', bg: '#FEF0EF', border: '#F2C0BC' },
      neutral: { fg: '#454F5E', bg: '#F3F4F6', border: '#E0E4EA' },
    },
    provenanceColors: {
      racerA: '#3B66F5',
      racerB: '#D9643F',
      racerC: '#168570',
      source: '#7454F0',
      consensus: '#1C8755',
      judge: '#BD841A',
      user: '#64748B',
    },
    provenanceTextColors: {
      racerA: '#234EC9',
      racerB: '#A84222',
      racerC: '#106B5A',
      source: '#5639C8',
      consensus: '#146C43',
      judge: '#875B0B',
      user: '#4B5768',
    },
    highlightStyles: {
      rebuttal: { fg: '#B83226', bg: '#FEF1F0', border: '#F2C4BF' },
      adopt: { fg: '#136A40', bg: '#ECF8F2', border: '#B8E1CA' },
      preJudge: { fg: '#234EC9', bg: '#EEF3FF', border: '#C5D5FD' },
      tradeoff: { fg: '#503BB8', bg: '#F3F0FF', border: '#D1C7FA' },
      audit: { fg: '#A34A08', bg: '#FEF5E7', border: '#F3D096' },
    },
    barTrack: '#E7EBF3',
    qrFg: '#111827',
    qrBg: '#FFFFFF',
    qrBorder: '#DCE1EB',
  },
  'onyx-gold': {
    id: 'onyx-gold',
    isDark: true,
    outerBg: '#100F0E',
    outerDot: '#262320',
    cardBg: '#191816',
    cardBorder: '#312E2A',
    cardShadow: 'rgba(0, 0, 0, 0.45)',
    topAccentStart: '#F2DC9B',
    topAccentEnd: '#B5892E',
    surface: '#22201D',
    surfaceStrong: '#2A2723',
    border: '#34302B',
    borderSoft: '#2B2824',
    ink: '#ECE9E1',
    inkSoft: '#C2BCB0',
    inkMuted: '#9E978B',
    accent: '#E3BA5E',
    accentSoft: '#2E2617',
    accentBorder: '#5B4922',
    claudeColor: '#E1825E',
    tones: {
      ok: { fg: '#7AD090', bg: '#1A2D20', border: '#2D5239' },
      accent: { fg: '#EAC46A', bg: '#2E2617', border: '#5E4B23' },
      warn: { fg: '#EBB154', bg: '#302515', border: '#61481F' },
      err: { fg: '#EB7E75', bg: '#311D1B', border: '#61332E' },
      neutral: { fg: '#C2BCB0', bg: '#262420', border: '#3B3732' },
    },
    provenanceColors: {
      racerA: '#70A0E6',
      racerB: '#E28A6A',
      racerC: '#5EB8A0',
      source: '#AE93E6',
      consensus: '#6DC28A',
      judge: '#E3BA5E',
      user: '#A49E94',
    },
    provenanceTextColors: {
      racerA: '#8AB5F0',
      racerB: '#EDA083',
      racerC: '#77C9B4',
      source: '#C0A9F0',
      consensus: '#82D19C',
      judge: '#EAC46A',
      user: '#B8B2A8',
    },
    highlightStyles: {
      rebuttal: { fg: '#EB887F', bg: '#301E1D', border: '#5A322F' },
      adopt: { fg: '#7AD090', bg: '#1B2D21', border: '#2D5239' },
      preJudge: { fg: '#EAC46A', bg: '#2E2617', border: '#5B4922' },
      tradeoff: { fg: '#8DB8F2', bg: '#1B2638', border: '#2E4566' },
      audit: { fg: '#EDB75E', bg: '#302516', border: '#5C4420' },
    },
    barTrack: '#2D2A26',
    // 深色主题下 QR 始终保持「深码点 + 亮底静区」，杜绝反色二维码无法被微信/扫码器识别
    qrFg: '#191816',
    qrBg: '#F6F4EF',
    qrBorder: '#47423B',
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
  const engine = coerceEngineId(rawEngine);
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

export type BattleMiniIconKind = 'check' | 'warn' | 'fail' | 'trophy' | 'star' | 'shield' | 'sparkle' | 'arrow';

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
  }
}

export interface BattleQrMatrix {
  size: number;
  data: ArrayLike<number>;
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
  if (n <= 0) return '';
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
