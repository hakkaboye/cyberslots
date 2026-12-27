// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, SessionMeta } from '@shared/types';
import { resetQueueDispatchForTest, useChatStore } from './chatStore';
import { useRaceStore } from './raceStore';
import { buildStorePatchForRemovedSessions } from './sessionMemoryLifecycle';
import {
  makeShellView,
  resolveActiveChatSessionId,
  resolveEffectiveRoute,
  resolveMainSurface,
  selectIsDashboardActive,
  selectIsShellViewOpen,
  selectShellViewKind,
  selectWindowOverlayOpen,
  type ShellView,
} from './shellRoute';

function sampleTask(id: string): CronTask {
  return {
    id,
    name: `task-${id}`,
    prompt: 'ping',
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    engine: 'codex',
    cwd: '/tmp/proj',
    enabled: true,
    createdAt: 1,
  };
}

function sampleSession(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `S-${id}`,
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

describe('shellRoute pure resolvers and selectors', () => {
  it('makeShellView builds canonical defaults for all four shell view kinds', () => {
    expect(makeShellView('settings')).toEqual({
      kind: 'settings',
      focusEngine: null,
      focusCategory: null,
    });
    expect(makeShellView('cron')).toEqual({
      kind: 'cron',
      scope: { mode: 'all' },
    });
    expect(makeShellView('usage')).toEqual({ kind: 'usage' });
    expect(makeShellView('archived')).toEqual({ kind: 'archived' });
  });

  it('resolveMainSurface follows race > chat > homeView precedence (never dashboard over active chat)', () => {
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'dashboard' }, null)).toEqual({
      kind: 'chat',
      sessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'new-session' }, null)).toEqual({
      kind: 'chat',
      sessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: 's1', homeView: 'dashboard' }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: 's1',
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'dashboard' }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: null,
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'new-session' }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: null,
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'dashboard' }, null)).toEqual({
      kind: 'dashboard',
    });
    expect(resolveMainSurface({ activeSessionId: null, homeView: 'new-session' }, null)).toEqual({
      kind: 'new-session',
    });
  });

  it('resolveEffectiveRoute wraps shellView over every preserved underlying MainSurface', () => {
    const view = makeShellView('usage');
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: view }, null)).toEqual({
      kind: 'shell',
      view: { kind: 'usage' },
      under: { kind: 'chat', sessionId: 's1' },
    });
    expect(resolveEffectiveRoute({ activeSessionId: null, homeView: 'dashboard', shellView: view }, null)).toEqual({
      kind: 'shell',
      view: { kind: 'usage' },
      under: { kind: 'dashboard' },
    });
    expect(resolveEffectiveRoute({ activeSessionId: null, homeView: 'new-session', shellView: view }, null)).toEqual({
      kind: 'shell',
      view: { kind: 'usage' },
      under: { kind: 'new-session' },
    });
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: view }, 'r1')).toEqual({
      kind: 'shell',
      view: { kind: 'usage' },
      under: { kind: 'race', raceId: 'r1', hostSessionId: 's1' },
    });
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, null)).toEqual({
      kind: 'chat',
      sessionId: 's1',
    });
    expect(resolveEffectiveRoute({ activeSessionId: null, homeView: 'dashboard', shellView: null }, null)).toEqual({
      kind: 'dashboard',
    });
    expect(resolveEffectiveRoute({ activeSessionId: null, homeView: 'new-session', shellView: null }, null)).toEqual({
      kind: 'new-session',
    });
    expect(resolveEffectiveRoute({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, 'r1')).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: 's1',
    });
  });

  it('resolveActiveChatSessionId acts as a strict allow-list for docked WebContentsView', () => {
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, null)).toBe('s1');
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'new-session', shellView: null }, null)).toBe('s1');
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('usage') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('settings') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('cron') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: makeShellView('archived') }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: 's1', homeView: 'dashboard', shellView: null }, 'r1')).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: null, homeView: 'dashboard', shellView: null }, null)).toBeNull();
    expect(resolveActiveChatSessionId({ activeSessionId: null, homeView: 'new-session', shellView: null }, null)).toBeNull();
  });

  it('selectors derive overlay and dashboard states cleanly', () => {
    expect(selectIsShellViewOpen({ shellView: null })).toBe(false);
    expect(selectIsShellViewOpen({ shellView: makeShellView('settings') })).toBe(true);
    expect(selectWindowOverlayOpen({ shellView: null, sidebarSearchOpen: false })).toBe(false);
    expect(selectWindowOverlayOpen({ shellView: null, sidebarSearchOpen: true })).toBe(true);
    expect(selectWindowOverlayOpen({ shellView: makeShellView('archived'), sidebarSearchOpen: false })).toBe(true);
    expect(selectIsDashboardActive({ activeSessionId: null, homeView: 'dashboard' })).toBe(true);
    expect(selectIsDashboardActive({ activeSessionId: 's1', homeView: 'dashboard' })).toBe(false);
    expect(selectIsDashboardActive({ activeSessionId: null, homeView: 'new-session' })).toBe(false);
    expect(selectShellViewKind({ shellView: null })).toBeNull();
    expect(selectShellViewKind({ shellView: makeShellView('cron') })).toBe('cron');
  });
});

describe('chatStore shellView & homeView action invariants', () => {
  let prevCyberslots: unknown;

  beforeEach(() => {
    prevCyberslots = window.cyberslots;
    useRaceStore.setState({ activeRaceId: null });
    useChatStore.setState({
      activeSessionId: 's1',
      homeView: 'dashboard',
      shellView: null,
      sidebarSearchOpen: false,
      sessions: [sampleSession('s1'), sampleSession('s2')],
    });
  });

  afterEach(() => {
    resetQueueDispatchForTest();
    useRaceStore.setState({ activeRaceId: null });
    useChatStore.setState({
      activeSessionId: null,
      homeView: 'dashboard',
      shellView: null,
      sidebarSearchOpen: false,
      sessions: [],
      cronTasks: [],
    });
    if (prevCyberslots === undefined) delete (window as { cyberslots?: unknown }).cyberslots;
    else window.cyberslots = prevCyberslots as typeof window.cyberslots;
    vi.restoreAllMocks();
  });

  it('closeShellView(expectedKind) guards against closing sibling shell views and preserves underlying surface', () => {
    // Underlying dashboard
    useChatStore.setState({ activeSessionId: null, homeView: 'dashboard' });
    useChatStore.getState().openShellView('usage');
    expect(useChatStore.getState().shellView).toEqual({ kind: 'usage' });

    // Mismatched expectedKind must be a no-op
    useChatStore.getState().closeShellView('settings');
    expect(useChatStore.getState().shellView).toEqual({ kind: 'usage' });

    // Matching expectedKind closes and reveals preserved dashboard
    useChatStore.getState().closeShellView('usage');
    expect(useChatStore.getState().shellView).toBeNull();
    expect(selectIsDashboardActive(useChatStore.getState())).toBe(true);

    // No-arg closeShellView() closes any open shellView
    useChatStore.getState().openShellView('archived');
    useChatStore.getState().closeShellView();
    expect(useChatStore.getState().shellView).toBeNull();

    // Underlying new-session / chat / race preserved identically
    useChatStore.setState({ activeSessionId: null, homeView: 'new-session' });
    useChatStore.getState().openShellView('archived');
    useChatStore.getState().closeShellView('archived');
    expect(resolveMainSurface(useChatStore.getState(), null)).toEqual({ kind: 'new-session' });

    useChatStore.setState({ activeSessionId: 's1', homeView: 'dashboard' });
    useRaceStore.setState({ activeRaceId: 'r1' });
    useChatStore.getState().openSettings({ engine: 'codex' });
    useChatStore.getState().closeShellView('settings');
    expect(resolveMainSurface(useChatStore.getState(), useRaceStore.getState().activeRaceId)).toEqual({
      kind: 'race',
      raceId: 'r1',
      hostSessionId: 's1',
    });
  });

  it('shell view transitions are atomic (no transient shellView: null or selectWindowOverlayOpen: false), enforce archived guard, and keep field clears separate from navigationEpoch', () => {
    const observedShellViews: Array<ShellView | null> = [];
    const observedWindowOverlay: boolean[] = [];
    useChatStore.setState({ sidebarSearchOpen: true });
    const unsub = useChatStore.subscribe((s, prev) => {
      if (s.shellView !== prev.shellView) observedShellViews.push(s.shellView);
      if (selectWindowOverlayOpen(s) !== selectWindowOverlayOpen(prev)) {
        observedWindowOverlay.push(selectWindowOverlayOpen(s));
      }
    });
    try {
      const ep0 = useChatStore.getState().navigationEpoch;
      useChatStore.getState().openSettings({ engine: 'codex', category: 'tools' });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(false);
      expect(useChatStore.getState().navigationEpoch).toBe(ep0 + 1);
      useChatStore.getState().openSettings({ engine: 'kimi', category: 'general' });
      useChatStore.getState().openShellView('usage');
      useChatStore.getState().openCronForSession('s1');
      useChatStore.getState().openCronListForSession('s2');
      useChatStore.getState().openCronEdit(sampleTask('t1'));
    } finally {
      unsub();
    }
    // Opening a shellView while sidebarSearchOpen=true must keep selectWindowOverlayOpen continuously true (zero false flicker)
    expect(observedWindowOverlay).toEqual([]);
    // Every transition landed directly on the target shellView with zero transient null flicker
    expect(observedShellViews).toEqual([
      { kind: 'settings', focusEngine: 'codex', focusCategory: 'tools' },
      { kind: 'settings', focusEngine: 'kimi', focusCategory: 'general' },
      { kind: 'usage' },
      { kind: 'cron', scope: { mode: 'attach', sessionId: 's1' } },
      { kind: 'cron', scope: { mode: 'list', sessionId: 's2' } },
      { kind: 'cron', scope: { mode: 'edit', task: sampleTask('t1') } },
    ]);

    // clearCronScope resets to mode='all' without closing cron or bumping navigationEpoch; no-op when not in cron
    const epBeforeClear = useChatStore.getState().navigationEpoch;
    useChatStore.getState().clearCronScope();
    expect(useChatStore.getState().shellView).toEqual({ kind: 'cron', scope: { mode: 'all' } });
    expect(useChatStore.getState().navigationEpoch).toBe(epBeforeClear);
    useChatStore.getState().clearSettingsFocusEngine();
    expect(useChatStore.getState().shellView).toEqual({ kind: 'cron', scope: { mode: 'all' } });

    // openCronForSession ignores archived sessions
    useChatStore.setState({
      shellView: null,
      sessions: [{ ...sampleSession('s-arch'), archived: true }],
    });
    useChatStore.getState().openCronForSession('s-arch');
    expect(useChatStore.getState().shellView).toBeNull();

    // clearSettingsFocusEngine / clearSettingsFocusCategory preserve sibling field without bumping navigationEpoch
    useChatStore.getState().openSettings({ engine: 'codex', category: 'tools' });
    const epSettings = useChatStore.getState().navigationEpoch;
    useChatStore.getState().clearSettingsFocusEngine();
    expect(useChatStore.getState().shellView).toEqual({
      kind: 'settings',
      focusEngine: null,
      focusCategory: 'tools',
    });
    useChatStore.getState().clearSettingsFocusCategory?.();
    expect(useChatStore.getState().shellView).toEqual({
      kind: 'settings',
      focusEngine: null,
      focusCategory: null,
    });
    expect(useChatStore.getState().navigationEpoch).toBe(epSettings);
  });

  it('archiving or removing the active session falls back to homeView: new-session instead of trapping user in dashboard', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      sessionSetArchived: vi.fn(async () => undefined),
      sessionSetActive: vi.fn(async () => undefined),
      sessionList: vi.fn(async () => [sampleSession('s2')]),
      sessionListArchived: vi.fn(async () => [{ ...sampleSession('s1'), archived: true }]),
      cronList: vi.fn(async () => []),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({ activeSessionId: 's1', homeView: 'dashboard' });
    await useChatStore.getState().archiveSession('s1', true);
    expect(useChatStore.getState().activeSessionId).toBeNull();
    expect(useChatStore.getState().homeView).toBe('new-session');

    // Removing active session via buildStorePatchForRemovedSessions({ clearActiveSession: true }) also falls back to new-session
    useChatStore.setState({ activeSessionId: 's2', homeView: 'dashboard', sessions: [sampleSession('s2')] });
    const patch = buildStorePatchForRemovedSessions(useChatStore.getState(), ['s2'], [], { clearActiveSession: true });
    expect(patch.activeSessionId).toBeNull();
    expect(patch.homeView).toBe('new-session');

    // Removing a non-active session does not clobber homeView
    useChatStore.setState({ activeSessionId: null, homeView: 'dashboard', sessions: [sampleSession('s2')] });
    const inactivePatch = buildStorePatchForRemovedSessions(useChatStore.getState(), ['s2'], [], { clearActiveSession: true });
    expect(inactivePatch.homeView).toBeUndefined();
  });

  it('activateSessionFromNotification awaits unarchive before closing shellView (fail-closed, no transient underlying WCV flash)', async () => {
    let resolveUnarchive!: () => void;
    const archivedTarget = { ...sampleSession('s-arch'), archived: true };
    const origArchive = useChatStore.getState().archiveSession;
    const origSelect = useChatStore.getState().selectSession;
    const selectSpy = vi.fn();
    const archiveSpy = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveUnarchive = res;
        }),
    );
    window.cyberslots = {
      ...window.cyberslots,
      sessionList: vi.fn(async () => [sampleSession('s1'), archivedTarget]),
    } as unknown as typeof window.cyberslots;
    useChatStore.setState({
      activeSessionId: 's1',
      shellView: { kind: 'settings' },
      sessions: [sampleSession('s1'), archivedTarget],
      archiveSession: archiveSpy as never,
      selectSession: selectSpy as never,
    });
    try {
      const pending = useChatStore.getState().activateSessionFromNotification('s-arch');
      // While unarchive IPC is in flight, shellView MUST remain open (never expose underlying s1!)
      await Promise.resolve();
      expect(archiveSpy).toHaveBeenCalledWith('s-arch', false);
      expect(useChatStore.getState().shellView).toEqual({ kind: 'settings' });
      expect(selectSpy).not.toHaveBeenCalled();

      resolveUnarchive();
      await pending;
      expect(useChatStore.getState().shellView).toBeNull();
      expect(selectSpy).toHaveBeenCalledWith('s-arch', { restoreRace: false });
    } finally {
      useChatStore.setState({ archiveSession: origArchive, selectSession: origSelect });
    }
  });
});
