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
