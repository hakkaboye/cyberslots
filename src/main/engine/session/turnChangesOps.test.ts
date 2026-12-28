import { describe, expect, it, vi } from 'vitest';

import {
  runSessionTurnChanges,
  runSessionTurnChangesSummary,
  runSessionTurnFileDiff,
  type TurnChangesOpsHost,
} from './turnChangesOps';
import type { SessionMeta } from '@shared/types';
import type { LiveSession } from './sessionTypes';

function makeMeta(partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    ...partial,
  };
}

function makeHost(meta: SessionMeta | undefined): {
  host: TurnChangesOpsHost;
  turnChanges: ReturnType<typeof vi.fn>;
  turnChangesSummary: ReturnType<typeof vi.fn>;
  turnFileDiff: ReturnType<typeof vi.fn>;
} {
  const turnChanges = vi.fn(async (_sid: string, _root: string, messageId: string) => ({
    status: 'ok' as const,
    messageId,
    files: [],
    totalAdds: 0,
    totalDels: 0,
  }));
  const turnChangesSummary = vi.fn(async () => ({ messageIds: ['m1'] }));
  const turnFileDiff = vi.fn(async (_sid: string, _root: string, _messageId: string, absPath: string) => ({
    path: absPath,
    before: 'a',
    after: 'b',
  }));
  const sessions = new Map<string, LiveSession>();
  if (meta) sessions.set(meta.id, { meta } as LiveSession);
  return {
    host: {
      sessions,
      changes: { turnChanges, turnChangesSummary, turnFileDiff },
      messageStore: {},
      effectiveWorkspaceRoots: (m) => [m.cwd],
    },
    turnChanges,
    turnChangesSummary,
    turnFileDiff,
  };
}

describe('turnChangesOps', () => {
  it('excludes chat, sidechat, race, and missing cwd sessions', async () => {
    for (const meta of [
      makeMeta({ chatMode: 'chat' }),
      makeMeta({ sidechat: true }),
      makeMeta({ raceId: 'r1' }),
      makeMeta({ derivedKind: 'xagent' }),
      makeMeta({ derivedKind: 'raceRole' }),
      makeMeta({ cwd: '' }),
    ]) {
      const { host, turnChanges, turnChangesSummary, turnFileDiff } = makeHost(meta);
      expect((await runSessionTurnChanges(host, meta.id, 'm1')).status).toBe('no-snapshot');
      expect(await runSessionTurnChangesSummary(host, meta.id)).toEqual({ messageIds: [] });
      expect((await runSessionTurnFileDiff(host, meta.id, 'm1', '/repo/a.ts')).missing).toBe('no-snapshot');
      expect(turnChanges).not.toHaveBeenCalled();
      expect(turnChangesSummary).not.toHaveBeenCalled();
      expect(turnFileDiff).not.toHaveBeenCalled();
    }
  });

  it('rejects invalid messageId and paths outside workspace root', async () => {
    const { host, turnFileDiff } = makeHost(makeMeta());
    expect((await runSessionTurnChanges(host, 's1', '   ')).status).toBe('no-snapshot');
    expect((await runSessionTurnFileDiff(host, 's1', 'm1', 'relative/a.ts')).missing).toBe('outside-root');
    expect((await runSessionTurnFileDiff(host, 's1', 'm1', '/etc/passwd')).missing).toBe('outside-root');
    expect(turnFileDiff).not.toHaveBeenCalled();

    const ok = await runSessionTurnFileDiff(host, 's1', 'm1', '/repo/src/a.ts');
    expect(ok).toEqual({ path: '/repo/src/a.ts', before: 'a', after: 'b' });
    expect(turnFileDiff).toHaveBeenCalledTimes(1);
    expect(await runSessionTurnChangesSummary(host, 's1')).toEqual({ messageIds: ['m1'] });
  });
});
