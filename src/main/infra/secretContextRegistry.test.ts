/**
 * secretContextRegistry 单测（Wave 4 Step 4.1）：
 * 验证跨层 `SecretContextId` 数学单射零碰撞、`taintedGen` 单调递增、
 * `onTainted` 同步触发与隔离错误传播、`preloadError` 失活集合及 `releaseContext` 语义。
 */

import { describe, expect, it, vi } from 'vitest';

import {
  SecretContextRegistry,
  formatBuiltinIsolatedPartition,
  formatBuiltinSecretContextId,
  formatManagedSecretContextId,
  isIsolatedAgentPartition,
} from './secretContextRegistry';

describe('SecretContextRegistry & injective SecretContextId formatting', () => {
  it('冒号分隔 + encodeURIComponent 保证跨会话与具名/一次性分区数学单射零碰撞', () => {
    const p1 = formatBuiltinIsolatedPartition('a-b', { kind: 'named', name: 'c' });
    const p2 = formatBuiltinIsolatedPartition('a', { kind: 'named', name: 'b-c' });
    expect(p1).not.toBe(p2);
    expect(p1).toBe('iso-agent-n:a-b:c');
    expect(p2).toBe('iso-agent-n:a:b-c');

    const pColon1 = formatBuiltinIsolatedPartition('a:b', { kind: 'named', name: 'c' });
    const pColon2 = formatBuiltinIsolatedPartition('a', { kind: 'named', name: 'b:c' });
    expect(pColon1).not.toBe(pColon2);
    expect(pColon1).toBe('iso-agent-n:a%3Ab:c');
    expect(pColon2).toBe('iso-agent-n:a:b%3Ac');

    const pNamed = formatBuiltinIsolatedPartition('child-1', { kind: 'named', name: 'auth' });
    const pEph = formatBuiltinIsolatedPartition('child-1', { kind: 'ephemeral', seq: 1 });
    expect(pNamed).toBe('iso-agent-n:child-1:auth');
    expect(pEph).toBe('iso-agent-e:child-1:1');
    expect(pNamed).not.toBe(pEph);
    expect(isIsolatedAgentPartition(pNamed)).toBe(true);
    expect(isIsolatedAgentPartition(pEph)).toBe(true);
    expect(isIsolatedAgentPartition('persist:browser-abc')).toBe(false);

    const m1 = formatManagedSecretContextId('a-b', '  c  ');
    const m2 = formatManagedSecretContextId('a', 'b-c');
    expect(m1).not.toBe(m2);
    expect(formatManagedSecretContextId('s1', ' auth ')).toBe(formatManagedSecretContextId('s1', 'auth'));

    expect(formatBuiltinSecretContextId(pNamed)).toBe('builtin:iso-agent-n:child-1:auth');
  });

  it('markTainted 同步递增 taintedGeneration 并广播全部监听器，releaseContext 递增代次并回收状态', () => {
    const reg = new SecretContextRegistry();
    expect(reg.hasAnyTaintedContext()).toBe(false);
    expect(reg.taintedGeneration()).toBe(0);

    const events: string[] = [];
    const unsub1 = reg.onTainted((id) => {
      events.push(`l1:${id}`);
      throw new Error('listener-boom');
    });
    const unsub2 = reg.onTainted((id, meta) => {
      events.push(`l2:${id}:${meta.reason}`);
    });
    const onReleased = vi.fn();
    reg.onReleased(onReleased);

    const ctx = formatBuiltinSecretContextId(
      formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'login' }),
    );
    const gen1 = reg.markTainted(ctx, { sessionId: 's1', origin: 'https://auth.example', reason: 'secret-fill' });
    expect(gen1).toBe(1);
    expect(reg.taintedGeneration()).toBe(1);
    expect(reg.isContextTainted(ctx)).toBe(true);
    expect(reg.hasAnyTaintedContext()).toBe(true);
    expect(reg.taintedContextIds()).toEqual([ctx]);
    expect(events).toEqual([`l1:${ctx}`, `l2:${ctx}:secret-fill`]);

    reg.markPreloadError(ctx);
    expect(reg.hasPreloadError(ctx)).toBe(true);

    // releaseContext 同时清理 taint 与 preloadError 并递增 generation（防跨 release 重放）
    expect(reg.releaseContext(ctx)).toBe(true);
    expect(reg.taintedGeneration()).toBe(2);
    expect(reg.isContextTainted(ctx)).toBe(false);
    expect(reg.hasAnyTaintedContext()).toBe(false);
    expect(reg.hasPreloadError(ctx)).toBe(false);
    expect(onReleased).toHaveBeenCalledWith(ctx);

    // 重复 release 幂等不增代次
    expect(reg.releaseContext(ctx)).toBe(false);
    expect(reg.taintedGeneration()).toBe(2);

    unsub1();
    unsub2();
  });
});
