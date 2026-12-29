import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  probePiVersion: vi.fn(() => '1.6.0'),
  probePiVersionAsync: vi.fn(async () => '1.6.0'),
  resolvePiCli: vi.fn(() => ({ command: 'pi', args: [], label: 'pi', installType: 'native' as const })),
  resolvePiCliAsync: vi.fn(async () => ({ command: 'pi', args: [], label: 'pi', installType: 'native' as const })),
  resolveSystemNodeAsync: vi.fn(async () => '/usr/bin/node'),
}));

vi.mock('./pi/resolvePi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pi/resolvePi')>();
  return {
    ...actual,
    probePiVersion: mocks.probePiVersion,
    probePiVersionAsync: mocks.probePiVersionAsync,
    resolvePiCli: mocks.resolvePiCli,
    resolvePiCliAsync: mocks.resolvePiCliAsync,
  };
});

vi.mock('./systemNode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./systemNode')>();
  return {
    ...actual,
    resolveSystemNodeAsync: mocks.resolveSystemNodeAsync,
  };
});

import type { UnifiedMessage } from '@shared/types';
import { resetMainActivity, takeActivitySummary } from '../system/mainActivity';
import { MessageStore } from './messageStore';
import { probeOpencodeVersionAsync } from './opencode/resolveOpencode';
import { FakePiChannel } from './pi/fixtures/fakeChannel';
import { PiAdapter } from './pi/PiAdapter';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('engine warm-up async resolution & sync cold-load visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMainActivity();
  });

  afterEach(() => {
    resetMainActivity();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('PiAdapter.start uses async version probe and async CLI resolution without sync spawn helpers', async () => {
    const sessionDir = makeTempDir('cs-pi-async-');
    const channel = new FakePiChannel();
    const adapter = new PiAdapter(
      {
        cwd: sessionDir,
        sessionDir,
        permissionMode: 'default',
        turnTimeoutMin: 0,
        createChannel: (opts) => channel.attach(opts),
      },
      () => undefined,
    );

    await adapter.start();
    expect(mocks.probePiVersionAsync).toHaveBeenCalledTimes(1);
    expect(mocks.resolvePiCliAsync).toHaveBeenCalledTimes(1);
    expect(mocks.probePiVersion).not.toHaveBeenCalled();
    expect(mocks.resolvePiCli).not.toHaveBeenCalled();
    await adapter.dispose();
  });

  it('probeOpencodeVersionAsync pre-warms resolveSystemNodeAsync before probing CLI', async () => {
    await probeOpencodeVersionAsync().catch(() => undefined);
    expect(mocks.resolveSystemNodeAsync).toHaveBeenCalledWith('OPENCODE_NODE');
  });

  it('MessageStore.get sync cold load counts into coldLoadStats and notes store:sync-load activity', async () => {
    const dir = makeTempDir('cs-sync-cold-');
    const writer = new MessageStore(() => dir);
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'world', streaming: false, createdAt: 2 },
    ];
    writer.replaceAll('s-sync', msgs);
    await writer.snapshot('s-sync', { awaitFresh: true });

    const reader = new MessageStore(() => dir);
    // Nonexistent / empty brand-new session must NOT count as a disk cold load
    expect(reader.get('s-brand-new-empty')).toEqual([]);
    expect(reader.coldLoadStats().coldLoads).toBe(0);

    const loaded = reader.get('s-sync');
    expect(loaded).toHaveLength(2);
    expect(reader.coldLoadStats().coldLoads).toBe(1);
    expect(reader.coldLoadStats().totalBytes).toBeGreaterThan(0);
    const activity = takeActivitySummary();
    expect(activity?.top.some((item) => item.kind === 'store:sync-load')).toBe(true);

    // Concurrent getAsync + sync get must never double-count coldLoads
    const racedReader = new MessageStore(() => dir);
    const asyncPromise = racedReader.getAsync('s-sync');
    const syncRes = racedReader.get('s-sync');
    const asyncRes = await asyncPromise;
    expect(syncRes).toHaveLength(2);
    expect(asyncRes).toHaveLength(2);
    expect(racedReader.coldLoadStats().coldLoads).toBe(1);
  });

  it('PiAdapter.start does not spawn a child process if dispose() runs during async probe', async () => {
    const sessionDir = makeTempDir('cs-pi-dispose-race-');
    let releaseVersion!: (v: string) => void;
    mocks.probePiVersionAsync.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseVersion = resolve;
        }),
    );
    const createChannel = vi.fn(() => new FakePiChannel().attach({
      command: 'pi',
      args: [],
      cwd: sessionDir,
      env: {},
      onFrame: () => undefined,
      onExit: () => undefined,
    }));
    const adapter = new PiAdapter(
      {
        cwd: sessionDir,
        sessionDir,
        permissionMode: 'default',
        turnTimeoutMin: 0,
        createChannel,
      },
      () => undefined,
    );
    const startPromise = adapter.start();
    await adapter.dispose();
    releaseVersion('1.6.0');
    await expect(startPromise).rejects.toThrow();
    expect(createChannel).not.toHaveBeenCalled();
  });
});
