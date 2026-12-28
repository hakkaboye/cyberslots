import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  resolveTurnWindow,
  runTurnChangesQuery,
  runTurnChangesSummary,
  runTurnFileDiff,
  type TurnChangesHost,
} from './changeTrackerTurnChanges';
import { MAX_TURNS, type SessionState } from './changeTrackerTypes';

const T1 = 'a'.repeat(40);
const T2 = 'b'.repeat(40);
const T3 = 'c'.repeat(40);

function makeState(partial: Partial<SessionState> = {}): SessionState {
  return {
    baselineHash: T1,
    touched: new Map(),
    accepted: new Map(),
    marks: [],
    turns: [],
    auditTurns: [],
    suspectTurns: [],
    evidence: new Map(),
    lastWriteHash: new Map(),
    protectedUntracked: new Set(),
    confirmedCreated: new Set(),
    confirmedCreatedMeta: new Map(),
    linked: new Map(),
    nextTurnSeq: 1,
    ...partial,
  };
}

function makeHost(state: SessionState, overrides: Partial<TurnChangesHost> = {}): TurnChangesHost {
  const sessions = new Map<string, SessionState>([['s1', state]]);
  return {
    sessions,
    deleted: new Set(),
    pendingTurns: new Map(),
    closedPendings: new Map(),
    scanningPendings: new Map(),
    inFlightTurnStarts: new Map(),
    closedInFlightStarts: new Map(),
    awaitRebind: async () => {},
    ensureLoaded: () => {},
    ensureCanonicalPaths: () => {},
    state: () => state,
    shadowCheckForRoot: () => ({ refusal: null, unavailable: false }),
    readSnapshotPairReadOnly: async () => ({
      status: 'ok',
      before: { status: 'ok', content: 'old' },
      after: { status: 'ok', content: 'new' },
    }),
    isHeavyShadowExcludedRel: () => false,
    isShadowBinarySkippedRel: () => false,
    canonicalAbs: (root, rawPath) => join(root, rawPath),
    relOf: (_root, abs) => abs,
    ...overrides,
  };
}

describe('changeTrackerTurnChanges', () => {
  it('short-circuits destructive refusals to shadow-disabled while keeping repo-too-large readable', async () => {
    const s = makeState({
      marks: [{ messageId: 'm1', hash: T1, ts: 1000, turnSeq: 1 }],
      turns: [
        {
          before: T1,
          after: T2,
          files: ['a.ts'],
          turnSeq: 1,
          ts: 1200,
          stats: {
            'a.ts': { adds: 2, dels: 1, status: 'modified', afterHash: null, tier: 'E2', verified: true },
          },
        },
      ],
    });
    const driveRootHost = makeHost(s, {
      shadowCheckForRoot: () => ({ refusal: { reason: 'drive-root' }, unavailable: true }),
    });
    expect((await runTurnChangesQuery(driveRootHost, 's1', '/repo', 'm1')).status).toBe('shadow-disabled');

    const repoTooLargeHost = makeHost(s, {
      shadowCheckForRoot: () => ({ refusal: { reason: 'repo-too-large' }, unavailable: true }),
    });
    const readable = await runTurnChangesQuery(repoTooLargeHost, 's1', '/repo', 'm1');
    expect(readable.status).toBe('ok');
    expect(readable.files).toHaveLength(1);
    expect(readable.files[0]?.diffable).toBe(true);
  });

  it('reports expired when MAX_TURNS trimmed turnSeq, and transient-shadow-error in sequential fallback if not expired', async () => {
    const turns = Array.from({ length: MAX_TURNS }, (_, i) => ({
      before: T1,
      after: T2,
      files: [],
      turnSeq: 10 + i,
      ts: 10_000 + i * 10,
    }));
    const s = makeState({
      marks: [
        { messageId: 'm-old', hash: T1, ts: 1000, turnSeq: 5 },
        { messageId: 'm-kept', hash: T1, ts: 2000, turnSeq: 12 },
      ],
      turns,
      nextTurnSeq: 220,
    });
    const host = makeHost(s, {
      shadowCheckForRoot: () => ({ refusal: { reason: 'scan-timeout' }, unavailable: true }),
    });
    const expired = await resolveTurnWindow(host, 's1', '/repo', s, 'm-old');
    expect(expired.status).toBe('expired');
    expect(expired.degradedReason).toBe('too-many-turns');

    const sNotExpired = makeState({
      marks: [{ messageId: 'm-new', hash: T1, ts: 99_000, turnSeq: 250 }],
      turns,
      nextTurnSeq: 251,
    });
    const hostTransient = makeHost(sNotExpired, {
      shadowCheckForRoot: () => ({ refusal: { reason: 'scan-timeout' }, unavailable: true }),
    });
    const transient = await resolveTurnWindow(hostTransient, 's1', '/repo', sNotExpired, 'm-new');
    expect(transient.status).toBe('no-record');
    expect(transient.degradedReason).toBe('transient-shadow-error');
  });

  it('merges multi-record stats, requires every record for formatting, detects multi-record-gap, and supports legacy !t.stats', async () => {
    const s = makeState({
      marks: [{ messageId: 'm1', hash: T1, ts: 1000, turnSeq: 1 }],
      turns: [
        {
          before: T1,
          after: T2,
          files: ['a.ts'],
          turnSeq: 1,
          ts: 1100,
          stats: {
            'a.ts': { adds: 3, dels: 0, status: 'added', afterHash: null, tier: 'E2', fmtAdds: 1, fmtDels: 0, fmtOnly: false, verified: true },
          },
        },
        {
          before: T3,
          after: T2,
          files: ['a.ts'],
          turnSeq: 1,
          ts: 1200,
          stats: {
            'a.ts': { adds: 1, dels: 2, status: 'deleted', afterHash: null, tier: 'E2', verified: false },
          },
        },
      ],
      linked: new Map([['child', 'c1']]),
    });
    const host = makeHost(s);
    const res = await runTurnChangesQuery(host, 's1', '/repo', 'm1');
    expect(res.status).toBe('ok');
    expect(res.hasLinkedExcluded).toBe(true);
    expect(res.degradedReason).toBe('multi-record-gap');
    expect(res.files[0]).toMatchObject({
      adds: 4,
      dels: 2,
      status: 'modified',
      netNoop: true,
      verified: false,
    });
    expect(res.files[0]?.formatting).toBeUndefined();

    const legacy = makeState({
      marks: [{ messageId: 'm-leg', hash: T1, ts: 1000, turnSeq: 1 }],
      turns: [{ before: T1, after: T2, files: ['old.ts'], turnSeq: 1, ts: 1100 }],
    });
    const legacyRes = await runTurnChangesQuery(makeHost(legacy), 's1', '/repo', 'm-leg');
    expect(legacyRes.degradedReason).toBe('legacy-no-stats');
    expect(legacyRes.files[0]?.confidence).toBe('legacy');
  });

  it('maps non-ok window states to TurnFileDiffResult.missing and refuses outside-root reads', async () => {
    const s = makeState();
    const host = makeHost(s, {
      shadowCheckForRoot: () => ({ refusal: { reason: 'too-large' }, unavailable: true }),
    });
    expect((await runTurnFileDiff(host, 's1', '/repo', 'm1', '/repo/a.ts')).missing).toBe('shadow-unavailable');

    const noSnapHost = makeHost(s);
    expect((await runTurnFileDiff(noSnapHost, 's1', '/repo', 'm-missing', '/repo/a.ts')).missing).toBe('no-snapshot');

    const spy = vi.fn(async () => ({
      status: 'ok' as const,
      before: { status: 'missing' as const },
      after: { status: 'missing' as const },
    }));
    const okState = makeState({
      marks: [{ messageId: 'm1', hash: T1, ts: 1000, turnSeq: 1 }],
      turns: [
        {
          before: T1,
          after: T2,
          files: ['a.ts'],
          turnSeq: 1,
          ts: 1200,
          stats: { 'a.ts': { adds: 1, dels: 0, status: 'modified', afterHash: null, tier: 'E2' } },
        },
      ],
    });
    const okHost = makeHost(okState, { readSnapshotPairReadOnly: spy });
    const noop = await runTurnFileDiff(okHost, 's1', '/repo', 'm1', '/repo/a.ts');
    expect(noop).toEqual({ path: join('/repo', 'a.ts'), before: null, after: null, netNoop: true });
    expect(spy).toHaveBeenCalledTimes(1);

    // outside-root refusal when resolved bucket escapes its turnRoot
    const escapedState = makeState({
      marks: [{ messageId: 'm-esc', hash: T1, ts: 1000, turnSeq: 1 }],
      turns: [
        {
          before: T1,
          after: T2,
          files: ['../escape.ts'],
          turnSeq: 1,
          ts: 1200,
          stats: { '../escape.ts': { adds: 1, dels: 0, status: 'modified', afterHash: null, tier: 'E2' } },
        },
      ],
    });
    const escapedHost = makeHost(escapedState, {
      canonicalAbs: () => '/outside/escape.ts',
    });
    expect((await runTurnFileDiff(escapedHost, 's1', '/repo', 'm-esc', '/outside/escape.ts')).missing).toBe('outside-root');
  });

  it('snapshots oldestMarkTs before await resolveCreatedAt and ignores concurrent marks clear', async () => {
    const marks = Array.from({ length: 100 }, (_, i) => ({
      messageId: `m${i}`,
      hash: T1,
      ts: 5000 + i * 10,
      turnSeq: i + 1,
    }));
    const s = makeState({ marks });
    const host = makeHost(s);
    const cleared = await resolveTurnWindow(host, 's1', '/repo', s, 'missing-old', async () => {
      s.marks.length = 0;
      return 1000;
    });
    expect(cleared.status).toBe('no-snapshot');
  });

  it('does not falsely flag historical pure-Q&A mark unsettled when a newer turn has seq === undefined', async () => {
    const s = makeState({
      marks: [{ messageId: 'm-qa', hash: T1, ts: 1000, turnSeq: 1 }],
      nextTurnSeq: 2,
    });
    const host = makeHost(s, {
      inFlightTurnStarts: new Map([
        [
          's1',
          {
            id: Symbol('inf'),
            root: '/repo',
            createdAt: 2000,
            allowUnattributed: false,
            opaqueWrites: false,
            anySuccessfulMutation: false,
            hasMutation: false,
            mutationTools: new Set(),
            shellNamed: new Set(),
            files: new Set(),
          },
        ],
      ]),
    });
    expect((await resolveTurnWindow(host, 's1', '/repo', s, 'm-qa')).status).toBe('no-record');
  });

  it('summarizes only marks with non-netNoop recorded file changes and respects destructive refusal', async () => {
    const s = makeState({
      marks: [
        { messageId: 'm-qa', hash: T1, ts: 1000, turnSeq: 1 },
        { messageId: 'm-noop', hash: T1, ts: 2000, turnSeq: 2 },
        { messageId: 'm-edit', hash: T1, ts: 3000, turnSeq: 3 },
        { messageId: 'm-edit', hash: T1, ts: 3001, turnSeq: 3 },
        { messageId: 'm-mixed', hash: T1, ts: 4000, turnSeq: 4 },
        { messageId: 'm-legacy', hash: T1, ts: 5000 },
        { messageId: 'm-empty-stats', hash: T1, ts: 6000, turnSeq: 6 },
      ],
      turns: [
        {
          before: T1,
          after: T2,
          files: ['tmp.ts'],
          turnSeq: 2,
          ts: 2100,
          stats: { 'tmp.ts': { adds: 5, dels: 0, status: 'added', afterHash: 'h1', tier: 'E2' } },
        },
        {
          before: T2,
          after: T1,
          files: ['tmp.ts'],
          turnSeq: 2,
          ts: 2200,
          stats: { 'tmp.ts': { adds: 0, dels: 5, status: 'deleted', afterHash: null, tier: 'E2' } },
        },
        {
          before: T1,
          after: T2,
          files: ['a.ts'],
          turnSeq: 3,
          ts: 3100,
          stats: { 'a.ts': { adds: 2, dels: 1, status: 'modified', afterHash: 'h2', tier: 'E2' } },
        },
        {
          before: T1,
          after: T2,
          files: ['tmp2.ts', 'b.ts'],
          turnSeq: 4,
          ts: 4100,
          stats: {
            'tmp2.ts': { adds: 1, dels: 0, status: 'added', afterHash: 'h3', tier: 'E2' },
            'b.ts': { adds: 1, dels: 0, status: 'modified', afterHash: 'h4', tier: 'E2' },
          },
        },
        {
          before: T2,
          after: T1,
          files: ['tmp2.ts'],
          turnSeq: 4,
          ts: 4200,
          stats: { 'tmp2.ts': { adds: 0, dels: 1, status: 'deleted', afterHash: null, tier: 'E2' } },
        },
        {
          before: T1,
          after: T2,
          files: ['legacy.ts'],
          ts: 5200,
        },
        {
          before: T1,
          after: T2,
          files: [],
          turnSeq: 6,
          ts: 6100,
          stats: {},
        },
      ],
    });
    const host = makeHost(s);
    expect(await runTurnChangesSummary(host, 's1', '/repo')).toEqual({
      messageIds: ['m-edit', 'm-mixed', 'm-legacy'],
    });

    const disabledHost = makeHost(s, {
      shadowCheckForRoot: () => ({
        refusal: { reason: 'too-large', path: '/repo', measured: 999, limit: 100 } as never,
        unavailable: true,
      }),
    });
    expect(await runTurnChangesSummary(disabledHost, 's1', '/repo')).toEqual({ messageIds: [] });

    const transientHost = makeHost(s, {
      shadowCheckForRoot: () => ({
        refusal: { reason: 'spawn-failed', path: '/repo' } as never,
        unavailable: true,
      }),
    });
    expect(await runTurnChangesSummary(transientHost, 's1', '/repo')).toEqual({
      messageIds: ['m-edit', 'm-mixed', 'm-legacy'],
    });
  });
});
