/**
 * terminalEnv — 交互式 PTY 子进程环境变量构造与净化（零 Electron 运行时依赖）。
 *
 * 采用「单遍拷贝过滤 + 尾部规范键写入」：
 *  - 永不修改调用方传入的 baseEnv；
 *  - 过滤全部非字符串值（修复 @lydell/node-pty _parseEnv 将 undefined 拼为 "KEY=undefined" 的缺陷）；
 *  - 补回 node-pty Unix _sanitizeEnv（仅在 env === process.env 时执行）与 Windows 删继承 TERM；
 *  - 净化宿主 Electron / Snap / GDK / VS Code 变量与外层终端/多路复用器探测键；
 *  - Windows 键比对大小写无关，避免 CreateProcessW 重复键。
 */

import { colorFgBgForScheme, type TerminalColorScheme } from '@shared/terminalTheme';

/** 全平台过滤的会话隔离/尺寸变量（omp 在全平台读取 TMUX/STY；COLUMNS/LINES 会干扰 PTY 尺寸）。 */
const ALL_PLATFORM_SANITIZE_KEYS = new Set([
  'TMUX',
  'TMUX_PANE',
  'STY',
  'COLUMNS',
  'LINES',
]);

/** 仅 POSIX 额外过滤的 node-pty unixTerminal.js:249-262 剩余 3 项变量。 */
const POSIX_ONLY_SANITIZE_KEYS = new Set([
  'WINDOW',
  'WINDOWID',
  'TERMCAP',
]);

/** 借鉴 VS Code sanitizeProcessEnvironment 保留的 5 项 VSCODE_* 变量。 */
const PRESERVED_VSCODE_KEYS = new Set([
  'VSCODE_PORTABLE',
  'VSCODE_SHELL_LOGIN',
  'VSCODE_ENV_REPLACE',
  'VSCODE_ENV_APPEND',
  'VSCODE_ENV_PREPEND',
]);

/** 外层宿主终端与多路复用器身份标识（覆盖主流 CLI 高优先级探测键）。 */
const OUTER_TERMINAL_EXACT_KEYS = new Set([
  // Windows 终端 / ANSICON
  'WT_SESSION',
  'WT_PROFILE_ID',
  'ANSICON',
  // 现代终端模拟器
  'KITTY_WINDOW_ID',
  'KITTY_PID',
  'KITTY_LISTEN_ON',
  'KITTY_PUBLIC_KEY',
  'GHOSTTY_RESOURCES_DIR',
  'GHOSTTY_BIN_DIR',
  'WEZTERM_PANE',
  'WEZTERM_EXECUTABLE',
  'WEZTERM_VERSION',
  'WEZTERM_UNIX_SOCKET',
  'ITERM_SESSION_ID',
  'ITERM_PROFILE',
  'ITERM_PROFILE_NAME',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',
  'TERM_SESSION_ID',
  'ALACRITTY_WINDOW_ID',
  'ALACRITTY_SOCKET',
  'ALACRITTY_LOG',
  // 桌面 / IDE / VTE 终端
  'WARP_SESSION_ID',
  'WARP_TERMINAL_SESSION_UUID',
  'WARP_CLI_AGENT_PROTOCOL_VERSION',
  'ZED_TERM',
  'CURSOR_TRACE_ID',
  'PASEO_TERMINAL_ID',
  'TERMINAL_EMULATOR',
  'TERM_FEATURES',
  'VTE_VERSION',
  'KONSOLE_VERSION',
  'KONSOLE_DBUS_SESSION',
  'KONSOLE_DBUS_WINDOW',
  'GNOME_TERMINAL_SCREEN',
  'GNOME_TERMINAL_SERVICE',
  'TILIX_ID',
  'TERMINATOR_UUID',
  'XTERM_VERSION',
  // Zellij 多路复用器（全平台）
  'ZELLIJ',
  'ZELLIJ_SESSION_NAME',
  'ZELLIJ_PANE_ID',
  'ZELLIJ_VERSION',
  // omp / pi-tui 额外探测的多路复用器与宿主终端标识
  'HERDR_ENV',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'CMUX_WORKSPACE_ID',
  'CMUX_SURFACE_ID',
  'CMUX_REMOTE_TRANSPORT',
  'WMUX',
  'WMUX_SURFACE_ID',
  'ORCA_PANE_KEY',
  'ORCA_WORKTREE_ID',
  'PARADEV_TERMINAL_ID',
  'SUPERSET_TERMINAL_ID',
  'HC_TERMINAL_ID',
  'BYOBU_TERM',
]);

/** 由 CyberSlots 规范接管并在尾部写入（或按语义清空）的环境变量键。 */
const MANAGED_ENV_KEYS = new Set([
  'COLORTERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'COLORFGBG',
]);

function shouldDropEnvKey(key: string, isWin: boolean): boolean {
  // ConEmu* 在全平台大小写无关清洗（Windows 历史常见混写）。
  if (/^CONEMU/i.test(key)) return true;

  const k = isWin ? key.toUpperCase() : key;

  if (MANAGED_ENV_KEYS.has(k)) return true;

  // 1. 平台特化净化。
  if (ALL_PLATFORM_SANITIZE_KEYS.has(k)) return true;
  if (isWin) {
    if (k === 'TERM') return true;
  } else if (POSIX_ONLY_SANITIZE_KEYS.has(k)) {
    return true;
  }

  // 2. 宿主 Electron / 启动器环境净化。
  if (k.startsWith('ELECTRON_')) return true;
  if (k === 'SNAP' || k.startsWith('SNAP_')) return true;
  if (k.startsWith('GDK_PIXBUF_')) return true;
  if (k.startsWith('VSCODE_') && !PRESERVED_VSCODE_KEYS.has(k)) return true;

  // 3. 外层终端与多路复用器探测键净化。
  if (OUTER_TERMINAL_EXACT_KEYS.has(k)) return true;

  return false;
}

export interface BuildTerminalEnvOptions {
  colorScheme?: TerminalColorScheme;
  appVersion?: string;
  platform?: NodeJS.Platform;
}

/** 构造净化后的交互式 PTY 环境变量映射（永不修改传入的 baseEnv）。 */
export function buildTerminalEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: BuildTerminalEnvOptions = {},
): Record<string, string> {
  const isWin = (options.platform ?? process.platform) === 'win32';
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue;
    if (shouldDropEnvKey(key, isWin)) continue;
    env[key] = value;
  }

  // 4. 尾部写入 CyberSlots 规范大写语义键。
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'CyberSlots';

  const version = options.appVersion?.trim();
  if (version) {
    env.TERM_PROGRAM_VERSION = version;
  }

  if (options.colorScheme === 'light' || options.colorScheme === 'dark') {
    env.COLORFGBG = colorFgBgForScheme(options.colorScheme);
  }

  return env;
}
