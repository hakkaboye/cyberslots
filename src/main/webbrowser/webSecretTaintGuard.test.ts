import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-web-taint-test-')) },
  BrowserWindow: class {},
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
}));

import {
  formatBuiltinIsolatedPartition,
  formatBuiltinSecretContextId,
  SecretContextRegistry,
} from '../infra/secretContextRegistry';
import type { IsolatedGuestMeta, WebGroup, WebTab } from './webBrowserTypes';
import {
  armIsolatedClipboardGuard,
  armIsolatedSubtargetClipboardGuard,
  buildGuardedPopupTitle,
  buildGuardedWebViewState,
  buildIsolatedViewWebPreferences,
  buildPopupGuestWebPreferences,
  canTrustCertOnTab,
  cleanupAnnotationTempFiles,
  evictRejectedOopifSession,
  findTabOrGuestByWc,
  handleSelectClientCertificate,
  handleWebContextTainted,
  isActiveTabIsolatedOrTainted,
  isIsolatedSpecTainted,
  isIsolatedTabLoadBlocked,
  ISOLATED_CLIPBOARD_GUARD_SCRIPT,
  isBlockedIsolatedOrTaintedInput,
  isTabDebuggerReadyForSecretFill,
  isTabGuardReadyForCapture,
  isTabIsolatedOrTainted,
  isTargetExposedForBridge,
  IsolatedPartitionLifecycleTracker,
  registerIsolatedSession,
  resolveAllowedPasswordSender,
  resolveDownloadTaintDecision,
  resolveIsolatedPartitionSpec,
  shouldCacheExecContextForSession,
  shouldDenyDevicePermission,
  shouldDenyGatePermission,
  shouldDenyPermissionCheck,
  viewIfTabNotTainted,
} from './webSecretTaintGuard';
import { buildFrozenAgentTabTargets } from './webAgentGroupScope';
import { onAttachedToTarget } from './netCapture';
import { extractPersistableGroup } from './webTabRestoreStore';
import { WebDownloadHost } from './webDownloadHost';
import { executeWindowOpen } from './webSessionPartition';
import { WebAnnotationRecorder } from './webAnnotationRecorder';

function makeTab(overrides: Partial<WebTab> = {}): WebTab {
  return {
    id: 'tab-1',
    owner: 'agent',
    sessionId: 's1',
    view: null,
    frozen: false,
    keepAlive: true,
    zeroMounted: false,
    status: 'ready',
    url: 'https://secret.example/dashboard?token=abc',
    title: 'Secret Account Balance',
    ownership: 'external',
    annotating: false,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set(),
    agentInputUntil: 0,
    consoleErrors: [],
    consoleErrorEntries: [],
    netErrors: [],
    netErrorEntries: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netNavPending: false,
    blankNavIndexes: [],
    debugWatch: false,
    debugPreserve: false,
    debugDocumentSeq: 1,
    debugPending: { console: [], network: [] },
    debugFlushTimer: null,
    captureReady: true,
    frameReady: true,
    layerReady: false,
    initPromise: null,
    captureEpoch: 0,
    captureWarmup: null,
    navSeq: 0,
    dead: false,
    devtoolsOpen: false,
    lastActiveAt: 0,
    dbg: null,
    debuggerDeferred: false,
    mainFrameId: 'frame-1',
    isoContextId: null,
    layerContexts: new Map(),
    ...overrides,
  };
}

function makeGroup(tabs: WebTab[], overrides: Partial<WebGroup> = {}): WebGroup {
  return {
    sessionId: 's1',
    root: '/repo',
    partition: 'persist:browser-proj',
    epoch: 1,
    tabs,
    activeTabId: tabs[0]?.id ?? 'tab-1',
    tabSeq: tabs.length,
    dockRect: { x: 0, y: 0, width: 800, height: 600 },
    dockCssRect: { x: 0, y: 0, width: 800, height: 600 },
    visible: true,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    debugWatchWanted: false,
    popped: false,
    popup: null,
    popupOverlayOpen: false,
    popupGuests: new Set(),
    permDecisions: new Map(),
    annotations: [],
    ...overrides,
  };
}

function makeFakeWc(id: number, ses: Electron.Session): Electron.WebContents {
  return {
    id,
    session: ses,
    isDestroyed: () => false,
    isDevToolsOpened: () => false,
    closeDevTools: vi.fn(),
    isFocused: () => true,
    getURL: () => 'https://secret.example/login',
    loadURL: vi.fn(async () => undefined),
    focus: vi.fn(),
  } as unknown as Electron.WebContents;
}

describe('webSecretTaintGuard (Wave 4 Step 4.1d)', () => {
  it('resolveIsolatedPartitionSpec uses colon-delimited injective partition names', () => {
    let seq = 0;
    const namedA = resolveIsolatedPartitionSpec('a-b', 'c', () => ++seq);
    const namedB = resolveIsolatedPartitionSpec('a', 'b-c', () => ++seq);
    expect(namedA.partitionOverride).toBe('iso-agent-n:a-b:c');
    expect(namedB.partitionOverride).toBe('iso-agent-n:a:b-c');
    expect(namedA.partitionOverride).not.toBe(namedB.partitionOverride);
    expect(namedA.secretContextId).toBe('builtin:iso-agent-n:a-b:c');

    const eph = resolveIsolatedPartitionSpec('s1', true, () => ++seq);
    expect(eph.partitionOverride).toBe('iso-agent-e:s1:1');
    expect(eph.ephemeralPartition).toBe(true);
    expect(eph.secretContextId).toBe('builtin:iso-agent-e:s1:1');
  });

  it('birth isolation webPreferences mount isolatedGuard.cjs + nodeIntegrationInSubFrames for isolated only', () => {
    const fakeSes = {} as Electron.Session;
    const isoView = buildIsolatedViewWebPreferences(fakeSes, '/app/out/main', true);
    expect(isoView.preload).toContain('isolatedGuard.cjs');
    expect(isoView.preload).not.toContain('webview.cjs');
    expect(isoView.sandbox).toBe(true);
    expect(isoView.contextIsolation).toBe(true);
    expect(isoView.nodeIntegration).toBe(false);
    expect(isoView.nodeIntegrationInSubFrames).toBe(true);

    const normalView = buildIsolatedViewWebPreferences(fakeSes, '/app/out/main', false);
    expect(normalView.preload).toContain('webview.cjs');
    expect(normalView.nodeIntegrationInSubFrames).toBeUndefined();

    const isoPopup = buildPopupGuestWebPreferences(fakeSes, '/app/out/main', true);
    expect(isoPopup.preload).toContain('isolatedGuard.cjs');
    expect(isoPopup.nodeIntegrationInSubFrames).toBe(true);

    const normalPopup = buildPopupGuestWebPreferences(fakeSes, '/app/out/main', false);
    expect(normalPopup.preload).toContain('webview.cjs');
    expect(normalPopup.nodeIntegrationInSubFrames).toBeUndefined();
  });

  it('blocks OS clipboard shortcuts (including non-Latin KeyC/KeyX) on isolated from birth and devtools/nav on tainted', () => {
    const keyDown = (partial: Partial<Electron.Input>): Electron.Input =>
      ({
        type: 'keyDown',
        key: '',
        code: '',
        control: false,
        meta: false,
        shift: false,
        alt: false,
        isAutoRepeat: false,
        isComposing: false,
        modifiers: [],
        location: 0,
        ...partial,
      }) as Electron.Input;

    // Normal tab allows copy/cut
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'c', code: 'KeyC' }), false, false)).toBe(false);
    // Isolated pre-taint blocks Ctrl+C, Meta+C, Ctrl+X, Cyrillic KeyC, Ctrl+Insert, Shift+Delete, Copy/Cut
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'c', code: 'KeyC' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ meta: true, key: 'c', code: 'KeyC' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'с', code: 'KeyC' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'ч', code: 'KeyX' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'Insert' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ shift: true, key: 'Delete' }), true, false)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ key: 'Copy' }), true, false)).toBe(true);
    // Isolated pre-taint still allows F5, while tainted blocks F5 / Ctrl+Shift+I / Ctrl+D / Ctrl+F / Ctrl+L
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ key: 'F5' }), true, false)).toBe(false);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ key: 'F5' }), true, true)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, shift: true, key: 'I' }), true, true)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'f' }), true, true)).toBe(true);
    expect(isBlockedIsolatedOrTaintedInput(keyDown({ control: true, key: 'd' }), true, true)).toBe(true);
  });

  it('denies clipboard permissions from birth on isolated partitions and all permissions when tainted (even for unknown wc)', () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'auth' });
    const ctxId = formatBuiltinSecretContextId(part);
    const isoSes = {} as Electron.Session;
    registerIsolatedSession(isoSes, part);

    // Pre-taint: clipboard permissions denied on isolated partition, geolocation still allowed to check
    expect(shouldDenyPermissionCheck(part, 'clipboard-sanitized-write', registry)).toBe(true);
    expect(shouldDenyPermissionCheck(part, 'clipboard-read', registry)).toBe(true);
    expect(shouldDenyPermissionCheck(part, 'geolocation', registry)).toBe(false);
    expect(shouldDenyDevicePermission(part, registry)).toBe(false);

    // Unknown wc on isolated partition is fail-closed denied in gatePermission
    const unknownWc = makeFakeWc(999, isoSes);
    expect(shouldDenyGatePermission(unknownWc, 'geolocation', null, registry)).toBe(true);

    // After taint: ALL permissions and device permissions denied
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill', origin: 'https://secret.example' });
    expect(shouldDenyPermissionCheck(part, 'geolocation', registry)).toBe(true);
    expect(shouldDenyDevicePermission(part, registry)).toBe(true);
    expect(shouldDenyGatePermission(unknownWc, 'notifications', null, registry)).toBe(true);
  });

  it('password IPC sender guard allows normal user tab & normal SSO popup, rejects isolated/tainted/unknown', () => {
    const registry = new SecretContextRegistry();
    const defaultSes = { id: 'default' } as unknown as Electron.Session;
    const isoPart = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'vault' });
    const isoSes = { id: 'iso' } as unknown as Electron.Session;
    registerIsolatedSession(isoSes, isoPart);
    const sessionFor = (p: string): Electron.Session => (p === isoPart ? isoSes : defaultSes);

    const userWc = makeFakeWc(10, defaultSes);
    const isoWc = makeFakeWc(11, isoSes);
    const ssoPopupWc = makeFakeWc(12, defaultSes);
    const isoPopupWc = makeFakeWc(13, isoSes);
    const unmappedIsoPopupWc = makeFakeWc(14, { id: 'other-ses' } as unknown as Electron.Session);
    const unknownWc = makeFakeWc(99, defaultSes);

    const userTab = makeTab({ id: 'tab-u', owner: 'user', view: { webContents: userWc } as never });
    const isoTab = makeTab({
      id: 'tab-iso',
      owner: 'agent',
      partitionOverride: isoPart,
      secretContextId: formatBuiltinSecretContextId(isoPart),
      view: { webContents: isoWc } as never,
    });
    const ssoWin = { isDestroyed: () => false, webContents: ssoPopupWc } as unknown as BrowserWindow;
    const isoWin = { isDestroyed: () => false, webContents: isoPopupWc } as unknown as BrowserWindow;
    const unmappedWin = { isDestroyed: () => false, webContents: unmappedIsoPopupWc } as unknown as BrowserWindow;

    const g = makeGroup([userTab, isoTab], {
      popupGuests: new Set([ssoWin, isoWin, unmappedWin]),
      popupGuestMeta: new Map<BrowserWindow, IsolatedGuestMeta>([
        [isoWin, { secretContextId: formatBuiltinSecretContextId(isoPart), partitionOverride: isoPart, ephemeralPartition: false, callerSessionId: 's1' }],
      ]),
    });

    // Normal user tab & normal SSO popup succeed (zero regression)
    expect(resolveAllowedPasswordSender([g], userWc, sessionFor, registry)).toEqual({
      sessionId: 's1',
      tabId: 'tab-u',
      secretContextId: undefined,
    });
    expect(resolveAllowedPasswordSender([g], ssoPopupWc, sessionFor, registry)).toEqual({
      sessionId: 's1',
      tabId: undefined,
      secretContextId: undefined,
    });
    // Isolated tab, isolated popup, unmapped non-default-session popup, and unknown wc are all rejected
    expect(resolveAllowedPasswordSender([g], isoWc, sessionFor, registry)).toBeNull();
    expect(resolveAllowedPasswordSender([g], isoPopupWc, sessionFor, registry)).toBeNull();
    expect(resolveAllowedPasswordSender([g], unmappedIsoPopupWc, sessionFor, registry)).toBeNull();
    expect(resolveAllowedPasswordSender([g], unknownWc, sessionFor, registry)).toBeNull();

    // findTabOrGuestByWc marks unmapped non-default-session guest fail-closed isolated
    const unmappedHit = findTabOrGuestByWc([g], unmappedIsoPopupWc.id, sessionFor);
    expect(unmappedHit?.isolated).toBe(true);
  });

  it('IsolatedPartitionLifecycleTracker waits for clear, blocks release on reject, and enforces global scan + partitionGen', async () => {
    const registry = new SecretContextRegistry();
    const tracker = new IsolatedPartitionLifecycleTracker();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'auth' });
    const ctxId = formatBuiltinSecretContextId(part);
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill', origin: 'https://secret.example' });

    // 1. Live orphan popupGuest blocks release even after tabs are empty
    const guestWin = { isDestroyed: () => false } as unknown as BrowserWindow;
    const g = makeGroup([], {
      popupGuests: new Set([guestWin]),
      popupGuestMeta: new Map([
        [guestWin, { secretContextId: ctxId, partitionOverride: part, ephemeralPartition: false, callerSessionId: 's1' }],
      ]),
    });
    const clearSpy = vi.fn(async () => undefined);
    expect(await tracker.tryClearAndReleasePartition({ partition: part, groups: [g], clearData: clearSpy, registry })).toBe(false);
    expect(clearSpy).not.toHaveBeenCalled();
    expect(registry.isContextTainted(ctxId)).toBe(true);

    // 2. Remove orphan guest, but clearData rejects -> MUST NOT releaseContext
    g.popupGuestMeta!.clear();
    g.popupGuests.clear();
    const failingClear = vi.fn(async () => {
      throw new Error('disk io error');
    });
    expect(await tracker.tryClearAndReleasePartition({ partition: part, groups: [g], clearData: failingClear, registry })).toBe(false);
    expect(registry.isContextTainted(ctxId)).toBe(true);

    // 3. Concurrent reuse bumps partitionGen during clearData -> MUST NOT releaseContext
    let resolveClear!: () => void;
    const deferredClear = new Promise<void>((r) => { resolveClear = r; });
    const clearingPromise = tracker.tryClearAndReleasePartition({
      partition: part,
      groups: [g],
      clearData: () => deferredClear,
      registry,
    });
    const reuseWaiter = tracker.awaitBeforePartitionReuse(part);
    tracker.bumpPartitionGen(part);
    resolveClear();
    expect(await clearingPromise).toBe(false);
    await reuseWaiter;
    expect(registry.isContextTainted(ctxId)).toBe(true);

    // 4. Clean clearData with zero global refs and unchanged gen -> releases context
    expect(await tracker.tryClearAndReleasePartition({ partition: part, groups: [g], clearData: clearSpy, registry })).toBe(true);
    expect(registry.isContextTainted(ctxId)).toBe(false);
  });

  it('sanitizes WebViewState & popupTitle and synchronously cleans up on handleWebContextTainted', () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'secret' });
    const ctxId = formatBuiltinSecretContextId(part);

    const safeTab = makeTab({ id: 'tab-safe', owner: 'user', url: 'https://public.test', title: 'Public' });
    const closeDevTools = vi.fn();
    const setBounds = vi.fn();
    const taintedTab = makeTab({
      id: 'tab-secret',
      owner: 'agent',
      partitionOverride: part,
      secretContextId: ctxId,
      url: 'https://bank.secret/token=999',
      title: 'Private Token 999',
      errorText: 'secret error',
      certError: { host: 'bank.secret', fingerprint: 'sha256/abc' },
      devtoolsOpen: true,
      annotating: true,
      recording: true,
      consoleErrors: ['secret leak'],
      netErrors: ['GET https://bank.secret/leak'],
      view: {
        setBounds,
        webContents: { isDestroyed: () => false, isDevToolsOpened: () => true, closeDevTools },
      } as never,
    });
    const guestDestroy = vi.fn();
    const guestWin = { isDestroyed: () => false, destroy: guestDestroy } as unknown as BrowserWindow;
    const g = makeGroup([safeTab, taintedTab], {
      activeTabId: taintedTab.id,
      sessionTitle: 'My Chat · /repo',
      popupGuests: new Set([guestWin]),
      popupGuestMeta: new Map([
        [guestWin, { secretContextId: ctxId, partitionOverride: part, ephemeralPartition: false, callerSessionId: 's1' }],
      ]),
      annotations: [{ id: 'a1' } as never],
    });

    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill', origin: 'https://bank.secret' });

    const sanitized = buildGuardedWebViewState(
      g,
      taintedTab,
      {
        sessionId: 's1',
        epoch: 1,
        status: 'ready',
        url: taintedTab.url,
        title: taintedTab.title,
        canBack: true,
        canForward: true,
        errorText: taintedTab.errorText,
        certError: taintedTab.certError,
        annotating: true,
        annotationCount: 1,
        recording: { active: true, paused: false, stepCount: 3 },
        consoleErrorCount: 1,
        netErrorCount: 1,
        downloadActive: 0,
        downloadUnread: 0,
        downloadFailed: 0,
        narrowViewport: false,
        viewportPreset: 'adaptive',
        visible: true,
        popped: false,
        ownership: 'external',
        annotateSupported: true,
        activeTabId: taintedTab.id,
        tabLimit: 8,
        devtoolsOpen: true,
        devtoolsMode: 'bottom',
      },
      registry,
    );

    expect(sanitized.tainted).toBe(true);
    expect('url' in sanitized).toBe(false);
    expect('title' in sanitized).toBe(false);
    expect('errorText' in sanitized).toBe(false);
    expect('certError' in sanitized).toBe(false);
    expect(sanitized.consoleErrorCount).toBe(0);
    expect(sanitized.netErrorCount).toBe(0);
    expect(sanitized.visible).toBe(false);
    expect(sanitized.devtoolsOpen).toBe(false);
    expect(sanitized.annotateSupported).toBe(false);
    expect(sanitized.tabs.find((t) => t.id === 'tab-secret')).toMatchObject({ id: 'tab-secret', tainted: true });
    expect('url' in (sanitized.tabs.find((t) => t.id === 'tab-secret') ?? {})).toBe(false);
    expect(buildGuardedPopupTitle(g, taintedTab, registry)).toBe('My Chat · Protected tab');

    // Sync cleanup destroys guest, closes devtools, clears buffers, switches to safeTab
    const activateTab = vi.fn();
    const purgeDownloads = vi.fn();
    const dropPw = vi.fn();
    const settlePerm = vi.fn();
    handleWebContextTainted(
      {
        groups: new Map([['s1', g]]),
        activeTab: (grp) => grp.tabs.find((t) => t.id === grp.activeTabId) ?? grp.tabs[0]!,
        unmountOffscreen: (_grp, t) => t.view?.setBounds({ x: 0, y: 0, width: 0, height: 0 }),
        activateTab,
        settlePermPendingForContext: settlePerm,
        dropPendingPasswordForContext: dropPw,
        purgeDownloadsForContext: purgeDownloads,
        sweepRecordCrops: vi.fn(),
        pushState: vi.fn(),
        send: vi.fn(),
        sendDebugAware: vi.fn(),
        bumpFreezeSeq: vi.fn(),
        registry,
      },
      ctxId,
    );

    expect(settlePerm).toHaveBeenCalledWith(ctxId);
    expect(dropPw).toHaveBeenCalledWith(ctxId);
    expect(purgeDownloads).toHaveBeenCalledWith(ctxId);
    expect(guestDestroy).toHaveBeenCalledTimes(1);
    expect(closeDevTools).toHaveBeenCalledTimes(1);
    expect(taintedTab.consoleErrors).toEqual([]);
    expect(taintedTab.netErrors).toEqual([]);
    expect(g.annotations).toEqual([]);
    expect(activateTab).toHaveBeenCalledWith('s1', 'tab-safe');
  });

  it('rejects trustCert & tabRestore on isolated tabs and blocks window.open / annotateProbe on tainted tabs', async () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'iso' });
    const ctxId = formatBuiltinSecretContextId(part);
    const isoTab = makeTab({
      owner: 'user', // even if owner were user, secretContextId/partitionOverride excludes from restore & trustCert
      partitionOverride: part,
      secretContextId: ctxId,
      certError: { host: 'self-signed.test', fingerprint: 'sha256/123' },
    });
    expect(canTrustCertOnTab(isoTab, registry)).toBe(false);
    expect(extractPersistableGroup(makeGroup([isoTab]))).toBeNull();

    // Pre-taint isolated window.open new-tab propagates isolated options; tainted window.open denies unconditionally
    const newTabSpy = vi.fn(() => null);
    const loadSpy = vi.fn();
    const isoSes = { id: 'iso' } as unknown as Electron.Session;
    const g = makeGroup([isoTab]);
    executeWindowOpen({
      g,
      d: { kind: 'new-tab', target: 'https://secret.example/step2' },
      tab: isoTab,
      loadTabUrl: loadSpy,
      newTab: newTabSpy,
      sessionFor: () => isoSes,
      secretRegistry: registry,
    });
    expect(newTabSpy).toHaveBeenCalledWith(
      g,
      'https://secret.example/step2',
      expect.objectContaining({
        owner: 'agent',
        partitionOverride: part,
        secretContextId: ctxId,
      }),
    );

    // Pre-taint isolated window.open allow-popup MUST NOT return { action: 'allow' } (prevents sync about:blank WindowProxy realm steal)
    newTabSpy.mockClear();
    const isoPopupRes = executeWindowOpen({
      g,
      d: { kind: 'allow-popup', sso: true, width: 500, height: 600 },
      tab: isoTab,
      rawUrl: 'https://sso.example/login',
      loadTabUrl: loadSpy,
      newTab: newTabSpy,
      sessionFor: () => isoSes,
      secretRegistry: registry,
    });
    expect(isoPopupRes).toEqual({ action: 'deny' });
    expect(newTabSpy).toHaveBeenCalledWith(
      g,
      'https://sso.example/login',
      expect.objectContaining({
        owner: 'agent',
        partitionOverride: part,
        secretContextId: ctxId,
        activate: false,
      }),
    );

    // Pre-taint isolated open-external is also denied
    const isoExtRes = executeWindowOpen({
      g,
      d: { kind: 'open-external', url: 'mailto:leak@example.test' },
      tab: isoTab,
      loadTabUrl: loadSpy,
      newTab: newTabSpy,
      sessionFor: () => isoSes,
      secretRegistry: registry,
    });
    expect(isoExtRes).toEqual({ action: 'deny' });

    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill', origin: 'https://secret.example' });
    const denied = executeWindowOpen({
      g,
      d: { kind: 'allow-popup', sso: true, width: 500, height: 600 },
      tab: isoTab,
      loadTabUrl: loadSpy,
      newTab: newTabSpy,
      sessionFor: () => isoSes,
      secretRegistry: registry,
    });
    expect(denied).toEqual({ action: 'deny' });

    // annotateProbe zero-evals on tainted tab
    const ensureDbg = vi.fn();
    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', g]]),
      activeTab: () => isoTab,
      annotateSupported: () => false,
      lang: () => 'en',
      theme: () => 'dark',
      cfg: () => ({} as never),
      ensureDebugger: ensureDbg,
      ensureCapture: vi.fn(async () => undefined),
      focusMainWindow: vi.fn(),
      pushState: vi.fn(),
      send: vi.fn(),
      secretRegistry: registry,
    });
    expect(await recorder.annotateProbe('s1', 'input[value^="s"]')).toBe(false);
    expect(ensureDbg).not.toHaveBeenCalled();
  });

  it('armIsolatedClipboardGuard installs CDP Page.addScriptToEvaluateOnNewDocument on isolated tabs, skips normal tabs, and latches preloadError on failure', async () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'guard-test' });
    const ctxId = formatBuiltinSecretContextId(part);
    const isoTab = makeTab({ id: 'tab-iso', partitionOverride: part, secretContextId: ctxId });
    const normalTab = makeTab({ id: 'tab-norm' });

    const normalSend = vi.fn(async () => ({}));
    await armIsolatedClipboardGuard(normalTab, { sendCommand: normalSend }, registry);
    expect(normalSend).not.toHaveBeenCalled();

    const isoSend = vi.fn(async () => ({ identifier: '1' }));
    await armIsolatedClipboardGuard(isoTab, { sendCommand: isoSend }, registry);
    expect(isoSend).toHaveBeenCalledWith('Page.addScriptToEvaluateOnNewDocument', {
      source: ISOLATED_CLIPBOARD_GUARD_SCRIPT,
    });
    expect(isoSend).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: ISOLATED_CLIPBOARD_GUARD_SCRIPT,
      silent: true,
    });
    expect(registry.hasPreloadError(ctxId)).toBe(false);

    const failSend = vi.fn(async () => {
      throw new Error('cdp-broken');
    });
    isoTab.frameReady = true;
    isoTab.captureReady = true;
    await expect(armIsolatedClipboardGuard(isoTab, { sendCommand: failSend }, registry)).rejects.toThrow('cdp-broken');
    expect(registry.hasPreloadError(ctxId)).toBe(true);
    expect(isoTab.frameReady).toBe(false);
    expect(isoTab.captureReady).toBe(false);
    expect(isoTab.clipboardGuardReady).toBe(false);
    expect(isIsolatedTabLoadBlocked(isoTab, registry)).toBe(true);
  });

  it('Round-1 回归（antigravity P0/P1/P2 + kimi P1/P2）：跨站 OOPIF 子 target 注入剪贴板守卫、viewIfTabNotTainted、noteUrl 无 sessionId 防绕过与可重复 Map 生命周期重试', async () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'oopif' });
    const ctxId = formatBuiltinSecretContextId(part);
    const isoTab = makeTab({ id: 'tab-oo', partitionOverride: part, secretContextId: ctxId });

    // 1. 跨站 OOPIF 子 target：onAttachedToTarget 必须在 Runtime.runIfWaitingForDebugger 之前注入守卫
    const calls: string[] = [];
    const okDbg = {
      sendCommand: vi.fn(async (method: string, _params?: unknown, sid?: string) => {
        calls.push(`${method}@${sid ?? 'root'}`);
        return {};
      }),
    } as unknown as Electron.Debugger;
    isoTab.dbg = okDbg;
    const resumedEvents: string[] = [];
    const okResumed = await onAttachedToTarget(
      isoTab,
      { sessionId: 'oopif-sid-1', targetInfo: { type: 'iframe' } },
      {
        beforeIframeResume: (sid) => armIsolatedSubtargetClipboardGuard(isoTab, isoTab.dbg, sid, registry),
        isTainted: () => registry.isContextTainted(ctxId),
        onResumed: (sid) => {
          calls.push(`onResumed@${sid}`);
          resumedEvents.push(sid);
        },
      },
    );
    expect(okResumed).toBe(true);
    expect(resumedEvents).toEqual(['oopif-sid-1']);
    const idxGuard = calls.indexOf('Page.addScriptToEvaluateOnNewDocument@oopif-sid-1');
    const idxResume = calls.indexOf('Runtime.runIfWaitingForDebugger@oopif-sid-1');
    const idxOnResumed = calls.indexOf('onResumed@oopif-sid-1');
    expect(idxGuard).toBeGreaterThanOrEqual(0);
    expect(idxResume).toBeGreaterThan(idxGuard);
    expect(idxOnResumed).toBeGreaterThan(idxResume);
    // 尚未 onResumed 时跨站 iframe 子会话仍进入 execCtxCache（防漏采 isDefault: true 主上下文），worker 不进入
    isoTab.netSessions.set('sw-sid-1', 'service_worker');
    expect(shouldCacheExecContextForSession(isoTab, 42, 'oopif-sid-1', () => false)).toBe(true);
    expect(shouldCacheExecContextForSession(isoTab, 42, 'sw-sid-1', () => false)).toBe(false);

    // 2. 已 tainted 隔离页的跨站 OOPIF 守卫安装失败 -> fail-closed 标记 preloadError、不放行 Runtime.runIfWaitingForDebugger 且不调用 onResumed
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    const failCalls: string[] = [];
    const failResumed: string[] = [];
    const failDbg = {
      sendCommand: vi.fn(async (method: string, _params?: unknown, sid?: string) => {
        failCalls.push(`${method}@${sid ?? 'root'}`);
        if (method === 'Page.addScriptToEvaluateOnNewDocument') throw new Error('oopif-guard-fail');
        return {};
      }),
    } as unknown as Electron.Debugger;
    isoTab.dbg = failDbg;
    const failOk = await onAttachedToTarget(
      isoTab,
      { sessionId: 'oopif-sid-2', targetInfo: { type: 'iframe' } },
      {
        beforeIframeResume: (sid) => armIsolatedSubtargetClipboardGuard(isoTab, isoTab.dbg, sid, registry),
        isTainted: () => registry.isContextTainted(ctxId),
        onResumed: (sid) => { failResumed.push(sid); },
      },
    );
    expect(failOk).toBe(false);
    expect(registry.hasPreloadError(ctxId)).toBe(true);
    expect(failCalls).not.toContain('Runtime.runIfWaitingForDebugger@oopif-sid-2');
    expect(failResumed).toEqual([]);

    // 2b. 未暴露（frameReady=false 且 frozen=false）的隔离 agent 页签必须仍被 buildFrozenAgentTabTargets 收录，避免僵尸页永久锁死 taint
    const unexposedIsoTab = makeTab({
      id: 'tab-unexposed-iso',
      owner: 'agent',
      sessionId: 's1',
      frozen: false,
      frameReady: false,
      partitionOverride: part,
      secretContextId: ctxId,
    });
    const unexposedTargets = buildFrozenAgentTabTargets(makeGroup([unexposedIsoTab]), new Set(), 's1');
    expect(unexposedTargets).toHaveLength(1);
    expect(unexposedTargets[0]).toMatchObject({
      tabId: 'tab-unexposed-iso',
      secretContextId: ctxId,
      ready: false,
    });
    expect(unexposedTargets[0]?.frozen).toBeUndefined();

    // 3. viewIfTabNotTainted 拦截 tainted 视图重挂；isTabIsolatedOrTainted 出生期即拦右键菜单；noteUrl 缺 sessionId fail-closed
    const fakeView = { id: 'v' } as unknown as WebTab['view'];
    isoTab.view = fakeView;
    expect(viewIfTabNotTainted(isoTab, registry)).toBeNull();
    expect(isTabIsolatedOrTainted(isoTab, new SecretContextRegistry())).toBe(true);
    const gMap = new Map<string, WebGroup>([['s1', makeGroup([isoTab])]]);
    expect(isActiveTabIsolatedOrTainted(undefined, (grp) => grp.tabs[0]!, new SecretContextRegistry(), gMap.values())).toBe(true);

    // 4. IsolatedPartitionLifecycleTracker：传入真实 Map 重复遍历（非一次性耗尽迭代器），清理中途新增引用绝不释放，失败后支持 retryFailedClears
    const reg2 = new SecretContextRegistry();
    const p2 = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'retry-p' });
    const c2 = formatBuiltinSecretContextId(p2);
    reg2.markTainted(c2, { sessionId: 's1', reason: 'secret-fill' });
    const tracker = new IsolatedPartitionLifecycleTracker();
    const emptyMap = new Map<string, WebGroup>([['s1', makeGroup([])]]);

    // 4a. clearData 挂起期间同 Map 出现新引用 -> 第二次复核必须看到新引用并拒绝释放！
    let resolveClear!: () => void;
    const clearPromise = tracker.tryClearAndReleasePartition({
      partition: p2,
      groups: emptyMap,
      clearData: () => new Promise<void>((r) => { resolveClear = r; }),
      registry: reg2,
    });
    emptyMap.get('s1')!.tabs.push(makeTab({ id: 't-reborn', partitionOverride: p2, secretContextId: c2 }));
    resolveClear();
    expect(await clearPromise).toBe(false);
    expect(reg2.isContextTainted(c2)).toBe(true);

    // 4b. 清空引用后 clearData 首次失败 -> 保留墓碑不释放；随后 retryFailedClears 成功并释放 taint
    emptyMap.get('s1')!.tabs.length = 0;
    let shouldFail = true;
    const clearFn = vi.fn(async () => {
      if (shouldFail) throw new Error('disk-busy');
    });
    expect(await tracker.tryClearAndReleasePartition({ partition: p2, groups: emptyMap, clearData: clearFn, registry: reg2 })).toBe(false);
    expect(reg2.isContextTainted(c2)).toBe(true);
    shouldFail = false;
    await tracker.retryFailedClears({ groups: emptyMap, clearData: clearFn, registry: reg2 });
    expect(reg2.isContextTainted(c2)).toBe(false);
  });

  it('WebDownloadHost fail-closes isolated missing wc and purges tainted downloads with strict done order', () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'dl' });
    const ctxId = formatBuiltinSecretContextId(part);

    // 1. Isolated partition with missing wc -> fail-closed cancel immediately (no setSavePath)
    expect(
      resolveDownloadTaintDecision({
        wc: undefined,
        partition: part,
        groups: [],
        registry,
      }),
    ).toEqual({ allow: false });

    const cancel = vi.fn();
    const setSavePath = vi.fn();
    const fakeItem = {
      cancel,
      setSavePath,
      getFilename: () => 'secret.txt',
      getURL: () => 'https://secret.example/file',
      getTotalBytes: () => 10,
      on: vi.fn(),
      once: vi.fn(),
    } as unknown as Electron.DownloadItem;

    const host = new WebDownloadHost({
      groups: new Map(),
      activeTab: () => makeTab(),
      send: vi.fn(),
      pushState: vi.fn(),
      findTabByWc: () => null,
      resolveGroupSessionId: (s) => s,
      secretRegistry: registry,
    });
    host.trackDownload(fakeItem, undefined, part);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(setSavePath).not.toHaveBeenCalled();

    // 2. Pre-taint live download on valid isolated tab -> purgeContext cancels + removes + emits removed
    const isoSes = {} as Electron.Session;
    registerIsolatedSession(isoSes, part);
    const wc = makeFakeWc(77, isoSes);
    const isoTab = makeTab({ partitionOverride: part, secretContextId: ctxId, view: { webContents: wc } as never });
    const g = makeGroup([isoTab]);
    const send = vi.fn();
    const host2 = new WebDownloadHost({
      groups: new Map([['s1', g]]),
      activeTab: () => isoTab,
      send,
      pushState: vi.fn(),
      findTabByWc: (id) => (id === 77 ? { g, tab: isoTab } : null),
      resolveGroupSessionId: (s) => s,
      sessionFor: () => isoSes,
      secretRegistry: registry,
    });
    let doneHandler: ((e: unknown, state: string) => void) | undefined;
    const cancel2 = vi.fn();
    const liveItem = {
      cancel: cancel2,
      setSavePath: vi.fn(),
      getFilename: () => 'export.csv',
      getURL: () => 'https://secret.example/export.csv',
      getTotalBytes: () => 128,
      on: vi.fn(),
      once: vi.fn((ev: string, fn: (e: unknown, state: string) => void) => {
        if (ev === 'done') doneHandler = fn;
      }),
    } as unknown as Electron.DownloadItem;
    host2.trackDownload(liveItem, wc, part);
    expect(host2.downloadSnapshot('s1')).toHaveLength(1);

    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill', origin: 'https://secret.example' });
    host2.purgeContext(ctxId);
    expect(cancel2).toHaveBeenCalledTimes(1);
    expect(host2.downloadSnapshot('s1')).toEqual([]);
    expect(send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 's1', removed: expect.any(Array) }),
    );
    // Late done callback after purgeContext must NOT re-emit download item
    send.mockClear();
    doneHandler?.({}, 'cancelled');
    expect(send).not.toHaveBeenCalled();
  });

  it('handleSelectClientCertificate blocks mTLS auto-selection from birth on isolated tabs/guests with zero url/subject logging, and redacts normal user tab url', () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'mtls' });
    const ctxId = formatBuiltinSecretContextId(part);
    const cert = { subjectName: 'CN=RealUserClientCert' };

    const isoTab = makeTab({ id: 't-iso', partitionOverride: part, secretContextId: ctxId });
    const userTab = makeTab({ id: 't-user', owner: 'user', partitionOverride: undefined, secretContextId: undefined });
    const g = makeGroup([userTab, isoTab]);

    const webBrowserStub = {
      ownsWebContents: (id: number) => id === 10 || id === 11,
      findTabOrGuestByWc: (id: number) => {
        if (id === 10) return { g, tab: userTab, guest: false, isolated: false };
        if (id === 11) return { g, tab: isoTab, guest: false, isolated: true, secretContextId: ctxId };
        return null;
      },
    };

    // 1. Isolated tab with single cert -> MUST preventDefault + callback() (no cert) and omit url & subject from logs
    const preventIso = vi.fn();
    const cbIso = vi.fn();
    const infoIso = vi.fn();
    const warnIso = vi.fn();
    handleSelectClientCertificate({
      event: { preventDefault: preventIso },
      wc: { id: 11 },
      url: 'https://corp.secret/login?token=topsecret#frag',
      list: [cert],
      callback: cbIso,
      webBrowser: webBrowserStub,
      secretRegistry: registry,
      logger: { info: infoIso, warn: warnIso },
    });
    expect(preventIso).toHaveBeenCalledTimes(1);
    expect(cbIso).toHaveBeenCalledWith();
    expect(cbIso).not.toHaveBeenCalledWith(cert);
    const isoLogPayload = JSON.stringify(infoIso.mock.calls);
    expect(isoLogPayload).not.toContain('corp.secret');
    expect(isoLogPayload).not.toContain('RealUserClientCert');

    // 2. Normal user tab with single cert -> preserves auto-selection and redacts url query/hash
    const preventUser = vi.fn();
    const cbUser = vi.fn();
    const infoUser = vi.fn();
    handleSelectClientCertificate({
      event: { preventDefault: preventUser },
      wc: { id: 10 },
      url: 'https://corp.example/login?token=topsecret&ok=1#frag',
      list: [cert],
      callback: cbUser,
      webBrowser: webBrowserStub,
      secretRegistry: registry,
      logger: { info: infoUser, warn: vi.fn() },
    });
    expect(preventUser).toHaveBeenCalledTimes(1);
    expect(cbUser).toHaveBeenCalledWith(cert);
    expect(infoUser).toHaveBeenCalledWith(
      'web.cert',
      'mTLS client certificate auto-selected',
      expect.objectContaining({
        url: 'https://corp.example/login?token=***&ok=1',
        subject: 'CN=RealUserClientCert',
      }),
    );
  });

  it('Round-2 回归（antigravity P1-2/P2-3/4/5/6 + kimi P1-1/5）：Target.setAutoAttach 失败 fail-closed、预 taint 守卫失败零放行/零污染、resume 超时不触发 onResumed、布尔捕获与就绪复核', async () => {
    const registry = new SecretContextRegistry();
    const part = formatBuiltinIsolatedPartition('s1', { kind: 'named', name: 'r2' });
    const ctxId = formatBuiltinSecretContextId(part);

    // 1. A-P2-5: ISOLATED_CLIPBOARD_GUARD_SCRIPT 使用原始布尔 true 而非 { capture: true }，免疫 Object.prototype.signal/once 污染
    expect(ISOLATED_CLIPBOARD_GUARD_SCRIPT).toContain("callFn.call(addEvt, targetWin, 'copy', blockCopy, true)");
    expect(ISOLATED_CLIPBOARD_GUARD_SCRIPT).not.toContain('{ capture: true }');

    // 2. A-P1-2 (main): armIsolatedClipboardGuard 显式要求 Target.setAutoAttach 成功，失败即 fail-closed 标记 preloadError
    const tabMain = makeTab({ id: 'tab-r2-main', partitionOverride: part, secretContextId: ctxId, frameReady: true, captureReady: true });
    const badAutoAttachDbg = {
      sendCommand: vi.fn(async (method: string) => {
        if (method === 'Target.setAutoAttach') throw new Error('autoattach-denied');
        return {};
      }),
    } as unknown as Electron.Debugger;
    await expect(armIsolatedClipboardGuard(tabMain, badAutoAttachDbg, registry)).rejects.toThrow('autoattach-denied');
    expect(tabMain.clipboardGuardReady).toBe(false);
    expect(tabMain.frameReady).toBe(false);
    expect(tabMain.captureReady).toBe(false);
    expect(registry.hasPreloadError(ctxId)).toBe(true);

    // 3. A-P1-2 (grandchild) + A-P2-3/4 (pre-taint): OOPIF 递归 Target.setAutoAttach 失败 -> 返回 false，且即使预 taint 也不发 Runtime.enable、清理 netSessions、触发 onRejected、不调 onResumed
    const reg2 = new SecretContextRegistry();
    const tabSub = makeTab({ id: 'tab-r2-sub', partitionOverride: part, secretContextId: ctxId });
    const subCalls: string[] = [];
    tabSub.dbg = {
      sendCommand: vi.fn(async (method: string, _params?: unknown, sid?: string) => {
        subCalls.push(`${method}@${sid ?? 'root'}`);
        if (method === 'Target.setAutoAttach') throw new Error('child-autoattach-failed');
        return {};
      }),
    } as unknown as Electron.Debugger;
    const rejectedSids: string[] = [];
    const resumedSids: string[] = [];
    const okSub = await onAttachedToTarget(
      tabSub,
      { sessionId: 'oopif-r2-1', targetInfo: { type: 'iframe', url: '' } },
      {
        beforeIframeResume: (sid, url) => armIsolatedSubtargetClipboardGuard(tabSub, tabSub.dbg, sid, reg2, url),
        isTainted: () => false, // 预 taint 也必须 fail-closed！
        onResumed: (sid) => { resumedSids.push(sid); },
        onRejected: (sid) => { rejectedSids.push(sid); },
      },
    );
    expect(okSub).toBe(false);
    expect(reg2.hasPreloadError(ctxId)).toBe(true);
    expect(rejectedSids).toEqual(['oopif-r2-1']);
    expect(resumedSids).toEqual([]);
    expect(tabSub.netSessions.has('oopif-r2-1')).toBe(false);
    expect(tabSub.netDisabledSessions.has('oopif-r2-1')).toBe(true);
    expect(subCalls).not.toContain('Runtime.enable@oopif-r2-1');
    expect(subCalls).not.toContain('Runtime.runIfWaitingForDebugger@oopif-r2-1');

    // 3b. A-P2-3: reattach 到已提交的非空 OOPIF 文档（targetUrl 非空）时触发 Runtime.evaluate 补防
    const reattachCalls: string[] = [];
    tabSub.dbg = {
      sendCommand: vi.fn(async (method: string) => {
        reattachCalls.push(method);
        return {};
      }),
    } as unknown as Electron.Debugger;
    expect(await armIsolatedSubtargetClipboardGuard(tabSub, tabSub.dbg, 'oopif-re', reg2, 'https://cross.example/frame')).toBe(true);
    expect(reattachCalls).toContain('Runtime.evaluate');

    // 4. K-P1-1: 隔离页签未设置 clipboardGuardReady 时 isTabGuardReadyForCapture 与 isTabDebuggerReadyForSecretFill 均返回 false
    const attachedDbg = { isAttached: () => true } as unknown as Electron.Debugger;
    const unreadyIso = makeTab({ partitionOverride: part, secretContextId: ctxId, dbg: attachedDbg, clipboardGuardReady: false });
    expect(isTabGuardReadyForCapture(unreadyIso)).toBe(false);
    expect(isTabDebuggerReadyForSecretFill(unreadyIso)).toBe(false);
    unreadyIso.clipboardGuardReady = true;
    expect(isTabGuardReadyForCapture(unreadyIso)).toBe(true);
    expect(isTabDebuggerReadyForSecretFill(unreadyIso)).toBe(true);
    expect(isIsolatedSpecTainted({ secretContextId: ctxId }, registry)).toBe(false);
    registry.markTainted(ctxId, { sessionId: 's1', reason: 'secret-fill' });
    expect(isIsolatedSpecTainted({ secretContextId: ctxId }, registry)).toBe(true);

    // 5. A-P2-6: cleanupAnnotationTempFiles 清理已落盘粘贴图与裁图目录（无异常）
    const tmpDir = mkdtempSync(join(tmpdir(), 'cs-ann-clean-'));
    const pasteFile = join(tmpDir, 'paste.png');
    const cropDir = mkdtempSync(join(tmpdir(), 'cs-ann-crop-'));
    const cropFile = join(cropDir, 'crop.png');
    const { writeFileSync, existsSync } = await import('node:fs');
    writeFileSync(pasteFile, 'x');
    writeFileSync(cropFile, 'y');
    await cleanupAnnotationTempFiles([pasteFile], cropFile);
    expect(existsSync(pasteFile)).toBe(false);
    expect(existsSync(cropDir)).toBe(false);

    // 6. Round-3 P2-1: waitingForDebugger === true 即使预填非空 URL 也跳过 Runtime.evaluate；
    //    waitingForDebugger === false 即使 about:blank 也补跑 Runtime.evaluate
    const pausedCalls: string[] = [];
    const pausedDbg = {
      sendCommand: vi.fn(async (m: string) => { pausedCalls.push(m); return {}; }),
    } as unknown as Electron.Debugger;
    expect(await armIsolatedSubtargetClipboardGuard(tabSub, pausedDbg, 'oopif-paused', reg2, 'https://cross.example/frame', true)).toBe(true);
    expect(pausedCalls).not.toContain('Runtime.evaluate');

    const reattachBlankCalls: string[] = [];
    const reattachBlankDbg = {
      sendCommand: vi.fn(async (m: string) => { reattachBlankCalls.push(m); return {}; }),
    } as unknown as Electron.Debugger;
    expect(await armIsolatedSubtargetClipboardGuard(tabSub, reattachBlankDbg, 'oopif-reblank', reg2, 'about:blank', false)).toBe(true);
    expect(reattachBlankCalls).toContain('Runtime.evaluate');

    // 7. Round-3 P3-1 / P3-4: isTargetExposedForBridge 与 evictRejectedOopifSession
    expect(isTargetExposedForBridge(makeTab({ partitionOverride: part, secretContextId: ctxId, clipboardGuardReady: false }), true)).toBe(false);
    expect(isTargetExposedForBridge(makeTab({ partitionOverride: part, secretContextId: ctxId, clipboardGuardReady: true }), true)).toBe(true);
    expect(isTargetExposedForBridge(makeTab({ partitionOverride: undefined, secretContextId: undefined, clipboardGuardReady: false }), true)).toBe(true);

    const clearedCache: Array<[number, string | undefined]> = [];
    const emittedDetach: Array<[number, unknown]> = [];
    evictRejectedOopifSession(
      99,
      'sid-rej',
      { clear: (wc, s) => clearedCache.push([wc, s]) },
      { onDetached: (_wc, p) => ({ sessionId: String(p.sessionId) }) },
      (wc, ev) => emittedDetach.push([wc, ev]),
    );
    expect(clearedCache).toEqual([[99, 'sid-rej']]);
    expect(emittedDetach).toEqual([[99, { kind: 'detached', target: { sessionId: 'sid-rej' } }]]);

    // 8. Round-3 P2-2: destroyViewImpl 同步清零 tab.clipboardGuardReady
    const { destroyViewImpl } = await import('./webTabLifecycle');
    const destroyedIsoTab = makeTab({ partitionOverride: part, secretContextId: ctxId, clipboardGuardReady: true });
    destroyViewImpl(
      {
        getWin: () => null,
        clearCdpSub: vi.fn(),
        settlePermPendingIfGroup: vi.fn(),
        sweepRecordCrops: vi.fn(),
        evictPasswordPrompt: vi.fn(),
      } as never,
      makeGroup([destroyedIsoTab]),
      destroyedIsoTab,
    );
    expect(destroyedIsoTab.clipboardGuardReady).toBe(false);
  });
});
