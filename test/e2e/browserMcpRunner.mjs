/**
 * browserMcpRunner.mjs —— Step 0 真实 Electron WCV 浏览器 MCP 表征运行器。
 *
 * 运行：npx electron test/e2e/browserMcpRunner.mjs
 *
 * 严格复用 scripts/e2e-browser-computer.mjs:153-186 的 esbuild + electron-shim 模式，
 * 在隔离 userData 下加载真实 WebBrowserService + 隐藏宿主窗 + 真实 WebContentsView +
 * BuiltinCdpBridge + BrowserService，零外网驱动 browserTestbedServer 的 4 类对抗页面，
 * 留存 JSON + 截图表征证据到 .dev/workdir/browser-mcp-testbed/（gitignored）。
 */

import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { app, BrowserWindow } = createRequire(import.meta.url)('electron');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RUN_ID = `run-${Date.now()}`;
const WORKDIR = join(ROOT, '.dev', 'workdir', 'browser-mcp-testbed');
const USERDATA = join(WORKDIR, RUN_ID, 'userdata');
const DOWNLOADS_DIR = join(WORKDIR, RUN_ID, 'downloads');
const WORKSPACE_ROOT = join(WORKDIR, RUN_ID, 'workspace');
const BUNDLE_DIR = join(WORKDIR, 'bundle');
const REPORT_PATH = join(WORKDIR, 'report.json');
const OVERALL_TIMEOUT_MS = 180_000;

mkdirSync(USERDATA, { recursive: true });
mkdirSync(DOWNLOADS_DIR, { recursive: true });
mkdirSync(WORKSPACE_ROOT, { recursive: true });
app.setPath('userData', USERDATA);
app.setPath('downloads', DOWNLOADS_DIR);

const results = [];
let passed = 0;
let failed = 0;
let skipped = 0;

function check(name, ok, detail = '') {
  results.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
  if (ok) {
    passed++;
    console.log(`[PASS] ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    console.log(`[FAIL] ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const textOf = (r) =>
  (r?.content ?? [])
    .filter((c) => c?.type === 'text')
    .map((c) => c.text)
    .join('\n');
const imageOf = (r) => (r?.content ?? []).find((c) => c?.type === 'image');
const isErr = (r) => r?.isError === true;

const resources = { browser: undefined, webBrowser: undefined, testbed: undefined, win: undefined };
let finished = false;

async function finish(code, extra = {}) {
  if (finished) return;
  finished = true;
  try {
    await resources.browser?.stop().catch(() => undefined);
    resources.webBrowser?.dispose?.();
    await resources.testbed?.close().catch(() => undefined);
    if (resources.win && !resources.win.isDestroyed()) resources.win.destroy();
  } catch {
    /* best effort cleanup */
  }
  console.log(`\n========== WCV Characterization Summary ==========`);
  console.log(`PASS=${passed} FAIL=${failed} SKIP=${skipped}`);
  try {
    mkdirSync(WORKDIR, { recursive: true });
    writeFileSync(
      REPORT_PATH,
      JSON.stringify({ at: new Date().toISOString(), runId: RUN_ID, passed, failed, skipped, results, ...extra }, null, 2),
      'utf8',
    );
    console.log(`Report -> ${REPORT_PATH}`);
  } catch (err) {
    console.error('[testbed] report write failed:', err);
  }
  // 正常通过时清理当次临时 Chromium profile（失败时保留现场以便排查，防止高频回归堆积磁盘）
  if (code === 0) {
    try {
      rmSync(join(WORKDIR, RUN_ID), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  app.exit(code);
}

process.on('unhandledRejection', (err) => {
  console.error('[testbed] unhandledRejection:', err);
  void finish(1, { fatal: String(err) });
});

async function main() {
  await app.whenReady();

  // Reuse esbuild + electron-shim template (scripts/e2e-browser-computer.mjs:153-186)
  const esbuild = await import('esbuild');
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const electronShim = join(BUNDLE_DIR, 'electron-shim.mjs');
  writeFileSync(
    electronShim,
    `import { createRequire } from 'node:module';\n` +
      `const electron = createRequire(import.meta.url)('electron');\n` +
      `export const {\n` +
      `  app, BrowserWindow, WebContentsView, View, session, contentTracing,\n` +
      `  nativeImage, nativeTheme, desktopCapturer, screen, ipcMain, powerMonitor, shell,\n` +
      `  net, Menu, dialog, clipboard, safeStorage, webContents, Notification, protocol\n` +
      `} = electron;\n` +
      `export default electron;\n`,
    'utf8',
  );

  const preloadDir = join(WORKDIR, 'preload');
  mkdirSync(preloadDir, { recursive: true });
  await esbuild.build({
    entryPoints: { webview: join(ROOT, 'src/preload/webview.ts') },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    alias: { '@shared': join(ROOT, 'src/shared') },
    outdir: preloadDir,
    outExtension: { '.js': '.cjs' },
    logLevel: 'silent',
  });

  await esbuild.build({
    entryPoints: {
      WebBrowserService: join(ROOT, 'src/main/webbrowser/WebBrowserService.ts'),
      BrowserService: join(ROOT, 'src/main/browser/BrowserService.ts'),
      browserTestbedServer: join(ROOT, 'test/e2e/fixtures/browserTestbedServer.ts'),
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    alias: { '@shared': join(ROOT, 'src/shared'), electron: electronShim },
    outdir: BUNDLE_DIR,
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });

  const { WebBrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'WebBrowserService.mjs')).href);
  const { BrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'BrowserService.mjs')).href);
  const { startBrowserTestbedServer, TESTBED_MARKERS } = await import(
    pathToFileURL(join(BUNDLE_DIR, 'browserTestbedServer.mjs')).href
  );

  const testbed = await startBrowserTestbedServer();
  resources.testbed = testbed;

  const settingsData = {
    language: 'en',
    themeMode: 'light',
    zoomFactor: 1,
    fsGuard: [],
    browserUse: {
      enabled: true,
      mode: 'builtin',
      warmStart: false,
      navWhitelist: ['127.0.0.1', 'localhost'],
      devtoolsWhitelist: ['127.0.0.1', 'localhost'],
      agentTabs: true,
      devtoolsReadPolicy: 'session',
    },
    browser: {
      urlOpenPreference: 'ask',
      partitionScope: 'project',
      ownershipRules: [],
      trustedCerts: [],
      tabLimit: 20,
      viewLruLimit: 8,
      viewportDefault: 'adaptive',
      devtoolsMode: 'detach',
      annotateDefaultAction: 'send',
      envAnnotateConfirm: false,
      ntlmWhitelist: '',
      passwordManager: false,
      pageNotifications: false,
      permissions: {
        geolocation: 'deny',
        notifications: 'deny',
        media: 'deny',
        pointerLock: 'deny',
        fullscreen: 'deny',
        openExternal: 'deny',
      },
      popupBounds: null,
      restoreTabs: false,
    },
  };
  const settingsStub = {
    get: () => settingsData,
    onChanged: () => () => undefined,
  };

  const win = new BrowserWindow({ show: false, width: 1024, height: 768 });
  resources.win = win;
  const capturedEvents = [];
  let approvalMode = 'default';
  let autoAnswer = null;

  const webBrowser = new WebBrowserService(settingsStub, null);
  resources.webBrowser = webBrowser;
  webBrowser.attach(win);

  const browser = new BrowserService(settingsStub, webBrowser);
  resources.browser = browser;
  browser.attach(win.webContents);
  browser.setExternalEmitter((envelope) => {
    capturedEvents.push(envelope);
    if (envelope?.event?.type === 'permission.request' && autoAnswer) {
      const reqId = envelope.event.requestId;
      const decision = typeof autoAnswer === 'function' ? autoAnswer(envelope.event) : autoAnswer;
      setTimeout(() => {
        browser.answerPermission(reqId, decision);
      }, 20);
    }
  });
  browser.bindSessionResolver((sid) => ({
    engine: 'codex',
    permissionMode: approvalMode,
    planMode: false,
    root: WORKSPACE_ROOT,
    hostSessionId: undefined,
    hostRoot: WORKSPACE_ROOT,
    hostLabel: sid,
  }));

  const SID = 'testbed-s1';

  // C1: get_capabilities in builtin mode
  const capRes = await browser.execute(SID, 'get_capabilities', {});
  const capJson = !isErr(capRes) ? JSON.parse(textOf(capRes)) : null;
  check(
    'C1 get_capabilities builtin + multiTab + downloads',
    !isErr(capRes) && capJson?.hostMode === 'builtin' && capJson?.multiTab === true && capJson?.capabilities?.downloads === true,
    JSON.stringify(capJson ?? textOf(capRes)).slice(0, 140),
  );

  // C2: new_page (tab-a) + list_pages + snapshot + find + anti-focus-stealing
  autoAnswer = 'allow';
  const newA = await browser.execute(SID, 'new_page', { url: testbed.urls.tabA, width: 800, height: 600 });
  const newAText = textOf(newA);
  const pageIdA = newAText.match(/pageId=([a-zA-Z0-9_-]+)/)?.[1] ?? '';
  check('C2a new_page /tab-a opens background WCV tab', !isErr(newA) && pageIdA.length > 0, `pageIdA=${pageIdA}`);

  const list1 = await browser.execute(SID, 'list_pages', {});
  check('C2b list_pages exposes pageIdA and /tab-a', !isErr(list1) && textOf(list1).includes(pageIdA) && textOf(list1).includes('/tab-a'), textOf(list1).slice(0, 140).replace(/\n/g, ' | '));

  const snapA = await browser.execute(SID, 'snapshot', { pageId: pageIdA });
  check('C2c snapshot on real WCV returns AX tree + uid + marker', !isErr(snapA) && textOf(snapA).includes('uid=') && textOf(snapA).includes(TESTBED_MARKERS.tabA), `len=${textOf(snapA).length}`);

  const findA = await browser.execute(SID, 'find', { pageId: pageIdA, query: TESTBED_MARKERS.tabA });
  check('C2d find matches marker on /tab-a', !isErr(findA) && textOf(findA).includes(TESTBED_MARKERS.tabA), textOf(findA).slice(0, 100));
  check('C2e hidden host window stayed unfocused (Contract 772)', !win.isFocused(), `focused=${win.isFocused()}`);

  // C3: Multi-tab isolation
  const newB = await browser.execute(SID, 'new_page', { url: testbed.urls.tabB, width: 800, height: 600 });
  const pageIdB = textOf(newB).match(/pageId=([a-zA-Z0-9_-]+)/)?.[1] ?? '';
  const list2 = await browser.execute(SID, 'list_pages', {});
  const snapB = await browser.execute(SID, 'snapshot', { pageId: pageIdB });
  check(
    'C3 multi-tab isolation (distinct pageIds & isolated content)',
    !isErr(newB) && pageIdB.length > 0 && pageIdB !== pageIdA && textOf(list2).includes(pageIdA) && textOf(list2).includes(pageIdB) && textOf(snapB).includes(TESTBED_MARKERS.tabB) && !textOf(snapB).includes(TESTBED_MARKERS.tabA),
    `pageIdA=${pageIdA}, pageIdB=${pageIdB}`,
  );

  // C4: Controlled input + approval flow + native JS dialog
  const approvalCountBefore = capturedEvents.filter((e) => e?.event?.type === 'permission.request').length;
  const navForm = await browser.execute(SID, 'navigate_page', { pageId: pageIdB, url: testbed.urls.formDialog });
  const fillRes = await browser.execute(SID, 'fill', { pageId: pageIdB, selector: '#controlled-input', value: 'hello-wcv-0' });
  const submitRes = await browser.execute(SID, 'click', { pageId: pageIdB, selector: '#btn-submit' });
  const formSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdB });
  const approvalCountAfter = capturedEvents.filter((e) => e?.event?.type === 'permission.request').length;
  check(
    'C4a controlled input fill + submit via real approval channel',
    !isErr(navForm) && !isErr(fillRes) && !isErr(submitRes) && textOf(formSnap).includes('submitted:hello-wcv-0') && approvalCountAfter > approvalCountBefore,
    `approvals=${approvalCountAfter - approvalCountBefore}`,
  );

  const confirmClick = await browser.execute(SID, 'click', { pageId: pageIdB, selector: '#btn-confirm' });
  const dialogRes = await browser.execute(SID, 'handle_dialog', { pageId: pageIdB, action: 'accept' });
  const postDialogSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdB });
  check(
    'C4b JS confirm dialog handled cleanly via handle_dialog',
    !isErr(dialogRes) && textOf(postDialogSnap).includes('dialog:confirmed'),
    `clickErr=${isErr(confirmClick)} dialogRes=${textOf(dialogRes).slice(0, 80)}`,
  );

  // C5: Real WCV take_screenshot on styled /tab-a
  const selA = await browser.execute(SID, 'select_page', { pageId: pageIdA });
  const shotA = await browser.execute(SID, 'take_screenshot', { pageId: pageIdA });
  const shotImg = imageOf(shotA);
  if (shotImg?.data) {
    writeFileSync(join(WORKDIR, 'tab-a-baseline.jpg'), Buffer.from(shotImg.data, 'base64'));
  }
  const shotText = textOf(shotA);
  const evMatch = shotText.match(/\[screenshotEvidence\]\s*(\{[^\n]+\})/);
  let evParsed = null;
  if (evMatch) {
    try {
      evParsed = JSON.parse(evMatch[1]);
    } catch {
      evParsed = null;
    }
  }
  const evOk = Boolean(
    evParsed &&
    typeof evParsed.title === 'string' &&
    evParsed.title.length > 0 &&
    typeof evParsed.inlineScale === 'number' &&
    evParsed.inlineScale > 0 &&
    typeof evParsed.dpr === 'number' &&
    evParsed.dpr > 0 &&
    typeof evParsed.md5 === 'string' &&
    /^[0-9a-f]{32}$/.test(evParsed.md5),
  );
  check(
    'C5 take_screenshot on real WCV produces non-empty image + [screenshotEvidence] metadata',
    !isErr(selA) && !isErr(shotA) && Boolean(shotImg?.data && shotImg.data.length > 500) && evOk,
    `b64Len=${shotImg?.data?.length ?? 0} ev=${evMatch?.[1] ?? 'MISSING'}`,
  );

  // C6: mock_route + evaluate_script fetch verification + clear_mocks
  const mockRes = await browser.execute(SID, 'mock_route', {
    urlPattern: '/api/data',
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'mocked-by-testbed', ok: true }),
    scope: 'session',
  });
  const evalFetch = await browser.execute(SID, 'evaluate_script', {
    pageId: pageIdA,
    script: `async () => { const r = await fetch('/api/data'); return await r.text(); }`,
  });
  const clearMocksRes = await browser.execute(SID, 'clear_mocks', {});
  check(
    'C6 mock_route intercepts real WCV fetch and clear_mocks cleans up',
    !isErr(mockRes) && !isErr(evalFetch) && textOf(evalFetch).includes('mocked-by-testbed') && !isErr(clearMocksRes),
    `eval=${textOf(evalFetch).slice(0, 120)}`,
  );

  // C7: 504 page + get_network_errors + large-text extract_content characterization
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.status504 });
  const netErrs = await browser.execute(SID, 'get_network_errors', { pageId: pageIdA });
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.largeText });
  const extracted = await browser.execute(SID, 'extract_content', { pageId: pageIdA });
  check(
    'C7 504 network error capture + large-text extract_content',
    !isErr(netErrs) && textOf(netErrs).includes('504') && !isErr(extracted) && textOf(extracted).includes(TESTBED_MARKERS.largeStart),
    `netErrsLen=${textOf(netErrs).length} extractLen=${textOf(extracted).length}`,
  );

  // C8: Download flow + downloads list/wait/verify (Step 1.4 已修复 downloadTool this 绑定，硬断言防回归)
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.tabA });
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-dl' });
  let dlId = '';
  let lastDlListText = '';
  for (let i = 0; i < 20; i++) {
    const dlList = await browser.execute(SID, 'downloads', { action: 'list' });
    lastDlListText = textOf(dlList);
    if (!isErr(dlList)) {
      const parsed = JSON.parse(lastDlListText);
      const item = (parsed.downloads ?? parsed.items ?? [])[0];
      if (item?.id) {
        dlId = item.id;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  let dlVerifyOk = false;
  let dlVerifyDetail = `dlId=${dlId || 'none'} last=${lastDlListText.slice(0, 100)}`;
  if (dlId) {
    await browser.execute(SID, 'downloads', { action: 'wait', id: dlId, timeoutMs: 10000 });
    const verifyRes = await browser.execute(SID, 'downloads', { action: 'verify', id: dlId });
    const verifyText = textOf(verifyRes);
    dlVerifyOk = !isErr(verifyRes) && verifyText.includes(testbed.expectedDownloadSha256);
    dlVerifyDetail = verifyText.slice(0, 140);
  }
  check('C8 real download list -> wait -> verify SHA-256 matches fixture', dlVerifyOk, dlVerifyDetail);

  // C9: AbortSignal pre-aborted call fails cleanly without breaking subsequent read
  const abortCtl = new AbortController();
  abortCtl.abort();
  const abortedRes = await browser.execute(SID, 'snapshot', { pageId: pageIdA }, abortCtl.signal);
  const afterAbort = await browser.execute(SID, 'list_pages', {});
  check(
    'C9 pre-aborted AbortSignal cancels cleanly and leaves session healthy',
    isErr(abortedRes) && !isErr(afterAbort),
    `aborted=${textOf(abortedRes).slice(0, 80)}`,
  );

  await finish(failed > 0 ? 1 : 0, {
    baseUrl: testbed.baseUrl,
    expectedDownloadSha256: testbed.expectedDownloadSha256,
  });
}

const overallTimer = setTimeout(() => {
  console.error(`[testbed] overall timeout after ${OVERALL_TIMEOUT_MS}ms`);
  void finish(1, { timeout: true });
}, OVERALL_TIMEOUT_MS);
overallTimer.unref?.();

main().catch((err) => {
  console.error('[testbed] fatal:', err);
  void finish(1, { fatal: String(err) });
});
