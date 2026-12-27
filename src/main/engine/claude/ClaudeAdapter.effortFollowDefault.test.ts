/**
 * ClaudeAdapter 思考档位「跟随默认」与清除覆盖回归（P1）：
 *  - 未显选时 spawn 不带 `--effort` 且不发 `/effort`；
 *  - 显式下发 `'max'` 后，`/compact` 与自动重试/内部无参 prompt（`effort === undefined`）均不得抹掉已钉选档位；
 *  - 用户经 `EffortSyncable.setEffort(undefined)` 清回「跟随默认」时清空 `goalRuntime.effort`，
 *    确保后续进程重启（例如子代理配置变更触发换代）不再续传旧 `--effort max`；
 *  - `setEffort('high')` 写入待生效档位，换代重启直带 `--effort high` 且不再重复热切 `/effort`。
 */
import { describe, expect, it } from 'vitest';

import { asEffortSyncable } from '../EngineAdapter';
import { createFakeClaudeSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

describe('ClaudeAdapter — 跟随默认与清除显式思考档位', () => {
  it('未显选时不传 --effort 也不发 /effort；显选 max 后 compact 与无参重试保留，仅显式 setEffort(undefined) 才清空', async () => {
    const writes: string[] = [];
    const session = createFakeClaudeSession({
      onStdinMessage: (msg, proc) => {
        const text = ((msg.message as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '';
        writes.push(text);
        if (text.startsWith('/effort ') || text === '/compact' || text.startsWith('turn ') || text.startsWith('retry ')) {
          proc.pushStdoutJson({ type: 'result', subtype: 'success', is_error: false, usage: {} });
        }
      },
    });

    try {
      await session.start();
      expect(asEffortSyncable(session.adapter)).toBe(session.adapter);

      // 1) 未显选：spawn 参数无 --effort，回合不发 /effort
      expect(session.spawnCalls[0]!.args).not.toContain('--effort');
      await session.adapter.prompt('turn 1');
      expect(writes.some((w) => w.startsWith('/effort '))).toBe(false);

      // 2) 显式选 max：热切发 /effort max
      await session.adapter.prompt('turn 2', undefined, 'max');
      expect(writes.filter((w) => w === '/effort max')).toHaveLength(1);

      // 3) 内部无参重试（effort=undefined）：在活进程上不清空 appliedEffort，也不重发 /effort max
      await session.adapter.prompt('retry 1', undefined, undefined);
      expect(writes.filter((w) => w === '/effort max')).toHaveLength(1);

      // 4) 模拟子代理变更触发换代后走无参重试（effort=undefined）：新进程仍保留 --effort max
      session.adapter.setSubagentModels([
        { slug: 'explorer', description: 'd', prompt: 'p', model: 'sonnet' },
      ]);
      await session.adapter.prompt('retry 2', undefined, undefined);
      expect(session.spawnCalls.length).toBe(2);
      expect(session.spawnCalls[1]!.args.join(' ')).toContain('--effort max');
      expect(writes.filter((w) => w === '/effort max')).toHaveLength(1);

      // 5) 手动 /compact（无 effort 参数）：同样保留 max
      await session.adapter.compact();
      await session.adapter.prompt('turn 3', undefined, 'max');
      expect(writes.filter((w) => w === '/effort max')).toHaveLength(1);

      // 6) 用户通过 setEffort(undefined) 显式清回「跟随默认」并触发换代 → 新进程不再带 --effort
      await session.adapter.setEffort(undefined);
      session.adapter.setSubagentModels([
        { slug: 'explorer', description: 'd', prompt: 'p', model: 'haiku' },
      ]);
      await session.adapter.prompt('turn 4', undefined, undefined);
      expect(session.spawnCalls.length).toBe(3);
      expect(session.spawnCalls[2]!.args).not.toContain('--effort');

      // 7) setEffort('high') 后触发换代 → 直接以 --effort high 启动且不额外发 /effort high
      await session.adapter.setEffort('high');
      session.adapter.setSubagentModels([
        { slug: 'explorer', description: 'd', prompt: 'p', model: 'opus' },
      ]);
      await session.adapter.prompt('turn 5', undefined, 'high');
      expect(session.spawnCalls.length).toBe(4);
      expect(session.spawnCalls[3]!.args.join(' ')).toContain('--effort high');
      expect(writes).not.toContain('/effort high');
    } finally {
      await session.adapter.dispose();
    }
  });

  it('apply_flag_settings 回执决定 hot / next-turn；覆盖/切模型/进程退出均立即结清并防迟到回写 appliedEffort', async () => {
    const ctrls: Array<{ id: string; subtype?: string; settings?: Record<string, unknown> }> = [];
    const prompts: string[] = [];
    const session = createFakeClaudeSession({
      autoAckControl: false,
      onStdinMessage: (msg, proc) => {
        if (msg.type === 'user') {
          const text = ((msg.message as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? '';
          prompts.push(text);
          if (text.startsWith('/effort ') || text.startsWith('after-')) {
            proc.pushStdoutJson({ type: 'result', subtype: 'success', is_error: false, usage: {} });
          }
          return;
        }
        if (msg.type === 'control_request') {
          const req = msg.request as { subtype?: string; settings?: Record<string, unknown> } | undefined;
          const id = String(msg.request_id ?? '');
          ctrls.push({ id, subtype: req?.subtype, settings: req?.settings });
          if (req?.subtype === 'initialize' || req?.settings?.effortLevel === 'high') {
            proc.pushStdoutJson({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {} } });
          } else if (req?.settings?.effortLevel === 'max') {
            proc.pushStdoutJson({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'unsupported' } });
          }
          // 'medium' / 'low' 刻意不立即回执，验证覆盖/切模型/退出结算
        }
      },
    });

    try {
      await session.start();
      await expect(session.adapter.setEffort('high')).resolves.toBe('hot');
      await expect(session.adapter.setEffort('max')).resolves.toBe('next-turn');
      await expect(session.adapter.setEffort(undefined)).resolves.toBe('next-turn');

      const pendingMedium = session.adapter.setEffort('medium');
      const medCtrl = ctrls.find((c) => c.settings?.effortLevel === 'medium')!;
      expect(medCtrl.subtype).toBe('apply_flag_settings');
      await expect(session.adapter.setEffort(undefined)).resolves.toBe('next-turn');
      session.process()!.pushStdoutJson({
        type: 'control_response',
        response: { subtype: 'success', request_id: medCtrl.id, response: {} },
      });
      await expect(pendingMedium).resolves.toBe('next-turn');

      // 迟到 ACK 未污染 appliedEffort：后续 prompt('after-clear', ..., 'medium') 仍会补发 /effort medium
      await session.adapter.prompt('after-clear', undefined, 'medium');
      expect(prompts).toContain('/effort medium');

      // setModel 使在途 apply_flag_settings 失效
      const pendingLow = session.adapter.setEffort('low');
      const lowCtrl = ctrls.find((c) => c.settings?.effortLevel === 'low')!;
      await session.adapter.setModel('opus');
      session.process()!.pushStdoutJson({
        type: 'control_response',
        response: { subtype: 'success', request_id: lowCtrl.id, response: {} },
      });
      await expect(pendingLow).resolves.toBe('next-turn');

      // 进程异常退出立刻结清挂起的 effort 推送（不等 8s 超时）
      const pendingExit = session.adapter.setEffort('high');
      const pendingExitPromise = Promise.race([
        pendingExit,
        new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 200)),
      ]);
      // 注意：此处用 'low' 避免 fake CLI 自动回执 'high'
      const pendingExitLow = session.adapter.setEffort('low');
      session.process()!.emitExit(1, null);
      await expect(pendingExitLow).resolves.toBe('next-turn');
      await expect(pendingExitPromise).resolves.toBe('hot');
    } finally {
      await session.adapter.dispose();
    }
  });
});
