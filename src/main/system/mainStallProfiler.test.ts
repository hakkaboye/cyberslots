import { describe, expect, it, vi } from 'vitest';

import {
  MainStallProfiler,
  sanitizeProfileUrl,
  summarizeCpuProfile,
  type CpuProfileLike,
  type InspectorSessionLike,
} from './mainStallProfiler';

describe('mainStallProfiler', () => {
  it('sanitizes profile URLs to strip user home paths, drive letters, credentials, and query strings', () => {
    expect(sanitizeProfileUrl('file:///C:/Users/alice/app/src/main/engine/messageStore.ts?v=1')).toBe(
      'engine/messageStore.ts',
    );
    expect(sanitizeProfileUrl('C:\\Users\\alice\\script.js')).toBe('script.js');
    expect(sanitizeProfileUrl('/home/alice/script.js')).toBe('script.js');
    expect(sanitizeProfileUrl('C:\\foo.js')).toBe('foo.js');
    expect(sanitizeProfileUrl('https://bob:secret123@internal.host/bundle.js?token=abc')).toBe(
      'internal.host/bundle.js',
    );
    expect(sanitizeProfileUrl('node:internal/fs/sync')).toBe('node:internal/fs/sync');
    expect(sanitizeProfileUrl('')).toBe('<anonymous>');
  });

  it('summarizes V8 CPU profile hot frames while separating idle/gc/program samples', () => {
    const profile: CpuProfileLike = {
      nodes: [
        { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
        { id: 2, callFrame: { functionName: '(garbage collector)', url: '', lineNumber: -1 } },
        { id: 3, callFrame: { functionName: 'load', url: '/Users/bob/cyberslots/src/main/engine/messageStore.ts', lineNumber: 1839 } },
        { id: 4, callFrame: { functionName: 'JSON.parse', url: '', lineNumber: -1 } },
      ],
      samples: [1, 3, 3, 3, 2, 4],
      timeDeltas: [20_000, 20_000, 20_000, 40_000, 20_000, 20_000],
    };
    const summary = summarizeCpuProfile(profile, 5, 20_000);
    expect(summary.totalSamples).toBe(6);
    expect(summary.idleSamples).toBe(1);
    expect(summary.gcSamples).toBe(1);
    expect(summary.activeSamples).toBe(5);
    expect(summary.hotFrames[0]).toEqual({
      fn: 'load',
      file: 'engine/messageStore.ts',
      line: 1840,
      hits: 3,
      estMs: 80,
    });
    expect(summary.hotFrames[1]).toEqual({
      fn: 'JSON.parse',
      file: '<anonymous>',
      line: 0,
      hits: 1,
      estMs: 20,
    });
  });

  it('arms on severe stall (>=2000ms), captures profile on follow-up stall, and respects cooldown', () => {
    const posted: string[] = [];
    let disconnected = 0;
    const mockProfile: CpuProfileLike = {
      nodes: [
        { id: 1, callFrame: { functionName: 'heavySync', url: '/home/u/repo/src/main/worktree/gitRunner.ts', lineNumber: 41 } },
      ],
      samples: [1, 1],
      timeDeltas: [20_000, 20_000],
    };
    const createSession = vi.fn((): InspectorSessionLike => ({
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        disconnected += 1;
      }),
      post: vi.fn((method, _params, cb) => {
        posted.push(method);
        if (method === 'Profiler.stop') cb?.(null, { profile: mockProfile });
        else cb?.(null, {});
      }),
    }));
    const logger = { info: vi.fn(), warn: vi.fn() };
    let now = 10_000;
    const profiler = new MainStallProfiler({
      createSession,
      logger,
      now: () => now,
      cooldownMs: 600_000,
      allowInTest: true,
    });

    // Mild stall (< 2000ms) does not arm
    profiler.onStall(800, now);
    expect(createSession).not.toHaveBeenCalled();

    // Severe stall #1 arms profiler
    profiler.onStall(15_418, now);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(posted).toEqual(['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start']);
    expect(logger.info).toHaveBeenCalledWith(
      'perf.main',
      'stall profiler armed',
      expect.objectContaining({ reason: 'severe-stall' }),
    );

    // Follow-up stall #2 within window captures and logs hot frames
    now += 30_000;
    profiler.onStall(14_965, now);
    expect(posted.at(-1)).toBe('Profiler.stop');
    expect(disconnected).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      'event loop stall profile',
      expect.objectContaining({
        triggerLagMs: 14965,
        durationMs: 30000,
        hotFrames: [
          expect.objectContaining({ fn: 'heavySync', file: 'worktree/gitRunner.ts', line: 42, hits: 2 }),
        ],
      }),
    );

    // Cooldown prevents immediate re-arm
    now += 10_000;
    profiler.onStall(5_000, now);
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('fails closed cleanly if inspector session throws', () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const profiler = new MainStallProfiler({
      createSession: () => {
        throw new Error('inspector unavailable');
      },
      logger,
      allowInTest: true,
    });
    expect(() => profiler.onStall(5_000, 1000)).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not permanently failClosed when stopped during pending async Profiler.enable', () => {
    const callbacks: Array<(err: Error | null, res?: unknown) => void> = [];
    const createSession = vi.fn((): InspectorSessionLike => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      post: vi.fn((_method, _params, cb) => {
        if (cb) callbacks.push(cb);
      }),
    }));
    const logger = { info: vi.fn(), warn: vi.fn() };
    let now = 1000;
    const profiler = new MainStallProfiler({
      createSession,
      logger,
      now: () => now,
      cooldownMs: 100,
      allowInTest: true,
    });

    profiler.onStall(3000, now);
    expect(createSession).toHaveBeenCalledTimes(1);
    profiler.stop();
    // Pending Profiler.enable finishes after stop() — must NOT trigger failClosed
    callbacks[0]?.(null, {});

    now += 200;
    profiler.onStall(3000, now);
    expect(createSession).toHaveBeenCalledTimes(2);
    profiler.stop();
  });
});
