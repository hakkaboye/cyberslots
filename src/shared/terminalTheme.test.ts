import { describe, expect, it } from 'vitest';

import {
  TERMINAL_ANSI_PALETTE,
  TERMINAL_MINIMUM_CONTRAST_RATIO,
  buildTerminalTheme,
  colorFgBgForScheme,
  colorSchemeFromMode,
  colorSchemeReportSeq,
  decrpm2031ReplySeq,
  disposeXtermSafely,
  formatTerminalErrorLine,
} from './terminalTheme';

describe('terminalTheme', () => {
  it('导出 WCAG AA 最小对比度 4.5', () => {
    expect(TERMINAL_MINIMUM_CONTRAST_RATIO).toBe(4.5);
  });

  it('colorSchemeFromMode 仅将 dark 映射为 dark，其余已解析模式映射为 light', () => {
    expect(colorSchemeFromMode('dark')).toBe('dark');
    expect(colorSchemeFromMode('light')).toBe('light');
    expect(colorSchemeFromMode('white')).toBe('light');
    expect(colorSchemeFromMode(null)).toBe('light');
    expect(colorSchemeFromMode(undefined)).toBe('light');
    expect(colorSchemeFromMode('')).toBe('light');
  });

  it('colorFgBgForScheme / Mode 2031 序列生成标准控制码', () => {
    expect(colorFgBgForScheme('light')).toBe('0;15');
    expect(colorFgBgForScheme('dark')).toBe('15;0');
    expect(colorSchemeReportSeq('dark')).toBe('\x1b[?997;1n');
    expect(colorSchemeReportSeq('light')).toBe('\x1b[?997;2n');
    expect(decrpm2031ReplySeq(false)).toBe('\x1b[?2031;2$y');
    expect(decrpm2031ReplySeq(true)).toBe('\x1b[?2031;1$y');
  });

  it('浅色 ANSI brightWhite 与 black 拉开对比度，且不设 cursorAccent', () => {
    expect(TERMINAL_ANSI_PALETTE.light.brightWhite).toBe('#a5a198');
    expect(TERMINAL_ANSI_PALETTE.light.brightWhite).not.toBe(TERMINAL_ANSI_PALETTE.light.black);
    expect(TERMINAL_ANSI_PALETTE.dark.brightWhite).toBe('#f1efe4');

    const theme = buildTerminalTheme({}, 'light');
    expect('cursorAccent' in theme).toBe(false);
    expect(Object.keys(theme)).toHaveLength(20);

    // 直接校验浅色 brightWhite (#a5a198) 对 black (#37352f) 的 WCAG 对比度 >= 4.5
    const relLum = (hex: string): number => {
      const n = parseInt(hex.slice(1), 16);
      const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    };
    const l1 = relLum(TERMINAL_ANSI_PALETTE.light.brightWhite);
    const l2 = relLum(TERMINAL_ANSI_PALETTE.light.black);
    const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    expect(contrast).toBeGreaterThanOrEqual(TERMINAL_MINIMUM_CONTRAST_RATIO);
  });

  it('buildTerminalTheme 保留非空 token（trim 后）并在缺失/空白时使用对应明暗兜底色', () => {
    expect(buildTerminalTheme({}, 'light')).toEqual({
      background: '#fefdfc',
      foreground: '#37352f',
      cursor: '#96721f',
      selectionBackground: '#dbd8d5',
      ...TERMINAL_ANSI_PALETTE.light,
    });

    expect(buildTerminalTheme({ background: '   ', foreground: '', cursor: '\t' }, 'dark')).toEqual({
      background: '#211f1e',
      foreground: '#cecdc3',
      cursor: '#cea54b',
      selectionBackground: '#363330',
      ...TERMINAL_ANSI_PALETTE.dark,
    });

    expect(
      buildTerminalTheme(
        {
          background: ' #ffffff ',
          foreground: '#1f2328',
          cursor: '#b48324',
          selectionBackground: '#dbeafe',
        },
        'light',
      ),
    ).toEqual({
      background: '#ffffff',
      foreground: '#1f2328',
      cursor: '#b48324',
      selectionBackground: '#dbeafe',
      ...TERMINAL_ANSI_PALETTE.light,
    });
  });

  it('disposeXtermSafely 清理 Viewport.syncScrollArea、待决 rAF 与 CompositionHelper 状态', () => {
    let called = false;
    let disposed = false;
    let cancelledId: number | null = null;
    const viewport: { syncScrollArea: () => void; _refreshAnimationFrame: number | null } = {
      syncScrollArea: () => {
        called = true;
        throw new Error('should not run after dispose');
      },
      _refreshAnimationFrame: 42,
    };
    const compositionHelper = {
      _isComposing: true,
      _isSendingComposition: true,
    };
    const fakeTerm = {
      _core: {
        viewport,
        _coreBrowserService: {
          window: {
            cancelAnimationFrame(this: unknown, id: number): void {
              // 断言以 window 作为 receiver 调用，避免 Illegal invocation
              if (this !== fakeTerm._core._coreBrowserService.window) {
                throw new TypeError('Illegal invocation');
              }
              cancelledId = id;
            },
          },
        },
        _compositionHelper: compositionHelper,
      },
      dispose: () => {
        disposed = true;
      },
    };
    disposeXtermSafely(fakeTerm);
    expect(disposed).toBe(true);
    expect(cancelledId).toBe(42);
    expect(viewport._refreshAnimationFrame).toBeNull();
    expect(compositionHelper._isComposing).toBe(false);
    expect(compositionHelper._isSendingComposition).toBe(false);
    expect(() => viewport.syncScrollArea()).not.toThrow();
    expect(called).toBe(false);

    // 缺少 _core.viewport 的精简桩也应安全执行 dispose
    let bareDisposed = false;
    disposeXtermSafely({ dispose: () => { bareDisposed = true; } });
    expect(bareDisposed).toBe(true);
  });

  it('formatTerminalErrorLine 剥离控制序列与转义符并将换行归一化为 CRLF', () => {
    const raw =
      'boom\x1b[0m\x1b]0;title\x07\x1bPignored\x1b\\\x9b31m\x1bc\x1b(B\x00\x08\nline2\rline3\r\nline4';
    expect(formatTerminalErrorLine(raw)).toBe('\r\n\x1b[31mboom\r\nline2\r\nline3\r\nline4\x1b[0m\r\n');
    expect(formatTerminalErrorLine('plain \x9d0;evil\x9c \x90dcs\x9cerror')).toBe('\r\n\x1b[31mplain  error\x1b[0m\r\n');
  });
});
