import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';

const execFileAsync = promisify(execFile);

describe('E2E 主进程权威隔离', () => {
  it('真实路径、数据目录、日常 Chrome 均拒绝；终端仅放行沙盒内无 owner 或自有会话', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    try {
      await expect(harness.api('fsWrite', '/tmp/harness-escape.txt', 'sentinel', '/')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('dataDirSet', '/tmp/production-data')).rejects.toThrow(/Harness blocked/);
      // 未拥有 owner 与越界 cwd 必须拒绝
      await expect(harness.api('terminalCreate', 'terminal-unowned', harness.paths.demoRepo, 'e2e')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('terminalCreate', 'terminal-escape', '/tmp')).rejects.toThrow(/Harness blocked/);
      // 沙盒 cwd + 自有会话 / 无 owner 均允许建档（terminal.create 返回初始 replay 字符串，空串即正常）并随后精确回收
      const session = await harness.createSession('E2E isolation terminal');
      scope.trackSession(harness, session.id);
      const terminalId = `terminal-owned-${crypto.randomUUID()}`;
      await expect(harness.api('terminalCreate', terminalId, harness.paths.demoRepo, session.id)).resolves.toEqual(expect.any(String));
      const unownedOwnerTerminalId = `terminal-sandbox-${crypto.randomUUID()}`;
      await expect(harness.api('terminalCreate', unownedOwnerTerminalId, harness.paths.demoRepo)).resolves.toEqual(expect.any(String));
      scope.trackTerminal(harness, unownedOwnerTerminalId);
      await expect(harness.api('terminalResize', terminalId, 80, 24)).resolves.toBeUndefined();
      await expect(harness.api('terminalInput', terminalId, '')).resolves.toBeUndefined();
      await expect(harness.api('terminalDispose', terminalId)).resolves.toBeUndefined();
      // dispose 成功后必须立即撤销所有权，后续 input / resize 一律硬拒
      await expect(harness.api('terminalInput', terminalId, 'echo no\n')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('terminalResize', terminalId, 80, 24)).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('terminalInput', 'terminal-never-created', 'echo no\n')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('terminalResize', 'terminal-never-created', 80, 24)).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('terminalDispose', 'terminal-never-created')).rejects.toThrow(/Harness blocked/);
      // 其他权威隔离断言
      await expect(harness.api('attachmentDataUrl', '/etc/hosts')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('fsGitStatus', '/real-project')).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('webExternalCapture', 'any-window')).resolves.toBeNull();
      await expect(harness.api('settingsSet', {
        browserUse: {
          enabled: false,
          mode: 'everyday',
          warmStart: true,
          navWhitelist: [],
          devtoolsWhitelist: [],
          agentTabs: false,
          devtoolsReadPolicy: 'ask',
        },
      })).rejects.toThrow(/Harness blocked/);
      await expect(harness.api('fsWrite', `${harness.paths.demoRepo}/safe.txt`, 'safe', harness.paths.demoRepo)).resolves.toBeUndefined();
    } finally {
      await scope.dispose();
    }
  });

  it('附着已有实例后的启动失败不得回滚关闭原实例', async () => {
    const harness = await Harness.attach();
    const bootId = harness.instance.bootId;
    let failed = false;
    try {
      await execFileAsync(process.execPath, ['scripts/harness/cli.mjs', 'up', '--with-mobile', '--pair', '--profile', harness.paths.profile], {
        cwd: process.cwd(),
        env: process.env,
        timeout: 30_000,
      });
    } catch (error) {
      failed = true;
      expect(String(error)).toContain('--with-remote');
    }
    expect(failed).toBe(true);
    expect((await Harness.attach()).instance.bootId).toBe(bootId);
  });
});
