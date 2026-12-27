import { describe, expect, it } from 'vitest';

import { assertTurnChangeIpcArgs, assertTurnChangeRpcParams } from './turnChangeIsolation';
import { IPC } from '@shared/ipc';

function deny(target: string, reason: string): never {
  throw new Error(`DENY:${target}:${reason}`);
}

describe('turnChangeIsolation', () => {
  it('ignores unrelated IPC/RPC channels', () => {
    const sandbox = () => {
      throw new Error('should not be called');
    };
    expect(() => assertTurnChangeIpcArgs(IPC.sessionChangesList, ['s1'], deny, sandbox)).not.toThrow();
    expect(() => assertTurnChangeRpcParams('session.changesList', { sessionId: 's1' }, deny, sandbox)).not.toThrow();
  });

  it('rejects empty, whitespace-only, or oversized messageId', () => {
    const sandbox = () => true;
    expect(() => assertTurnChangeIpcArgs(IPC.sessionTurnChanges, ['s1', '   '], deny, sandbox)).toThrow('invalid turn changes messageId');
    expect(() => assertTurnChangeIpcArgs(IPC.sessionTurnChanges, ['s1', 'x'.repeat(129)], deny, sandbox)).toThrow('invalid turn changes messageId');
    expect(() => assertTurnChangeRpcParams('session.turnChanges', { sessionId: 's1', messageId: '' }, deny, sandbox)).toThrow('invalid turn changes messageId');
  });

  it('validates args[2] for IPC sessionTurnFileDiff and params.path for RPC session.turnFileDiff', () => {
    const seen: string[] = [];
    const sandbox = (_target: string, rawPath: string) => {
      seen.push(rawPath);
    };
    assertTurnChangeIpcArgs(IPC.sessionTurnFileDiff, ['s1', 'm1', '/sandbox/a.ts'], deny, sandbox);
    assertTurnChangeRpcParams('session.turnFileDiff', { sessionId: 's1', messageId: 'm1', path: '/sandbox/b.ts' }, deny, sandbox);
    expect(seen).toEqual(['/sandbox/a.ts', '/sandbox/b.ts']);

    expect(() => assertTurnChangeIpcArgs(IPC.sessionTurnFileDiff, ['s1', 'm1', 'a\0b'], deny, sandbox)).toThrow('missing turn file diff path');
    expect(() => assertTurnChangeRpcParams('session.turnFileDiff', { sessionId: 's1', messageId: 'm1', path: '' }, deny, sandbox)).toThrow('missing turn file diff path');
  });
});
