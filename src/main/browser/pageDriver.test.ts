/**
 * PageDriver 端口分派与内置/受管实现单测（Step 2.5b）。
 */

import { describe, expect, it, vi } from 'vitest';

import type { BrowserHostLike, BuiltinBrowserHostLike } from './hostTypes';
import { resolvePageDriver } from './pageDriver';

function makeManagedHost(): BrowserHostLike {
  return {
    mode: 'managed',
    running: true,
    setExitHook: vi.fn(),
    ensure: vi.fn(async () => 9222),
    stop: vi.fn(),
  };
}

function makeBuiltinHost(overrides: Partial<BuiltinBrowserHostLike> = {}): BuiltinBrowserHostLike {
  return {
    mode: 'builtin',
    running: true,
    setExitHook: vi.fn(),
    ensure: vi.fn(async () => 9333),
    stop: vi.fn(),
    ensureAgentTab: vi.fn(async () => ({ targetId: 't1' })),
    agentListTabs: vi.fn(() => []),
    agentNewTab: vi.fn(async () => ({ targetId: 't2', tabId: 'tab-2' })),
    agentCloseTab: vi.fn(async () => true),
    closeAgentTabs: vi.fn(),
    agentMountZeroBounds: vi.fn(),
    agentSetBackgroundViewport: vi.fn(),
    agentViewReady: vi.fn(() => false),
    onAgentViewReady: vi.fn(() => () => undefined),
    ...overrides,
  };
}

describe('PageDriver 端口分派（Step 2.5b）', () => {
  it('managed 宿主解析为 PlaywrightPageDriver 且对内置专属接口返回安全默认值', async () => {
    const host = makeManagedHost();
    const d1 = resolvePageDriver(host);
    const d2 = resolvePageDriver(host);
    expect(d1).toBe(d2);
    expect(d1.kind).toBe('playwright');
    expect(d1.isBuiltin).toBe(false);
    expect(d1.supportsPopups).toBe(true);
    expect(d1.marksClosingOnGone).toBe(true);
    expect(d1.supportsSessionCertTrust).toBe(false);
    expect(d1.hasDownloadsCapability()).toBe(false);
    expect(d1.tracingOps()).toBeUndefined();
    expect(d1.listTabs('s1')).toEqual([]);
    expect(await d1.closeTab('s1', 'tab-1')).toBe(false);
    expect(d1.thawTab('s1', 'tab-1')).toBe(false);
  });

  it('builtin 宿主解析为 BuiltinPageDriver，thawTab 优先 agentThawTab，无该接口时安全回退 agentActivateTab(focus:false)', () => {
    const thawSpy = vi.fn(() => true);
    const activateSpy = vi.fn(() => ({ ok: true, visible: false, popped: false }));
    const hWithThaw = makeBuiltinHost({ agentThawTab: thawSpy, agentActivateTab: activateSpy });
    const dWithThaw = resolvePageDriver(hWithThaw);
    expect(dWithThaw.kind).toBe('builtin');
    expect(dWithThaw.isBuiltin).toBe(true);
    expect(dWithThaw.supportsPopups).toBe(false);
    expect(dWithThaw.supportsSessionCertTrust).toBe(true);
    expect(dWithThaw.thawTab('s1', 'tab-9')).toBe(true);
    expect(thawSpy).toHaveBeenCalledWith('s1', 'tab-9');
    expect(activateSpy).not.toHaveBeenCalled();

    const activateFallback = vi.fn(() => ({ ok: true, visible: false, popped: false }));
    const hFallback = makeBuiltinHost({ agentActivateTab: activateFallback });
    const dFallback = resolvePageDriver(hFallback);
    expect(dFallback.thawTab('s1', 'tab-8')).toBe(true);
    expect(activateFallback).toHaveBeenCalledWith('s1', 'tab-8', { focus: false });
  });

  it('BuiltinPageDriver 复用 captureSurfacePolicy（隐藏页签拒 fromSurface=false）与 tracingOps/downloads 能力发现', () => {
    const host = makeBuiltinHost({
      agentDownloadSnapshot: vi.fn(async () => []),
      agentDownloadVerify: vi.fn(async () => ({ ok: false as const, id: 'd1', reason: 'not-found' as const })),
      startBuiltinTrace: vi.fn(async () => undefined),
      stopBuiltinTrace: vi.fn(async () => ({ events: [], rawBytes: 0, totalEvents: 0, truncated: false })),
      cancelBuiltinTrace: vi.fn(async () => undefined),
    });
    const driver = resolvePageDriver(host);
    expect(driver.hasDownloadsCapability()).toBe(true);
    expect(driver.tracingOps()).toBeDefined();

    const denied = driver.planCaptureSurface({ tabVisible: false, requestedFromSurface: false });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('NO_SURFACE');

    const allowed = driver.planCaptureSurface({ tabVisible: false });
    expect(allowed.ok).toBe(true);

    // planTarget 直接委托 planBuiltinTarget（内置与受管均保留单一真源委托）
    const builtPlan = driver.planTarget({
      agentTabs: true,
      toolName: 'snapshot',
      args: {},
      viewReady: false,
      targets: [],
    });
    expect(builtPlan).toBeDefined();

    const pwDriver = resolvePageDriver(makeManagedHost());
    const pwCapture = pwDriver.planCaptureSurface({ tabVisible: false });
    expect(pwCapture.ok).toBe(true);
    const pwPlan = pwDriver.planTarget({
      agentTabs: true,
      toolName: 'snapshot',
      args: {},
      viewReady: false,
      targets: [],
    });
    expect(pwPlan.kind).toBe('createAgent');
  });
});
