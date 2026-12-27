/**
 * terminalTheme — 桌面与移动端共享的内置终端主题与对比度真源。
 *
 * 本模块严守 R2 纯净约束（零外部/DOM/Node/Electron 导入，不引用 @shared/*
 * 及任何 DOM 全局标识符），供主进程、桌面渲染层与移动端共用。
 */

/** 默认最小文字对比度（WCAG AA，对齐 VS Code terminal.integrated.minimumContrastRatio）。
 *  已知上游边界（@xterm/xterm@5.5.0）：SGR 2（dim / \x1b[2m）会按 ratio/2=2.25 判定，
 *  原色对比度 >= 2.25 时跳过拉深后再乘 0.5 alpha（与 VS Code 原版行为一致）。 */
export const TERMINAL_MINIMUM_CONTRAST_RATIO = 4.5;

/** 已解析的终端明暗语义（不包含未解析的 'system'）。 */
export type TerminalColorScheme = 'light' | 'dark';

/** 终端 ANSI 16 色调色板。 */
export interface TerminalAnsiPalette {
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/** 与 xterm.js ITheme 逐键对齐的 20 色主题结构。
 *  刻意不设 cursorAccent：xterm 默认 #000000 对全部主题 --accent 金色光标
 *  的对比度（4.72–9.53:1）全面优于使用 background（3.38–7.45:1）。 */
export interface TerminalTheme extends TerminalAnsiPalette {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
}

/** 由宿主 CSS 变量读取的可选终端基础色 token。 */
export interface TerminalThemeTokens {
  background?: string;
  foreground?: string;
  cursor?: string;
  selectionBackground?: string;
}

/**
 * 将**已解析**的主题模式字符串映射为终端明暗语义。
 *
 * 注意：仅接收已解析的 DOM `data-mode`（'light' | 'white' | 'dark'）或主进程
 * `resolveMode(settings.get().themeMode)` 的结果；严禁直接传入原始 `ThemeMode`
 * 中的 `'system'`，否则会被错误归入 `'light'`。
 */
export function colorSchemeFromMode(mode: string | null | undefined): TerminalColorScheme {
  return mode === 'dark' ? 'dark' : 'light';
}

/** 按终端明暗语义生成标准 COLORFGBG 环境变量值（前景;背景 ANSI 索引）。 */
export function colorFgBgForScheme(scheme: TerminalColorScheme): '0;15' | '15;0' {
  return scheme === 'light' ? '0;15' : '15;0';
}

/** 生成 DEC Mode 2031 配色方案报告序列（CSI ? 997 ; 1n 深色 / 2n 浅色）。 */
export function colorSchemeReportSeq(scheme: TerminalColorScheme): '\x1b[?997;1n' | '\x1b[?997;2n' {
  return scheme === 'dark' ? '\x1b[?997;1n' : '\x1b[?997;2n';
}

/** 生成 DEC Mode 2031 的 DECRPM 查询应答序列（1=已开启 / 2=未开启但可设置）。 */
export function decrpm2031ReplySeq(enabled: boolean): '\x1b[?2031;1$y' | '\x1b[?2031;2$y' {
  return enabled ? '\x1b[?2031;1$y' : '\x1b[?2031;2$y';
}

/** 明暗两套 ANSI 16 色调色板。
 *  浅色 brightWhite 从旧版 #37352f 调整为 #a5a198：消除与 black (#37352f)
 *  的 1.00:1 撞色（作 SGR 107 背景时与深墨字对比度 4.76–6.93:1，作前景时由
 *  minimumContrastRatio: 4.5 自动压深至 #77746d，4.59–4.66:1）。 */
export const TERMINAL_ANSI_PALETTE: Readonly<Record<TerminalColorScheme, Readonly<TerminalAnsiPalette>>> = {
  dark: {
    black: '#3a3733',
    red: '#d14d41',
    green: '#66a06b',
    yellow: '#cea54b',
    blue: '#6f9fd2',
    magenta: '#b97fb5',
    cyan: '#5aa8a0',
    white: '#cecdc3',
    brightBlack: '#84817a',
    brightRed: '#e0685c',
    brightGreen: '#7fb984',
    brightYellow: '#e3c078',
    brightBlue: '#8cb4e0',
    brightMagenta: '#cf9ccb',
    brightCyan: '#79c2ba',
    brightWhite: '#f1efe4',
  },
  light: {
    black: '#37352f',
    red: '#b3392f',
    green: '#34794f',
    yellow: '#8a681c',
    blue: '#3a6ea5',
    magenta: '#8f4e94',
    cyan: '#247e76',
    white: '#6f6c64',
    brightBlack: '#79766c',
    brightRed: '#c5493f',
    brightGreen: '#3a8f5f',
    brightYellow: '#96721f',
    brightBlue: '#2f5f94',
    brightMagenta: '#7d4287',
    brightCyan: '#1e6b64',
    brightWhite: '#a5a198',
  },
};

/** 宿主 CSS token 缺失或为空时的明暗配套兜底色。 */
const TERMINAL_BASE_FALLBACK: Readonly<Record<TerminalColorScheme, Required<TerminalThemeTokens>>> = {
  light: {
    background: '#fefdfc',
    foreground: '#37352f',
    cursor: '#96721f',
    selectionBackground: '#dbd8d5',
  },
  dark: {
    background: '#211f1e',
    foreground: '#cecdc3',
    cursor: '#cea54b',
    selectionBackground: '#363330',
  },
};

function pickToken(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

/** 构造完整 20 色终端主题（空 token 自动回落到对应明暗方案兜底色）。 */
export function buildTerminalTheme(
  tokens: TerminalThemeTokens,
  scheme: TerminalColorScheme,
): TerminalTheme {
  const fallback = TERMINAL_BASE_FALLBACK[scheme];
  return {
    background: pickToken(tokens.background, fallback.background),
    foreground: pickToken(tokens.foreground, fallback.foreground),
    cursor: pickToken(tokens.cursor, fallback.cursor),
    selectionBackground: pickToken(tokens.selectionBackground, fallback.selectionBackground),
    ...TERMINAL_ANSI_PALETTE[scheme],
  };
}

/**
 * 将终端错误消息清洗为可安全写入 xterm 的红色提示行：
 * 剥离 OSC / DCS / PM / APC / SOS / CSI / 8-bit CSI / ESC 序列与其余 C0/DEL/C1 控制字符，
 * 并将 `\r\n` / `\r` / `\n` 统一归一化为 `\r\n`（兼容未开启 convertEol 的双端终端）。
 */
export function formatTerminalErrorLine(message: string): string {
  const cleaned = message
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    .replace(/\u009d[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)?/g, '')
    .replace(/\u001b[PX^_][\s\S]*?(?:\u001b\\|$)/g, '')
    .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?(?:\u009c|\u001b\\|$)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[ -/]*[0-~]/g, '')
    .replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\r\n|\r|\n/g, '\r\n');
  return `\r\n\x1b[31m${cleaned}\x1b[0m\r\n`;
}

/**
 * 安全销毁 @xterm/xterm@5.5.0 实例：
 * - 上游 Viewport.ts:84/100 通过未登记 Disposable 的 setTimeout / requestAnimationFrame
 *   调 this.syncScrollArea()；销毁后回调读取已置空的 _renderService._renderer.value 抛 TypeError。
 * - 上游 Viewport.ts:116 排队的 _refreshAnimationFrame 不会随 dispose 取消。
 * - 上游 CompositionHelper.ts:153/243 通过未取消的 setTimeout 延迟触发数据发送或读取
 *   _renderService.dimensions；IME 组字态卸载必抛 TypeError。
 * 销毁前仅清理该实例字段，不改动全局定时器、不侵入 node_modules，双端共用。
 */
export function disposeXtermSafely(term: { dispose: () => void }): void {
  const core = (
    term as unknown as {
      _core?: {
        viewport?: { syncScrollArea?: () => void; _refreshAnimationFrame?: number | null };
        _coreBrowserService?: { window?: { cancelAnimationFrame?: (id: number) => void } };
        _compositionHelper?: { _isComposing?: boolean; _isSendingComposition?: boolean };
      };
    }
  )._core;
  const viewport = core?.viewport;
  if (viewport) {
    if (typeof viewport.syncScrollArea === 'function') {
      viewport.syncScrollArea = () => undefined;
    }
    const rafId = viewport._refreshAnimationFrame;
    const cancelRaf = core?._coreBrowserService?.window?.cancelAnimationFrame;
    if (typeof rafId === 'number' && typeof cancelRaf === 'function') {
      cancelRaf.call(core?._coreBrowserService?.window, rafId);
      viewport._refreshAnimationFrame = null;
    }
  }
  const compositionHelper = core?._compositionHelper;
  if (compositionHelper) {
    compositionHelper._isComposing = false;
    compositionHelper._isSendingComposition = false;
  }
  term.dispose();
}
