import { describe, expect, it } from 'vitest';

import type { RemoteMessage, SessionSummary } from '../../rpc/protocol';
import type { MessageWindow } from '../messageWindow';
import { activeTurnDiffFor, resolveMobileTurnPromptIds } from './mobileTurnChanges';

const baseSession: Pick<SessionSummary, 'id' | 'chatMode' | 'cwd' | 'createdAt'> = {
  id: 's1',
  chatMode: 'work',
  cwd: '/repo',
  createdAt: 1000,
};

const u = (id: string, turnId: number, createdAt: number): RemoteMessage =>
  ({ kind: 'user', id, turnId, text: id, createdAt }) as RemoteMessage;

const te = (id: string, turnId: number, createdAt: number): RemoteMessage =>
  ({ kind: 'turn_end', id, turnId, stopReason: 'end_turn', createdAt }) as RemoteMessage;

describe('mobileTurnChanges', () => {
  it('fails closed when chatMode is not work, cwd is missing, createdAt is missing, or sessionId mismatches', () => {
    const win: MessageWindow = { sessionId: 's1', total: 2, start: 0, items: [u('u1', 1, 2000), te('te1', 1, 2500)] };
    expect(resolveMobileTurnPromptIds({ ...baseSession, chatMode: 'chat' }, win).size).toBe(0);
    expect(resolveMobileTurnPromptIds({ ...baseSession, cwd: '' }, win).size).toBe(0);
    expect(resolveMobileTurnPromptIds({ ...baseSession, createdAt: undefined }, win).size).toBe(0);
    expect(resolveMobileTurnPromptIds(baseSession, { ...win, sessionId: 'other' }).size).toBe(0);
  });

  it('splits loaded items at gap.start - start so tail turn_end never binds across an unloaded gap', () => {
    const win: MessageWindow = {
      sessionId: 's1',
      total: 10,
      start: 2,
      // prefix: [u1 (idx 2)] — unloaded gap [3, 8) — tail: [te-mid (idx 8), u2 (idx 9), te2 (idx 10)]
      items: [u('u1', 1, 2000), te('te-mid', 2, 5000), u('u2', 3, 6000), te('te2', 3, 6500)],
      gap: { start: 3, end: 8 },
    };
    const map = resolveMobileTurnPromptIds(baseSession, win);
    expect(map.has('te-mid')).toBe(false);
    expect(map.get('te2')).toBe('u2');
  });

  it('filters activeTurnDiffFor by current sessionId', () => {
    expect(activeTurnDiffFor({ sessionId: 's1', messageId: 'm1', path: '/a' }, 's1')).toEqual({
      messageId: 'm1',
      path: '/a',
    });
    expect(activeTurnDiffFor({ sessionId: 's1', messageId: 'm1', path: '/a' }, 's2')).toBeNull();
    expect(activeTurnDiffFor(null, 's1')).toBeNull();
  });

  it('filters turn prompt ids to only turns present in changedPromptIds', () => {
    const win: MessageWindow = {
      sessionId: 's1',
      total: 4,
      start: 0,
      items: [u('u1', 1, 2000), te('te1', 1, 2500), u('u2', 2, 3000), te('te2', 2, 3500)],
    };
    expect(resolveMobileTurnPromptIds(baseSession, win, new Set()).size).toBe(0);
    expect([...resolveMobileTurnPromptIds(baseSession, win, new Set(['u2'])).entries()]).toEqual([
      ['te2', 'u2'],
    ]);
  });
});
