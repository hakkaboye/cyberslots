import { describe, expect, it } from 'vitest';

import { buildTerminalEnv } from './terminalEnv';

describe('buildTerminalEnv', () => {
  it('永不修改 baseEnv，并过滤全部非字符串值', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      UNDEF_KEY: undefined,
      TERM_PROGRAM: 'iTerm.app',
    };
    const snapshot = { ...base };
    const env = buildTerminalEnv(base, {
      platform: 'linux',
      colorScheme: 'light',
      appVersion: '1.2.3',
    });

    expect(base).toEqual(snapshot);
    expect('UNDEF_KEY' in env).toBe(false);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.COLORTERM).toBe('truecolor');
    expect(env.TERM_PROGRAM).toBe('CyberSlots');
    expect(env.TERM_PROGRAM_VERSION).toBe('1.2.3');
    expect(env.COLORFGBG).toBe('0;15');
  });

  it('POSIX 补回 node-pty 8 项 _sanitizeEnv 并保留 TERM；Windows 删除继承 TERM', () => {
    const base: NodeJS.ProcessEnv = {
      TMUX: '/tmp/tmux',
      TMUX_PANE: '%1',
      STY: '123.pts',
      WINDOW: '2',
      WINDOWID: '999',
      TERMCAP: 'cap',
      COLUMNS: '120',
      LINES: '40',
      TERM: 'xterm-kitty',
    };

    const posix = buildTerminalEnv(base, { platform: 'darwin', colorScheme: 'dark' });
    for (const k of ['TMUX', 'TMUX_PANE', 'STY', 'WINDOW', 'WINDOWID', 'TERMCAP', 'COLUMNS', 'LINES']) {
      expect(k in posix).toBe(false);
    }
    expect(posix.TERM).toBe('xterm-kitty');
    expect(posix.COLORFGBG).toBe('15;0');

    const posixNoScheme = buildTerminalEnv({ COLORFGBG: '15;0' }, { platform: 'linux' });
    expect('COLORFGBG' in posixNoScheme).toBe(false);

    const win = buildTerminalEnv(base, { platform: 'win32', colorScheme: 'light' });
    expect('TERM' in win).toBe(false);
    for (const k of ['TMUX', 'TMUX_PANE', 'STY', 'COLUMNS', 'LINES']) {
      expect(k in win, `win32 should drop ${k}`).toBe(false);
    }
  });

  it('净化 Electron/Snap/GDK/VSCode 与外层终端/多路复用器标识，保留 5 项 VSCODE_* 与关键业务变量', () => {
    const base: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_RENDERER_URL: 'http://localhost:5173',
      SNAP: '/snap/x',
      SNAP_NAME: 'x',
      GDK_PIXBUF_MODULE_FILE: '/tmp/loaders',
      VSCODE_IPC_HOOK_CLI: '/tmp/hook',
      VSCODE_PORTABLE: '/portable',
      VSCODE_SHELL_LOGIN: '1',
      VSCODE_ENV_REPLACE: 'A=1',
      VSCODE_ENV_APPEND: 'B=2',
      VSCODE_ENV_PREPEND: 'C=3',
      WT_SESSION: 'wt',
      WT_PROFILE_ID: 'wp',
      ANSICON: '1',
      ConEmuPID: '42',
      conemuTask: 'cmd',
      KITTY_WINDOW_ID: '1',
      KITTY_PID: '2',
      KITTY_LISTEN_ON: 'unix:/tmp/k',
      KITTY_PUBLIC_KEY: 'pk',
      GHOSTTY_RESOURCES_DIR: '/g',
      GHOSTTY_BIN_DIR: '/gb',
      WEZTERM_PANE: '0',
      WEZTERM_EXECUTABLE: '/w',
      WEZTERM_VERSION: '1',
      WEZTERM_UNIX_SOCKET: '/ws',
      ITERM_SESSION_ID: 'it',
      ITERM_PROFILE: 'p',
      ITERM_PROFILE_NAME: 'pn',
      LC_TERMINAL: 'iTerm2',
      LC_TERMINAL_VERSION: '3',
      TERM_SESSION_ID: 'ts',
      ALACRITTY_WINDOW_ID: '1',
      ALACRITTY_SOCKET: '/a',
      ALACRITTY_LOG: '/al',
      WARP_SESSION_ID: 'ws',
      WARP_TERMINAL_SESSION_UUID: 'wu',
      WARP_CLI_AGENT_PROTOCOL_VERSION: '1',
      ZED_TERM: 'true',
      CURSOR_TRACE_ID: 'ct',
      PASEO_TERMINAL_ID: 'pt',
      TERMINAL_EMULATOR: 'JetBrains-JediTerm',
      TERM_FEATURES: 'T1',
      VTE_VERSION: '7600',
      KONSOLE_VERSION: '240200',
      KONSOLE_DBUS_SESSION: '/s',
      KONSOLE_DBUS_WINDOW: '/w',
      GNOME_TERMINAL_SCREEN: '/gs',
      GNOME_TERMINAL_SERVICE: ':1.0',
      TILIX_ID: 'tl',
      TERMINATOR_UUID: 'tm',
      XTERM_VERSION: '390',
      ZELLIJ: '0',
      ZELLIJ_SESSION_NAME: 'z',
      ZELLIJ_PANE_ID: 'zp',
      ZELLIJ_VERSION: '0.40',
      HERDR_ENV: '1',
      HERDR_PANE_ID: 'w1:p1',
      HERDR_TAB_ID: 't1',
      HERDR_WORKSPACE_ID: 'ws1',
      CMUX_WORKSPACE_ID: 'cw1',
      CMUX_SURFACE_ID: 'cs1',
      CMUX_REMOTE_TRANSPORT: 'ssh',
      WMUX: '1',
      WMUX_SURFACE_ID: 'wsurf',
      ORCA_PANE_KEY: 'ok',
      ORCA_WORKTREE_ID: 'ow',
      PARADEV_TERMINAL_ID: 'pd',
      SUPERSET_TERMINAL_ID: 'ss',
      HC_TERMINAL_ID: 'hc',
      BYOBU_TERM: 'screen',
      NO_COLOR: '1',
      FORCE_COLOR: '1',
      CLICOLOR: '1',
      CLICOLOR_FORCE: '1',
      SSH_AUTH_SOCK: '/tmp/ssh',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost',
      CS_DEV: '1',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CODEX_HOME: '/c',
      ANTHROPIC_API_KEY: 'placeholder',
      OPENAI_API_KEY: 'placeholder',
    };

    const env = buildTerminalEnv(base, { platform: 'linux', colorScheme: 'light' });

    for (const dropped of [
      'ELECTRON_RUN_AS_NODE',
      'ELECTRON_RENDERER_URL',
      'SNAP',
      'SNAP_NAME',
      'GDK_PIXBUF_MODULE_FILE',
      'VSCODE_IPC_HOOK_CLI',
      'WT_SESSION',
      'WT_PROFILE_ID',
      'ANSICON',
      'ConEmuPID',
      'conemuTask',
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
      'ZELLIJ',
      'ZELLIJ_SESSION_NAME',
      'ZELLIJ_PANE_ID',
      'ZELLIJ_VERSION',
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
    ]) {
      expect(dropped in env, `should drop ${dropped}`).toBe(false);
    }

    for (const kept of [
      'VSCODE_PORTABLE',
      'VSCODE_SHELL_LOGIN',
      'VSCODE_ENV_REPLACE',
      'VSCODE_ENV_APPEND',
      'VSCODE_ENV_PREPEND',
      'NO_COLOR',
      'FORCE_COLOR',
      'CLICOLOR',
      'CLICOLOR_FORCE',
      'SSH_AUTH_SOCK',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'CS_DEV',
      'CLAUDE_CODE_USE_BEDROCK',
      'CODEX_HOME',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
    ]) {
      expect(kept in env, `should keep ${kept}`).toBe(true);
    }
  });

  it('Windows 下大小写无关去重写入规范大写键，缺省/空白语义键自动清空继承值', () => {
    const base: NodeJS.ProcessEnv = {
      term: 'xterm-256color',
      colorterm: '24bit',
      term_program: 'WezTerm',
      term_program_version: '9.9.9',
      colorfgbg: '15;0',
      electron_run_as_node: '1',
      wt_session: 'abc',
      vscode_pid: '123',
      vscode_portable: '/p',
    };

    const env = buildTerminalEnv(base, {
      platform: 'win32',
      appVersion: '   ',
    });

    expect('term' in env).toBe(false);
    expect('TERM' in env).toBe(false);
    expect('colorterm' in env).toBe(false);
    expect('term_program' in env).toBe(false);
    expect('term_program_version' in env).toBe(false);
    expect('TERM_PROGRAM_VERSION' in env).toBe(false);
    expect('colorfgbg' in env).toBe(false);
    expect('COLORFGBG' in env).toBe(false);
    expect('electron_run_as_node' in env).toBe(false);
    expect('wt_session' in env).toBe(false);
    expect('vscode_pid' in env).toBe(false);
    expect(env.vscode_portable).toBe('/p');
    expect(env.COLORTERM).toBe('truecolor');
    expect(env.TERM_PROGRAM).toBe('CyberSlots');
  });
});
