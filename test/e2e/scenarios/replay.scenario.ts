import { resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CyberSlotsApi } from '../../../src/shared/ipc';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 归一化事件回放', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('真实 SessionManager 消费提问回放，作答后完成落盘', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;

    const session = await harness.createSession('E2E question replay');
    scope.trackSession(harness, session.id);

    const fixture = resolve('test/snapshots/kimi/question/expected.json');
    await harness.api('sessionPrompt', { sessionId: session.id, text: `REPLAY:${fixture}` });

    const permission = await waitFor(async () => {
      const pending = await harness.api('sessionMessagesTail', session.id, 2);
      return pending.messages.find((message): message is Extract<Awaited<ReturnType<CyberSlotsApi['sessionMessagesTail']>>['messages'][number], { kind: 'ask_user' }> =>
        message.kind === 'ask_user',
      );
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'ask_user permission card from replay fixture',
    });

    await harness.api('sessionAnswerPermission', { sessionId: session.id, requestId: permission.requestId, optionId: 'opt_0_0' });
    expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
    const settledTail = await harness.api('sessionMessagesTail', session.id, 4);
    expect(settledTail.messages.some((message) => message.kind === 'turn_end')).toBe(true);
  });
});
