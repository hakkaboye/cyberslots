import { describe, expect, it } from 'vitest';

import {
  buildTurnPromptIds,
  filterTurnPromptIds,
  isValidTurnChangesMessageId,
  normalizeTurnChangesSummaryResult,
  stringSetsEqual,
  summarizeTurnChangeFiles,
  TURN_CHANGES_MESSAGE_ID_MAX_LEN,
  type TurnChangeFile,
  type TurnPromptMessageLike,
} from './turnChanges';

const user = (
  id: string,
  turnId: number,
  createdAt: number,
  opts: Partial<TurnPromptMessageLike> = {},
): TurnPromptMessageLike => ({
  kind: 'user',
  id,
  turnId,
  createdAt,
  ...opts,
});

const turnEnd = (id: string, turnId: number, createdAt: number): TurnPromptMessageLike => ({
  kind: 'turn_end',
  id,
  turnId,
  createdAt,
});

describe('turnChanges shared contract & buildTurnPromptIds', () => {
  it('binds turn_end.id to the first non-steer user message of each generation', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u1', 1, 1000),
      user('u1-steer', 1, 1100, { steer: true }),
      turnEnd('te1', 1, 1200),
      // Retry / background continuation without a new user message must not inherit u1
      turnEnd('te2', 2, 1300),
      user('u2', 3, 2000),
      turnEnd('te3', 3, 2100),
    ];
    const map = buildTurnPromptIds(msgs, 500);
    expect([...map.entries()]).toEqual([
      ['te1', 'u1'],
      ['te3', 'u2'],
    ]);
  });

  it('prefers candidatesByTurnId when an aborted prompt has no turn_end before the next question', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u-aborted', 1, 1000),
      user('u-real', 2, 2000),
      turnEnd('te-2', 2, 2500),
    ];
    const map = buildTurnPromptIds(msgs, 500);
    expect(map.get('te-2')).toBe('u-real');
  });

  it('suppresses Goal turns (including sentAsGoal placeholder before follow-up steer)', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u-goal', 1, 1000, { sentAsGoal: true }),
      user('u-steer', 1, 1100, { steer: true }),
      turnEnd('te-goal', 1, 1500),
      user('u-normal', 2, 2000),
      turnEnd('te-normal', 2, 2500),
    ];
    const map = buildTurnPromptIds(msgs, 500);
    expect(map.has('te-goal')).toBe(false);
    expect(map.get('te-normal')).toBe('u-normal');
  });

  it('does not fall back to an aborted normal prompt when the matched turnId is a Goal placeholder', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u-aborted', 1, 1000),
      user('u-goal', 2, 2000, { sentAsGoal: true }),
      turnEnd('te-goal', 2, 2500),
    ];
    const map = buildTurnPromptIds(msgs, 500);
    expect(map.has('te-goal')).toBe(false);
  });

  it('excludes inherited fork/engine-switch turns using sessionCreatedAt', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u-old', 1, 1000),
      turnEnd('te-old', 1, 1500),
      user('u-new', 2, 5000),
      turnEnd('te-new', 2, 5500),
    ];
    const map = buildTurnPromptIds(msgs, 3000);
    expect(map.has('te-old')).toBe(false);
    expect(map.get('te-new')).toBe('u-new');
  });

  it('keys by turn_end.id to survive colliding turnIds', () => {
    const msgs: TurnPromptMessageLike[] = [
      user('u1', 1, 1000),
      turnEnd('te-a', 1, 1200),
      user('u2', 1, 2000),
      turnEnd('te-b', 1, 2200),
    ];
    const map = buildTurnPromptIds(msgs, 500);
    expect(map.get('te-a')).toBe('u1');
    expect(map.get('te-b')).toBe('u2');
  });

  it('delegates summarizeTurnChangeFiles to summarizeChanges (tracked !== false only)', () => {
    const files: TurnChangeFile[] = [
      { path: '/a', name: 'a', adds: 5, dels: 2, status: 'modified', tracked: true, diffable: true },
      { path: '/b', name: 'b', adds: 100, dels: 50, status: 'added', tracked: false, diffable: false },
      { path: '/c', name: 'c', adds: 1, dels: 3, status: 'deleted', tracked: true, diffable: true },
    ];
    expect(summarizeTurnChangeFiles(files)).toEqual({ totalAdds: 6, totalDels: 5 });
  });

  it('validates messageId length and non-whitespace rules', () => {
    expect(isValidTurnChangesMessageId('m-1')).toBe(true);
    expect(isValidTurnChangesMessageId('')).toBe(false);
    expect(isValidTurnChangesMessageId('   ')).toBe(false);
    expect(isValidTurnChangesMessageId(123)).toBe(false);
    expect(isValidTurnChangesMessageId('a'.repeat(TURN_CHANGES_MESSAGE_ID_MAX_LEN))).toBe(true);
    expect(isValidTurnChangesMessageId('a'.repeat(TURN_CHANGES_MESSAGE_ID_MAX_LEN + 1))).toBe(false);
  });

  it('normalizes summary payloads, filters prompt maps, and compares string sets', () => {
    expect([...normalizeTurnChangesSummaryResult(null)]).toEqual([]);
    expect([...normalizeTurnChangesSummaryResult({ messageIds: 'u1' })]).toEqual([]);
    expect([
      ...normalizeTurnChangesSummaryResult({ messageIds: ['u1', '   ', 42, 'u1', 'u2'] }),
    ]).toEqual(['u1', 'u2']);

    const raw = new Map([
      ['te1', 'u1'],
      ['te2', 'u2'],
    ]);
    expect([...filterTurnPromptIds(raw, new Set()).entries()]).toEqual([]);
    expect([...filterTurnPromptIds(raw, new Set(['u2'])).entries()]).toEqual([['te2', 'u2']]);
    expect(stringSetsEqual(new Set(['a', 'b']), new Set(['b', 'a']))).toBe(true);
    expect(stringSetsEqual(new Set(['a']), new Set(['b']))).toBe(false);
  });
});
