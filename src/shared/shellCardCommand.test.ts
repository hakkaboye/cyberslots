import { describe, expect, it } from 'vitest';

import { resolveShellCardCommand } from './shellCardCommand';
import { toolLabel } from './turnFold';

describe('resolveShellCardCommand & ToolRow 严格口径一致', () => {
  it('区分 rawCommand / hiddenCommand / canHideCd / displayedCommand，且 showRaw 不隐藏切换按钮', () => {
    const cwd = '/repo';
    const raw = 'cd /repo && echo ok';
    const msg = { title: 'bash', toolKind: 'execute', toolName: 'bash', content: { command: raw } };

    const hidden = resolveShellCardCommand(msg, raw, cwd, false);
    expect(hidden).toEqual({
      rawCommand: raw,
      hiddenCommand: 'echo ok',
      canHideCd: true,
      displayedCommand: 'echo ok',
      displayTitle: 'echo ok',
    });

    const shownRaw = resolveShellCardCommand(msg, raw, cwd, true);
    expect(shownRaw).toEqual({
      rawCommand: raw,
      hiddenCommand: 'echo ok',
      canHideCd: true,
      displayedCommand: raw,
      displayTitle: 'echo ok',
    });
  });

  it('cmd 为 undefined 时保持 hiddenCommand/displayedCommand 为 undefined', () => {
    const res = resolveShellCardCommand(
      { title: 'npm test', toolKind: 'execute', toolName: 'bash' },
      undefined,
      '/repo',
    );
    expect(res).toEqual({
      rawCommand: undefined,
      hiddenCommand: undefined,
      canHideCd: false,
      displayedCommand: undefined,
      displayTitle: 'npm test',
    });
  });

  it('回执 descriptionCommand 可挽救裸 bash 标题（有无 cwd 均可）', () => {
    const msg = { title: 'bash', toolKind: 'execute', toolName: 'bash' };
    expect(resolveShellCardCommand(msg, 'cd /repo && npm test', '/repo').displayTitle).toBe('npm test');
    expect(resolveShellCardCommand(msg, 'npm test', undefined).displayTitle).toBe('npm test');
  });

  it('ToolRow ≡ ShellCard.displayTitle ≡ displayedCommand（POSIX /d/repo 与 d:/repo、多行、$ ）', () => {
    const posixD = '/d/repo';
    const winCmd = 'cd d:/repo && echo ok';
    const msg = {
      kind: 'tool_call' as const,
      id: 'tc-win',
      turnId: 1,
      title: winCmd,
      toolKind: 'execute',
      toolName: 'bash',
      content: { command: winCmd },
    };
    expect(toolLabel(msg, { cwd: posixD })).toEqual({ verb: 'Ran', object: winCmd });
    expect(resolveShellCardCommand(msg, winCmd, posixD).displayTitle).toBe(winCmd);
    expect(resolveShellCardCommand(msg, winCmd, posixD).displayedCommand).toBe(winCmd);
    expect(resolveShellCardCommand(msg, winCmd, posixD).canHideCd).toBe(false);

    // `$ ` 提示符在标题层清洗，展开区 Command 仍保守保留
    const promptCmd = '$ cd /repo && echo hi';
    const promptMsg = {
      kind: 'tool_call' as const,
      id: 'tc-prompt',
      turnId: 1,
      title: promptCmd,
      toolKind: 'execute',
      toolName: 'bash',
      content: { command: promptCmd },
    };
    expect(toolLabel(promptMsg, { cwd: '/repo' })).toEqual({ verb: 'Ran', object: 'echo hi' });
    expect(resolveShellCardCommand(promptMsg, promptCmd, '/repo')).toMatchObject({
      displayTitle: 'echo hi',
      displayedCommand: promptCmd,
      canHideCd: false,
    });

    // 多行命令：ToolRow 取首行，ShellCard 标题保留多行
    const multi = 'echo line1\necho line2';
    const multiMsg = {
      kind: 'tool_call' as const,
      id: 'tc-multi',
      turnId: 1,
      title: multi,
      toolKind: 'execute',
      toolName: 'bash',
      content: { command: multi },
    };
    expect(toolLabel(multiMsg)).toEqual({ verb: 'Ran', object: 'echo line1' });
    expect(resolveShellCardCommand(multiMsg, multi, undefined).displayTitle).toBe(multi);
  });
});
