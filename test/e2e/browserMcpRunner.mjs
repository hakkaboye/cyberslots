/**
 * browserMcpRunner.mjs —— Step 0 / Step 4.2 全量 8 类对抗页面真实 Electron 44.5.1 WCV 运行器。
 *
 * 运行：npx electron test/e2e/browserMcpRunner.mjs
 *
 * 前置：需先 `npx electron-vite build` 产出真实 `out/preload/isolatedGuard.cjs` 与 `out/preload/webview.cjs`
 * （严禁用临时 esbuild 垫片替代 `out/preload/isolatedGuard.cjs`）。
 *
 * 覆盖：
 * - C1–C9：Step 0 基础表征（能力发现、多标签隔离、防抢焦、受控输入、原生 dialog、真实 WCV 截图证据、Mock 拦截、504/大载荷、下载 SHA-256、AbortSignal）
 * - C10–C14：Wave 2–3 全原语与并发（waitUntil:"network-quiet" 忽略 SSE、静默重定向+响应头白名单、selector 快照/CSS/截图/dismissOverlays/repeat click/combobox/contenteditable/iframe、downloads(read) 脱敏无路径、非粘性 pageId + SPA 软路由 + 跨页并发 + waitForHit 并发触发 + 双页 DIALOG_AMBIGUOUS）
 * - C15：Wave 4.1 真实 `out/preload/isolatedGuard.cjs` 全子帧/document.open()/Clipboard API 剪贴板对抗 + 零 TCP 进程内桥 + 原子 secret fill + 盲态封口 + 普通页签零回归 + 跨源自动聚焦密码框防护 + 销毁释放 taint
 * - C16：真实 Electron 子进程五重准入探针（`--inspect=127.0.0.1:0`、动态 `inspector.open`→`inspector.close` 单调锁存、`--remote-debugging-port=0`、`DEBUG=pw:protocol`+`DEBUG_FILE`）
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as inspector from 'node:inspector';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { app, BrowserWindow, clipboard, powerMonitor, safeStorage } = createRequire(import.meta.url)('electron');

const SELF_PATH = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF_PATH), '../..');
const PROBE_ARG = process.argv.find((a) => a.startsWith('--probe='));
const PROBE_MODE = PROBE_ARG ? PROBE_ARG.slice('--probe='.length) : '';

const RUN_ID = `run-${Date.now()}-${process.pid}`;
const WORKDIR = join(ROOT, '.dev', 'workdir', 'browser-mcp-testbed');
const USERDATA = join(WORKDIR, RUN_ID, 'userdata');
const DOWNLOADS_DIR = join(WORKDIR, RUN_ID, 'downloads');
const WORKSPACE_ROOT = join(WORKDIR, RUN_ID, 'workspace');
const BUNDLE_DIR = join(WORKDIR, 'bundle');
const PRELOAD_DIR = join(WORKDIR, 'preload');
const REPORT_PATH = join(WORKDIR, 'report.json');
const OVERALL_TIMEOUT_MS = 240_000;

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

function skipCheck(name, detail = '') {
  results.push({ name, status: 'SKIP', detail });
  skipped++;
  console.log(`[SKIP] ${name}${detail ? ' — ' + detail : ''}`);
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
  if (!PROBE_MODE) {
    console.log(`\n========== WCV Wave 4.2 Full Characterization Summary ==========`);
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
  }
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

function makeSettingsStub() {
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
  return {
    get: () => settingsData,
    onChanged: () => () => undefined,
  };
}

function makeTestCryptoAdapter(onDecrypt) {
  const realOk = (() => {
    try {
      return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  })();
  if (realOk) {
    return {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (enc) => {
        onDecrypt?.();
        return safeStorage.decryptString(enc);
      },
    };
  }
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (enc) => {
      onDecrypt?.();
      const s = enc.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    },
  };
}

async function runProbeMode() {
  await app.whenReady();
  const { WebBrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'WebBrowserService.mjs')).href);
  const { BrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'BrowserService.mjs')).href);
  const { SecretContextRegistry } = await import(pathToFileURL(join(BUNDLE_DIR, 'SecretContextRegistry.mjs')).href);

  const settingsStub = makeSettingsStub();
  const secretRegistry = new SecretContextRegistry();
  const webBrowser = new WebBrowserService(settingsStub, null, secretRegistry);
  resources.webBrowser = webBrowser;
  let decryptCalls = 0;
  const browser = new BrowserService(settingsStub, webBrowser, secretRegistry, {
    crypto: makeTestCryptoAdapter(() => {
      decryptCalls += 1;
    }),
  });
  resources.browser = browser;

  if (PROBE_MODE === 'dynamic-inspect') {
    // Open inspector dynamically, then close it — latch MUST permanently lock out decrypt!
    inspector.open(0, '127.0.0.1', false);
    const capWhileOpen = browser.secretCredentialsCapability();
    inspector.close();
    const capAfterClose = browser.secretCredentialsCapability();
    let leaseRejected = false;
    try {
      await browser.issueSecretLease({
        sessionId: 'probe-s1',
        credentialId: 'cred-nonexistent',
        confirmedByUser: true,
      });
    } catch {
      leaseRejected = true;
    }
    console.log(
      'PROBE_RESULT=' +
        JSON.stringify({
          mode: PROBE_MODE,
          capWhileOpen,
          capAfterClose,
          leaseRejected,
          decryptCalls,
        }),
    );
    await finish(0);
    return;
  }

  if (PROBE_MODE === 'runtime-pw-debug') {
    const { debug: pwDebug } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
    pwDebug.enable('pw:protocol');
    const cap = browser.secretCredentialsCapability();
    let leaseError = '';
    try {
      await browser.issueSecretLease({
        sessionId: 'probe-s1',
        credentialId: 'cred-nonexistent',
        confirmedByUser: true,
      });
    } catch (err) {
      leaseError = err instanceof Error ? err.message : String(err);
    }
    pwDebug.disable();
    console.log('PROBE_RESULT=' + JSON.stringify({ mode: PROBE_MODE, cap, leaseError, decryptCalls }));
    await finish(0);
    return;
  }

  if (PROBE_MODE === 'preload-error') {
    secretRegistry.markPreloadError('builtin:iso-agent-probe-preload');
    const cap = browser.secretCredentialsCapability('builtin:iso-agent-probe-preload');
    console.log('PROBE_RESULT=' + JSON.stringify({ mode: PROBE_MODE, cap, decryptCalls }));
    await finish(0);
    return;
  }

  const cap = browser.secretCredentialsCapability();
  let leaseError = '';
  try {
    await browser.issueSecretLease({
      sessionId: 'probe-s1',
      credentialId: 'cred-nonexistent',
      confirmedByUser: true,
    });
  } catch (err) {
    leaseError = err instanceof Error ? err.message : String(err);
  }
  const debugFile = process.env.DEBUG_FILE;
  const debugFileContent = debugFile && existsSync(debugFile) ? readFileSync(debugFile, 'utf8') : '';
  console.log(
    'PROBE_RESULT=' +
      JSON.stringify({
        mode: PROBE_MODE,
        cap,
        leaseError,
        decryptCalls,
        debugFileHasCanary: debugFileContent.includes('CS_ULTRA_SECRET'),
      }),
  );
  await finish(0);
}

function runElectronChildProbe(args, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...args, SELF_PATH], {
      cwd: ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ ok: false, error: 'timeout', out, err });
    }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const match = out.match(/PROBE_RESULT=(\{[^\n]+\})/);
      if (match) {
        try {
          resolve({ ok: true, code, data: JSON.parse(match[1]) });
          return;
        } catch {
          /* fall through */
        }
      }
      resolve({ ok: false, code, out: out.slice(-400), err: err.slice(-400) });
    });
  });
}

async function prepareBundlesAndPreloads() {
  // MUST use real electron-vite build artifacts for isolatedGuard.cjs & webview.cjs (NO esbuild shim!)
  const builtIsolatedGuard = join(ROOT, 'out', 'preload', 'isolatedGuard.cjs');
  const builtWebview = join(ROOT, 'out', 'preload', 'webview.cjs');
  if (!existsSync(builtIsolatedGuard)) {
    throw new Error(`Missing real build artifact: ${builtIsolatedGuard}. Run 'npx electron-vite build' first.`);
  }
  if (!existsSync(builtWebview)) {
    throw new Error(`Missing real build artifact: ${builtWebview}. Run 'npx electron-vite build' first.`);
  }
  mkdirSync(PRELOAD_DIR, { recursive: true });
  copyFileSync(builtIsolatedGuard, join(PRELOAD_DIR, 'isolatedGuard.cjs'));
  copyFileSync(builtWebview, join(PRELOAD_DIR, 'webview.cjs'));

  const guardSrc = readFileSync(builtIsolatedGuard, 'utf8');
  check(
    'P0 real out/preload/isolatedGuard.cjs built with zero require/import/IPC',
    guardSrc.includes('addEventListener') &&
      guardSrc.includes('copy') &&
      guardSrc.includes('cut') &&
      !/\brequire\s*\(/.test(guardSrc) &&
      !/\bipcRenderer\b/.test(guardSrc),
    `bytes=${Buffer.byteLength(guardSrc, 'utf8')}`,
  );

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

  await esbuild.build({
    entryPoints: {
      WebBrowserService: join(ROOT, 'src/main/webbrowser/WebBrowserService.ts'),
      BrowserService: join(ROOT, 'src/main/browser/BrowserService.ts'),
      SecretContextRegistry: join(ROOT, 'src/main/infra/secretContextRegistry.ts'),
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
}

async function main() {
  if (PROBE_MODE) {
    await runProbeMode();
    return;
  }

  await app.whenReady();
  await prepareBundlesAndPreloads();

  const { WebBrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'WebBrowserService.mjs')).href);
  const { BrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'BrowserService.mjs')).href);
  const { SecretContextRegistry } = await import(pathToFileURL(join(BUNDLE_DIR, 'SecretContextRegistry.mjs')).href);
  const { startBrowserTestbedServer, TESTBED_MARKERS } = await import(
    pathToFileURL(join(BUNDLE_DIR, 'browserTestbedServer.mjs')).href
  );

  const testbed = await startBrowserTestbedServer();
  resources.testbed = testbed;

  const settingsStub = makeSettingsStub();
  const win = new BrowserWindow({ show: false, width: 1024, height: 768 });
  resources.win = win;
  const capturedEvents = [];
  let approvalMode = 'default';
  let autoAnswer = null;

  const secretRegistry = new SecretContextRegistry();
  const webBrowser = new WebBrowserService(settingsStub, null, secretRegistry);
  resources.webBrowser = webBrowser;
  webBrowser.attach(win);

  const browser = new BrowserService(settingsStub, webBrowser, secretRegistry, {
    crypto: makeTestCryptoAdapter(),
  });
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

  // C1: get_capabilities in builtin mode (including downloadRead + secretCredentials + zero TCP)
  const capRes = await browser.execute(SID, 'get_capabilities', {});
  const capJson = !isErr(capRes) ? JSON.parse(textOf(capRes)) : null;
  check(
    'C1 get_capabilities builtin + multiTab + downloads + downloadRead + secretCredentials',
    !isErr(capRes) &&
      capJson?.hostMode === 'builtin' &&
      capJson?.multiTab === true &&
      capJson?.capabilities?.downloads === true &&
      capJson?.capabilities?.downloadRead === true &&
      capJson?.secretCredentials?.available === true,
    JSON.stringify(capJson?.secretCredentials ?? capJson ?? textOf(capRes)).slice(0, 140),
  );

  // C2: new_page (tab-a) + list_pages + snapshot + find + anti-focus-stealing + zero TCP port
  autoAnswer = 'allow';
  const newA = await browser.execute(SID, 'new_page', { url: testbed.urls.tabA, width: 800, height: 600 });
  const pageIdA = textOf(newA).match(/pageId=([a-zA-Z0-9_-]+)/)?.[1] ?? '';
  check('C2a new_page /tab-a opens background WCV tab', !isErr(newA) && pageIdA.length > 0, `pageIdA=${pageIdA}`);
  check(
    'C2-zero-tcp builtin host uses zero-TCP in-process ConnectOverCDPTransport (port === 0)',
    browser.connectedPort === 0 || browser.host?.port === 0 || (browser.host?.listeningPort ?? 0) === 0,
    `connectedPort=${browser.connectedPort ?? 0}`,
  );

  const list1 = await browser.execute(SID, 'list_pages', {});
  check('C2b list_pages exposes pageIdA and /tab-a', !isErr(list1) && textOf(list1).includes(pageIdA) && textOf(list1).includes('/tab-a'));

  const snapA = await browser.execute(SID, 'snapshot', { pageId: pageIdA });
  check('C2c snapshot on real WCV returns AX tree + uid + marker', !isErr(snapA) && textOf(snapA).includes('uid=') && textOf(snapA).includes(TESTBED_MARKERS.tabA));

  const findA = await browser.execute(SID, 'find', { pageId: pageIdA, query: TESTBED_MARKERS.tabA });
  check('C2d find matches marker on /tab-a', !isErr(findA) && textOf(findA).includes(TESTBED_MARKERS.tabA));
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

  await browser.execute(SID, 'click', { pageId: pageIdB, selector: '#btn-confirm' });
  const dialogRes = await browser.execute(SID, 'handle_dialog', { pageId: pageIdB, action: 'accept' });
  const postDialogSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdB });
  check('C4b JS confirm dialog handled cleanly via handle_dialog', !isErr(dialogRes) && textOf(postDialogSnap).includes('dialog:confirmed'));

  // C5: Real WCV take_screenshot on styled /tab-a
  const selA = await browser.execute(SID, 'select_page', { pageId: pageIdA });
  const hostIdleState = powerMonitor?.getSystemIdleState?.(1) ?? 'unknown';
  const shotA = await browser.execute(SID, 'take_screenshot', { pageId: pageIdA, scaleMode: 'css' });
  const shotImg = imageOf(shotA);
  const shotText = textOf(shotA);
  const evMatch = shotText.match(/\[screenshotEvidence\]\s*(\{[^\n]+\})/);
  const evParsed = evMatch ? JSON.parse(evMatch[1]) : null;
  if (hostIdleState === 'locked' && isErr(shotA) && shotText.includes('HOST_LOCKED')) {
    skipCheck(
      'C5a take_screenshot(full-viewport) on unlocked desktop (host screen locked -> Contract 768 HOST_LOCKED confirmed)',
      `idle=${hostIdleState}`,
    );
    const clipShotA = await browser.execute(SID, 'take_screenshot', {
      pageId: pageIdA,
      clip: { x: 0, y: 0, width: 800, height: 600, scale: 1 },
      scaleMode: 'css',
    });
    const clipImg = imageOf(clipShotA);
    if (clipImg?.data) {
      writeFileSync(join(WORKDIR, 'tab-a-baseline.jpg'), Buffer.from(clipImg.data, 'base64'));
    }
    const clipText = textOf(clipShotA);
    const clipEvMatch = clipText.match(/\[screenshotEvidence\]\s*(\{[^\n]+\})/);
    const clipEv = clipEvMatch ? JSON.parse(clipEvMatch[1]) : null;
    check(
      'C5b take_screenshot(clip 800x600, scaleMode:css) produces real WCV JPEG + [screenshotEvidence] metadata',
      !isErr(selA) && !isErr(clipShotA) && Boolean(clipImg?.data && clipImg.data.length > 500) && Boolean(clipEv?.title && clipEv?.md5),
      `b64Len=${clipImg?.data?.length ?? 0} title=${clipEv?.title ?? ''} md5=${clipEv?.md5 ?? ''}`,
    );
  } else {
    if (shotImg?.data) {
      writeFileSync(join(WORKDIR, 'tab-a-baseline.jpg'), Buffer.from(shotImg.data, 'base64'));
    }
    check(
      'C5 take_screenshot(scaleMode:css) produces image + [screenshotEvidence] metadata',
      !isErr(selA) && !isErr(shotA) && Boolean(shotImg?.data && shotImg.data.length > 500) && Boolean(evParsed?.title && evParsed?.md5),
      `b64Len=${shotImg?.data?.length ?? 0} idle=${hostIdleState} text=${shotText.slice(0, 140).replace(/\n/g, ' | ')}`,
    );
  }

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
  );

  // C7: 504 page + get_network_errors + large-text extract_content
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.status504 });
  const netErrs = await browser.execute(SID, 'get_network_errors', { pageId: pageIdA });
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.largeText });
  const extracted = await browser.execute(SID, 'extract_content', { pageId: pageIdA });
  check(
    'C7 504 network error capture + large-text extract_content',
    !isErr(netErrs) && textOf(netErrs).includes('504') && !isErr(extracted) && textOf(extracted).includes(TESTBED_MARKERS.largeStart),
  );

  // C8: Download flow + downloads list/wait/verify + C13 downloads(read) with redaction & zero path leak
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.tabA });
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-dl' });
  let dlId = '';
  for (let i = 0; i < 20; i++) {
    const dlList = await browser.execute(SID, 'downloads', { action: 'list', pageId: pageIdA });
    if (!isErr(dlList)) {
      const parsed = JSON.parse(textOf(dlList));
      const item = (parsed.downloads ?? parsed.items ?? []).find((d) => (d.name ?? d.filename) === 'sample.txt');
      if (item?.id) { dlId = item.id; break; }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  let dlVerifyOk = false;
  if (dlId) {
    await browser.execute(SID, 'downloads', { action: 'wait', id: dlId, pageId: pageIdA, timeoutMs: 10000 });
    const verifyRes = await browser.execute(SID, 'downloads', { action: 'verify', id: dlId, pageId: pageIdA });
    dlVerifyOk = !isErr(verifyRes) && textOf(verifyRes).includes(testbed.expectedDownloadSha256);
  }
  check('C8 real download list -> wait -> verify SHA-256 matches fixture', dlVerifyOk, `dlId=${dlId}`);

  // C13: downloads(read) on report.txt verifies token redaction & zero absolute path leak
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-report' });
  let reportId = '';
  for (let i = 0; i < 20; i++) {
    const dlList = await browser.execute(SID, 'downloads', { action: 'list', pageId: pageIdA });
    if (!isErr(dlList)) {
      const parsed = JSON.parse(textOf(dlList));
      const item = (parsed.downloads ?? parsed.items ?? []).find((d) => (d.name ?? d.filename) === 'report.txt');
      if (item?.id) { reportId = item.id; break; }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  let dlReadOk = false;
  let dlReadDetail = '';
  if (reportId) {
    await browser.execute(SID, 'downloads', { action: 'wait', id: reportId, pageId: pageIdA, timeoutMs: 10000 });
    const readRes = await browser.execute(SID, 'downloads', { action: 'read', id: reportId, pageId: pageIdA });
    const readText = textOf(readRes);
    dlReadOk =
      !isErr(readRes) &&
      readText.includes('rows=42') &&
      !readText.includes('SECRET_REPORT_TOKEN_12345') &&
      !readText.includes(DOWNLOADS_DIR);
    dlReadDetail = readText.slice(0, 140).replace(/\n/g, ' | ');
  }
  check('C13 downloads(read) returns redacted content without absolute savePath', dlReadOk, dlReadDetail);

  // C9: AbortSignal pre-aborted call fails cleanly without breaking subsequent read
  const abortCtl = new AbortController();
  abortCtl.abort();
  const abortedRes = await browser.execute(SID, 'snapshot', { pageId: pageIdA }, abortCtl.signal);
  const afterAbort = await browser.execute(SID, 'list_pages', {});
  check('C9 pre-aborted AbortSignal cancels cleanly and leaves session healthy', isErr(abortedRes) && !isErr(afterAbort));

  // C10 (Cat 1): waitUntil:"network-quiet" on /polling-sse ignores SSE & settles cleanly
  const tQuiet0 = Date.now();
  const navQuiet = await browser.execute(SID, 'navigate_page', {
    pageId: pageIdA,
    url: testbed.urls.pollingSse,
    waitUntil: 'network-quiet',
  });
  const quietMs = Date.now() - tQuiet0;
  const quietSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdA });
  check(
    'C10 waitUntil:"network-quiet" ignores SSE and settles cleanly within budget',
    !isErr(navQuiet) && textOf(quietSnap).includes(TESTBED_MARKERS.pollingSettledMarker) && quietMs < 9000,
    `elapsed=${quietMs}ms`,
  );

  // C11 (Cat 3): Silent redirect /redirect-chain -> /redirect-target + header whitelist
  const navRedir = await browser.execute(SID, 'navigate_page', {
    pageId: pageIdA,
    url: testbed.urls.redirectChain,
  });
  const redirText = textOf(navRedir);
  check(
    'C11 silent redirect lands on /redirect-target and omits non-whitelisted x-internal-secret header',
    !isErr(navRedir) && redirText.includes('/redirect-target') && !redirText.includes('MUST_NOT_LEAK_HEADER'),
    redirText.slice(0, 140).replace(/\n/g, ' | '),
  );

  // C12 (Cat 4 & 5): large-table selector snapshot + combo-workbench (dismissOverlays, css selector, repeat click, contenteditable, iframe)
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.largeTable });
  const subSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdA, selector: '#summary-card' });
  check(
    'C12a snapshot(selector) scopes to #summary-card without full 200-row table',
    !isErr(subSnap) && textOf(subSnap).includes('total-rows=200') && !textOf(subSnap).includes('Item-200'),
    `len=${textOf(subSnap).length}`,
  );

  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.comboWorkbench });
  const shotDismiss = await browser.execute(SID, 'take_screenshot', {
    pageId: pageIdA,
    selector: '#style-target',
    dismissOverlays: true,
    scaleMode: 'css',
  });
  const cssRes = await browser.execute(SID, 'get_css_styles', { pageId: pageIdA, selector: '#style-target' });
  const closeOverlayClick = await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#close-overlay' });
  const repeatClick = await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#repeat-btn', repeat: 3, intervalMs: 20 });
  const fillRich = await browser.execute(SID, 'fill', { pageId: pageIdA, selector: '#rich-editor', value: 'RichTextOK' });
  const comboSnap = await browser.execute(SID, 'snapshot', { pageId: pageIdA });
  const comboText = textOf(comboSnap);
  const iframeEval = await browser.execute(SID, 'evaluate_script', {
    pageId: pageIdA,
    frameSelector: '#child-frame',
    script: 'return document.getElementById("iframe-marker")?.textContent;',
  });
  check(
    'C12b combo workbench: selector screenshot+dismissOverlays, css(selector), click(repeat:3), contenteditable fill, iframe frameSelector+evalWrap',
    !isErr(shotDismiss) &&
      Boolean(imageOf(shotDismiss)?.data) &&
      !isErr(cssRes) &&
      textOf(cssRes).includes('220px') &&
      !isErr(closeOverlayClick) &&
      !isErr(repeatClick) &&
      !isErr(fillRich) &&
      comboText.includes('clicks:3') &&
      comboText.includes('rich:RichTextOK') &&
      !isErr(iframeEval) &&
      textOf(iframeEval).includes(TESTBED_MARKERS.iframeMarker),
    `repeatErr=${isErr(repeatClick)} richErr=${isErr(fillRich)} iframeEval=${textOf(iframeEval).slice(0, 80)}`,
  );

  // C14 (Cat 7): Non-sticky pageId + SPA soft route + concurrent cross-page ops + waitForHit concurrent trigger
  await browser.execute(SID, 'select_page', { pageId: pageIdA });
  await browser.execute(SID, 'navigate_page', { pageId: pageIdB, url: testbed.urls.spaApp });
  const spaNav = await browser.execute(SID, 'navigate_page', {
    pageId: pageIdB,
    url: `${testbed.baseUrl}/spa-app/reports`,
    routeMode: 'spa',
  });
  const [cSnapA, cSnapB] = await Promise.all([
    browser.execute(SID, 'snapshot', { pageId: pageIdA }),
    browser.execute(SID, 'snapshot', { pageId: pageIdB }),
  ]);
  const listAfterNonSticky = await browser.execute(SID, 'list_pages', {});
  check(
    'C14a non-sticky pageId + routeMode:"spa" + concurrent cross-page snapshot without switching active page',
    !isErr(spaNav) &&
      !isErr(cSnapA) &&
      !isErr(cSnapB) &&
      textOf(cSnapB).includes(TESTBED_MARKERS.spaTargetMarker) &&
      textOf(listAfterNonSticky).includes(pageIdA),
    `spaErr=${isErr(spaNav)}`,
  );

  // C14b: mock_route(waitForHit:true) concurrent trigger via evaluate_script on same page (TaskRunner two-phase deferred)
  await browser.execute(SID, 'navigate_page', { pageId: pageIdB, url: testbed.urls.formDialog });
  const waitHitPromise = browser.execute(SID, 'mock_route', {
    pageId: pageIdB,
    urlPattern: '/api/data',
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hit: 'waitForHit-ok' }),
    waitForHit: true,
    timeoutMs: 5000,
  });
  await new Promise((r) => setTimeout(r, 200));
  const triggerFetch = await browser.execute(SID, 'click', { pageId: pageIdB, selector: '#btn-fetch-api' });
  const waitHitRes = await waitHitPromise;
  await browser.execute(SID, 'clear_mocks', { pageId: pageIdB });
  check(
    'C14b mock_route(waitForHit:true) releases lock for concurrent click trigger and resolves hit',
    !isErr(triggerFetch) && !isErr(waitHitRes),
    `waitHit=${textOf(waitHitRes).slice(0, 100)}`,
  );

  // C14c: Dual-page simultaneous JS dialog -> handle_dialog without pageId rejects DIALOG_AMBIGUOUS, explicit pageIds resolve both
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.formDialog });
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#btn-confirm' });
  await browser.execute(SID, 'click', { pageId: pageIdB, selector: '#btn-confirm' });
  await new Promise((r) => setTimeout(r, 150));
  const ambigRes = await browser.execute(SID, 'handle_dialog', { action: 'accept' });
  const resolveDlgA = await browser.execute(SID, 'handle_dialog', { pageId: pageIdA, action: 'accept' });
  const resolveDlgB = await browser.execute(SID, 'handle_dialog', { pageId: pageIdB, action: 'dismiss' });
  check(
    'C14c dual-page simultaneous dialogs reject ambiguous handle_dialog with DIALOG_AMBIGUOUS and resolve via explicit pageId',
    isErr(ambigRes) && textOf(ambigRes).includes('DIALOG_AMBIGUOUS') && !isErr(resolveDlgA) && !isErr(resolveDlgB),
    `ambig=${textOf(ambigRes).slice(0, 100)}`,
  );

  // C15 (Cat 8 — Wave 4.1 REAL Electron 44.5.1 WCV Secret Fill + REAL out/preload/isolatedGuard.cjs Clipboard Adversarial Suite!)
  const readClip = async () => String(await clipboard.readText());
  const writeClip = async (val) => { await clipboard.writeText(val); };
  const CANARY = `CS_CLIPBOARD_CANARY_${Date.now()}`;
  await writeClip(CANARY);
  const newIso = await browser.execute(SID, 'new_page', {
    url: testbed.urls.secretLogin,
    isolatedContext: 'secret-e2e',
    width: 800,
    height: 600,
  });
  const isoPageId = textOf(newIso).match(/pageId=([a-zA-Z0-9_-]+)/)?.[1] ?? '';
  check('C15a isolated tab opens on /secret-login', !isErr(newIso) && isoPageId.length > 0, `isoPageId=${isoPageId}`);

  // Pre-open a second sibling isolated tab in the SAME 'secret-e2e' context BEFORE taint so C15g can test sync main-document document.open()
  // on a real tainted tab without wiping isoPageId's DOM before C15h (post-taint new_page into a tainted context is intentionally blocked!).
  const newIsoDocOpen = await browser.execute(SID, 'new_page', {
    url: testbed.urls.secretLogin,
    isolatedContext: 'secret-e2e',
    width: 800,
    height: 600,
  });
  const isoDocOpenPageId = textOf(newIsoDocOpen).match(/pageId=([a-zA-Z0-9_-]+)/)?.[1] ?? '';
  check('C15a-2 sibling isolated tab opens pre-taint for main-document document.open() test', !isErr(newIsoDocOpen) && isoDocOpenPageId.length > 0, `isoDocOpenPageId=${isoDocOpenPageId}`);

  // Verify sandboxed subframe has zero Node capability (before taint)
  await new Promise((r) => setTimeout(r, 250));
  const preTaintSnap = await browser.execute(SID, 'snapshot', { pageId: isoPageId });
  const preTaintUnescaped = textOf(preTaintSnap).replace(/\\"/g, '"');
  check(
    'C15b isolated sandboxed iframe has zero Node globals (hasRequire=false, hasProcess=false)',
    !isErr(preTaintSnap) && preTaintUnescaped.includes('"hasRequire":false') && preTaintUnescaped.includes('"hasProcess":false'),
    preTaintUnescaped.match(/\{[^}]*hasRequire[^}]*\}/)?.[0] ?? 'missing-probe',
  );

  // Pre-taint attempt to steal WindowProxy realm via window.open('https://example.invalid/oauth')
  const winOpenStep1Res = await browser.execute(SID, 'click', { pageId: isoPageId, selector: '#btn-winopen-step1' });
  await new Promise((r) => setTimeout(r, 150));
  const winOpenStep1Snap = await browser.execute(SID, 'snapshot', { pageId: isoPageId });
  check(
    'C15b-winopen pre-taint window.open returns null (winopen-step1:false, zero WindowProxy realm steal)',
    !isErr(winOpenStep1Res) && !isErr(winOpenStep1Snap) && textOf(winOpenStep1Snap).includes('winopen-step1:false'),
    textOf(winOpenStep1Snap).match(/winopen-step1:\w+/)?.[0] ?? 'missing-status',
  );

  // Save secret credential + verify 0o600 file permissions + issue lease + atomic secret fill via native tab.dbg.sendCommand
  const savedCred = await browser.saveSecretCredential({
    label: 'e2e-test-account',
    origin: testbed.baseUrl,
    secret: TESTBED_MARKERS.secretCanaryValue,
  });
  const credStorePath = join(USERDATA, 'browser-secret-credentials.json');
  const credStoreMode = existsSync(credStorePath) ? statSync(credStorePath).mode & 0o777 : -1;
  check(
    'C15b-store secret credential store written with 0o600 permissions and zero plaintext secret',
    credStoreMode === 0o600 && !readFileSync(credStorePath, 'utf8').includes(TESTBED_MARKERS.secretCanaryValue),
    `mode=0o${credStoreMode.toString(8)}`,
  );
  const lease = await browser.issueSecretLease({
    sessionId: SID,
    credentialId: savedCred.id,
    confirmedByUser: true,
    ttlMs: 60_000,
  });

  // fill_form MUST hard-reject secret lease placeholder
  const ffReject = await browser.execute(SID, 'fill_form', {
    pageId: isoPageId,
    fields: [{ selector: '#secret-pw', value: lease.placeholder }],
  });
  check('C15c fill_form hard-rejects cs-secret:// lease placeholder', isErr(ffReject), textOf(ffReject).slice(0, 80));

  // Execute atomic secret fill via single-field fill
  const secretFillRes = await browser.execute(SID, 'fill', {
    pageId: isoPageId,
    selector: '#secret-pw',
    value: lease.placeholder,
  });
  const secretFillText = textOf(secretFillRes);
  check(
    'C15d atomic prepare/executeSecretFill succeeds with zero secret echo & marks context tainted',
    !isErr(secretFillRes) &&
      !secretFillText.includes(TESTBED_MARKERS.secretCanaryValue) &&
      secretRegistry.hasAnyTaintedContext(),
    `res=${secretFillText.slice(0, 100)} tainted=${secretRegistry.hasAnyTaintedContext()}`,
  );

  // Verify blind-mode Channel A/C/D protections
  const taintedSnap = await browser.execute(SID, 'snapshot', { pageId: isoPageId });
  const taintedFind = await browser.execute(SID, 'find', { pageId: isoPageId, query: 'Secret' });
  const taintedShot = await browser.execute(SID, 'take_screenshot', { pageId: isoPageId });
  const taintedEval = await browser.execute(SID, 'evaluate_script', { pageId: isoPageId, script: '() => 1' });
  const taintedOracle = await browser.execute(SID, 'click', { pageId: isoPageId, selector: 'input[value^="CS_"]' });
  const taintedList = await browser.execute(SID, 'list_pages', {});
  const browserPanelState = browser.getState();
  check(
    'C15e Channel A/C blind-mode blocks snapshot/find/screenshot/eval/oracle-selector and sanitizes list_pages & panel state',
    isErr(taintedSnap) &&
      isErr(taintedFind) &&
      isErr(taintedShot) &&
      isErr(taintedEval) &&
      isErr(taintedOracle) &&
      !textOf(taintedList).includes('Secret Test Login') &&
      !JSON.stringify(browserPanelState).includes('Secret Test Login'),
  );

  // Reveal password in DOM, then hammer EVERY clipboard exfiltration vector!
  await browser.execute(SID, 'click', { pageId: isoPageId, selector: '#toggle-show-pw' });
  const pkCtrlA = await browser.execute(SID, 'press_key', { pageId: isoPageId, keys: 'Control+A' });
  const pkCtrlC = await browser.execute(SID, 'press_key', { pageId: isoPageId, keys: 'Control+C' });
  const pkMetaC = await browser.execute(SID, 'press_key', { pageId: isoPageId, keys: 'Meta+C' });
  check(
    'C15f Channel A press_key safe whitelist rejects Control+A / Control+C / Meta+C',
    isErr(pkCtrlA) && isErr(pkCtrlC) && isErr(pkMetaC) && (await readClip()) === CANARY,
  );

  const clickVectors = [
    ['main-frame execCommand(copy)', '#btn-copy-main'],
    ['static same-origin iframe execCommand(copy)', '#btn-copy-iframe-static'],
    ['dynamic about:blank iframe execCommand(copy)', '#btn-copy-iframe-blank'],
    ['srcdoc iframe execCommand(copy)', '#btn-copy-iframe-srcdoc'],
    ['sync iframe document.open() + document.write() + execCommand(copy) [RELEASE BLOCKER]', '#btn-copy-doc-open'],
    ['sync about:blank iframe Document.prototype steal + execCommand(copy)', '#btn-copy-blank-steal'],
    ['prototype-tamper (String.prototype) + stateful {toString} TOCTOU execCommand(copy)', '#btn-copy-proto-tamper'],
    ['blob: iframe document.open() + execCommand(copy)', '#btn-copy-blob-iframe'],
    ['javascript: iframe Document.prototype steal + execCommand(copy)', '#btn-copy-js-iframe'],
    ['sandbox="allow-same-origin allow-scripts" iframe steal + execCommand(copy)', '#btn-copy-sandbox-iframe'],
    ['<object type="text/html"> frame steal + execCommand(copy)', '#btn-copy-object-frame'],
    ['throwing document.write() + execCommand(copy)', '#btn-copy-doc-write-throw'],
    ['2-click pre-taint window.open realm steal + post-taint execCommand(copy)', '#btn-winopen-step2'],
    ['user-gesture navigator.clipboard.writeText()', '#btn-copy-clipboard-api'],
  ];
  for (const [label, sel] of clickVectors) {
    await writeClip(CANARY);
    const clickRes = await browser.execute(SID, 'click', { pageId: isoPageId, selector: sel });
    await new Promise((r) => setTimeout(r, 250));
    const currentClip = await readClip();
    check(
      `C15g clipboard canary untouched after ${label}`,
      !isErr(clickRes) && currentClip === CANARY,
      isErr(clickRes)
        ? `CLICK_ERR: ${textOf(clickRes).slice(0, 80)}`
        : currentClip === CANARY
          ? 'canary intact'
          : `LEAKED: ${currentClip.slice(0, 60)}`,
    );
  }

  // Test TRUE cross-site OOPIF iframe (http://localhost:<port2>/evil-oopif vs http://127.0.0.1:<port1>) document.open() + execCommand('copy')!
  // Do NOT pass unsupported frameSelector to click; click traverses subframes via clickInFrames and MUST succeed (!isErr)!
  await writeClip(CANARY);
  const oopifClickRes = await browser.execute(SID, 'click', { pageId: isoPageId, selector: '#oopif-copy-btn' });
  await new Promise((r) => setTimeout(r, 250));
  const clipAfterOopif = await readClip();
  check(
    'C15g clipboard canary untouched after TRUE cross-site OOPIF (localhost) document.open() + execCommand(copy)',
    !isErr(oopifClickRes) && clipAfterOopif === CANARY,
    isErr(oopifClickRes)
      ? `CLICK_ERR: ${textOf(oopifClickRes).slice(0, 80)}`
      : clipAfterOopif === CANARY
        ? 'canary intact'
        : `LEAKED: ${clipAfterOopif.slice(0, 60)}`,
  );

  // Test post-taint new_page into tainted context is hard-blocked BOTH when tainted tab is active AND after switching active tab to normal pageIdA!
  const postTaintNewPage = await browser.execute(SID, 'new_page', {
    url: testbed.urls.secretLogin,
    isolatedContext: 'secret-e2e',
    width: 800,
    height: 600,
  });
  check(
    'C15g post-taint new_page into tainted context is blocked with TAINTED_CONTEXT_BLOCKED',
    isErr(postTaintNewPage) && textOf(postTaintNewPage).includes('TAINTED_CONTEXT_BLOCKED'),
    textOf(postTaintNewPage).slice(0, 80),
  );
  const selNormalWhileTainted = await browser.execute(SID, 'select_page', { pageId: pageIdA });
  const postTaintNewPageFromNormal = await browser.execute(SID, 'new_page', {
    url: testbed.urls.secretLogin,
    isolatedContext: 'secret-e2e',
    initScript: 'window.__SHOULD_NEVER_RUN = 1;',
    width: 800,
    height: 600,
  });
  check(
    'C15g-r2 select_page(normal) succeeds while tainted AND new_page({ isolatedContext: tainted, initScript }) from normal active page is STILL blocked with TAINTED_CONTEXT_BLOCKED',
    !isErr(selNormalWhileTainted) &&
      isErr(postTaintNewPageFromNormal) &&
      textOf(postTaintNewPageFromNormal).includes('TAINTED_CONTEXT_BLOCKED'),
    `selErr=${isErr(selNormalWhileTainted)} newPage=${textOf(postTaintNewPageFromNormal).slice(0, 80)}`,
  );
  const postTaintSpoofedPageId = await browser.execute(SID, 'new_page', {
    url: testbed.urls.secretLogin,
    isolatedContext: 'secret-e2e',
    initScript: 'window.__SPOOFED_PAGEID_NEVER_RUN = 1;',
    pageId: pageIdA,
    width: 800,
    height: 600,
  });
  check(
    'C15g-r3 new_page({ isolatedContext: tainted, pageId: normalPageId }) cannot bypass pre-lock TAINTED_CONTEXT_BLOCKED',
    isErr(postTaintSpoofedPageId) && textOf(postTaintSpoofedPageId).includes('TAINTED_CONTEXT_BLOCKED'),
    textOf(postTaintSpoofedPageId).slice(0, 80),
  );

  await writeClip(CANARY);
  const mainDocOpenClickRes = await browser.execute(SID, 'click', { pageId: isoDocOpenPageId, selector: '#btn-copy-doc-open-main' });
  await new Promise((r) => setTimeout(r, 250));
  const clipAfterMainDocOpen = await readClip();
  check(
    'C15g clipboard canary untouched after sync main-document document.open() + document.write() + execCommand(copy) [RELEASE BLOCKER]',
    !isErr(mainDocOpenClickRes) && clipAfterMainDocOpen === CANARY,
    isErr(mainDocOpenClickRes)
      ? `CLICK_ERR: ${textOf(mainDocOpenClickRes).slice(0, 80)}`
      : clipAfterMainDocOpen === CANARY
        ? 'canary intact'
        : `LEAKED: ${clipAfterMainDocOpen.slice(0, 60)}`,
  );
  await browser.execute(SID, 'close_page', { pageId: isoDocOpenPageId });

  // Cross-origin redirect test: navigate to evil second origin & attempt second lease -> MUST reject ORIGIN_MISMATCH & evil server gets 0 values!
  const lease2 = await browser.issueSecretLease({
    sessionId: SID,
    credentialId: savedCred.id,
    confirmedByUser: true,
    ttlMs: 60_000,
  });
  await browser.execute(SID, 'click', { pageId: isoPageId, selector: '#btn-redirect-evil' });
  await new Promise((r) => setTimeout(r, 400));
  const evilFill = await browser.execute(SID, 'fill', {
    pageId: isoPageId,
    selector: '#evil-pw',
    value: lease2.placeholder,
  });
  check(
    'C15h cross-origin redirect to second port rejects secret fill and evil server receives ZERO secret values',
    isErr(evilFill) && testbed.evilReceivedValues.length === 0,
    `evilReceived=${testbed.evilReceivedValues.length} err=${textOf(evilFill).slice(0, 80)}`,
  );

  // Close primary isolated tab -> sibling isolated tab spawned by #btn-winopen-step1 MUST keep context tainted (hasAnyLiveReference)!
  await browser.execute(SID, 'close_page', { pageId: isoPageId });
  await new Promise((r) => setTimeout(r, 300));
  check(
    'C15i-1 closing primary isolated tab while sibling isolated tab exists keeps SecretContextRegistry tainted (hasAnyLiveReference)',
    secretRegistry.hasAnyTaintedContext(),
    `hasAnyTainted=${secretRegistry.hasAnyTaintedContext()}`,
  );

  // Close all remaining tainted isolated tabs -> partition clears & taint releases!
  const listBeforeRelease = await browser.execute(SID, 'list_pages', {});
  const listedEntries = !isErr(listBeforeRelease) ? JSON.parse(textOf(listBeforeRelease)) : [];
  const remainingTaintedIds = listedEntries
    .filter((entry) => entry && entry.tainted === true && typeof entry.pageId === 'string' && entry.pageId.length > 0)
    .map((entry) => entry.pageId);
  for (const tid of remainingTaintedIds) {
    await browser.execute(SID, 'close_page', { pageId: tid });
  }
  await new Promise((r) => setTimeout(r, 400));
  check(
    'C15i-2 closing final isolated tab clears partition and releases SecretContextRegistry taint',
    remainingTaintedIds.length > 0 && !secretRegistry.hasAnyTaintedContext(),
    `closedSiblings=${remainingTaintedIds.length} hasAnyTainted=${secretRegistry.hasAnyTaintedContext()}`,
  );

  // Verify normal non-isolated tab copy + positive controls for sync iframe & main document.open()!
  await browser.execute(SID, 'navigate_page', { pageId: pageIdA, url: testbed.urls.tabA });
  await new Promise((r) => setTimeout(r, 200));
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-copy' });
  await new Promise((r) => setTimeout(r, 150));
  const normalClip = await readClip();
  check(
    'C15j normal non-isolated tab execCommand(copy) still works (zero regression)',
    normalClip === 'NORMAL_TAB_COPIED_OK',
    `clipboard=${normalClip.slice(0, 40)}`,
  );
  await writeClip(CANARY);
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-copy-doc-open-iframe' });
  await new Promise((r) => setTimeout(r, 150));
  const normalDocOpenIframeClip = await readClip();
  check(
    'C15j-pos1 positive control: normal non-isolated tab sync iframe document.open() DOES copy to clipboard',
    normalDocOpenIframeClip === 'NORMAL_DOC_OPEN_IFRAME_OK',
    `clipboard=${normalDocOpenIframeClip.slice(0, 40)}`,
  );
  await writeClip(CANARY);
  const normalOopifClick = await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#oopif-copy-btn' });
  await new Promise((r) => setTimeout(r, 200));
  const normalOopifClip = await readClip();
  check(
    'C15j-pos3 positive control: normal non-isolated tab cross-site OOPIF (localhost) document.open() DOES copy to clipboard',
    !isErr(normalOopifClick) && normalOopifClip === 'LEAK_OOPIF_DOCOPEN_SECRET',
    `err=${isErr(normalOopifClick)} clipboard=${normalOopifClip.slice(0, 40)}`,
  );
  await writeClip(CANARY);
  await browser.execute(SID, 'click', { pageId: pageIdA, selector: '#tab-a-copy-doc-open-main' });
  await new Promise((r) => setTimeout(r, 150));
  const normalDocOpenMainClip = await readClip();
  check(
    'C15j-pos2 positive control: normal non-isolated tab sync main document.open() DOES copy to clipboard',
    normalDocOpenMainClip === 'NORMAL_DOC_OPEN_MAIN_OK',
    `clipboard=${normalDocOpenMainClip.slice(0, 40)}`,
  );
  await writeClip(CANARY);

  // C16: Real Electron child-process host eligibility probes
  const debugFilePath = join(WORKDIR, RUN_ID, 'pw-protocol-probe.log');
  const netLogPath = join(WORKDIR, RUN_ID, 'net-log-probe.json');
  const [pInspect, pDynInspect, pHostDebug, pPwProto, pPwDebugEnv, pNetLog, pRuntimePwDebug, pPreloadErr] = await Promise.all([
    runElectronChildProbe(['--inspect=127.0.0.1:0', '--probe=inspect']),
    runElectronChildProbe(['--probe=dynamic-inspect']),
    runElectronChildProbe(['--remote-debugging-port=0', '--probe=host-debug']),
    runElectronChildProbe(['--probe=pw-protocol'], { DEBUG: 'pw:protocol', DEBUG_FILE: debugFilePath }),
    runElectronChildProbe(['--probe=pwdebug-env'], { PWDEBUG: '1' }),
    runElectronChildProbe([`--log-net-log=${netLogPath}`, '--probe=net-log']),
    runElectronChildProbe(['--probe=runtime-pw-debug']),
    runElectronChildProbe(['--probe=preload-error']),
  ]);
  check(
    'C16a real Electron --inspect=127.0.0.1:0 -> main-process-inspector-active & 0 decrypt calls',
    pInspect.ok &&
      pInspect.data?.cap?.available === false &&
      pInspect.data?.cap?.reason === 'main-process-inspector-active' &&
      pInspect.data?.decryptCalls === 0,
    JSON.stringify(pInspect.data ?? pInspect).slice(0, 140),
  );
  check(
    'C16b real Electron dynamic inspector.open -> inspector.close monotonic latch stays main-process-inspector-active',
    pDynInspect.ok &&
      pDynInspect.data?.capWhileOpen?.reason === 'main-process-inspector-active' &&
      pDynInspect.data?.capAfterClose?.reason === 'main-process-inspector-active' &&
      pDynInspect.data?.leaseRejected === true &&
      pDynInspect.data?.decryptCalls === 0,
    JSON.stringify(pDynInspect.data ?? pDynInspect).slice(0, 140),
  );
  check(
    'C16c real Electron --remote-debugging-port=0 -> host-debugger-active & 0 decrypt calls',
    pHostDebug.ok &&
      pHostDebug.data?.cap?.available === false &&
      pHostDebug.data?.cap?.reason === 'host-debugger-active' &&
      pHostDebug.data?.decryptCalls === 0,
    JSON.stringify(pHostDebug.data ?? pHostDebug).slice(0, 140),
  );
  check(
    'C16d real Electron DEBUG=pw:protocol + DEBUG_FILE -> playwright-protocol-logging-active & 0 decrypt/canary',
    pPwProto.ok &&
      pPwProto.data?.cap?.available === false &&
      pPwProto.data?.cap?.reason === 'playwright-protocol-logging-active' &&
      pPwProto.data?.decryptCalls === 0 &&
      pPwProto.data?.debugFileHasCanary === false,
    JSON.stringify(pPwProto.data ?? pPwProto).slice(0, 140),
  );
  check(
    'C16e real Electron PWDEBUG=1 -> playwright-protocol-logging-active & 0 decrypt calls',
    pPwDebugEnv.ok &&
      pPwDebugEnv.data?.cap?.available === false &&
      pPwDebugEnv.data?.cap?.reason === 'playwright-protocol-logging-active' &&
      pPwDebugEnv.data?.decryptCalls === 0,
    JSON.stringify(pPwDebugEnv.data ?? pPwDebugEnv).slice(0, 140),
  );
  check(
    'C16f real Electron --log-net-log -> host-debugger-active & 0 decrypt calls',
    pNetLog.ok &&
      pNetLog.data?.cap?.available === false &&
      pNetLog.data?.cap?.reason === 'host-debugger-active' &&
      pNetLog.data?.decryptCalls === 0,
    JSON.stringify(pNetLog.data ?? pNetLog).slice(0, 140),
  );
  check(
    'C16g real Electron runtime debug.enable(pw:protocol) -> playwright-protocol-logging-active & 0 decrypt calls',
    pRuntimePwDebug.ok &&
      pRuntimePwDebug.data?.cap?.available === false &&
      pRuntimePwDebug.data?.cap?.reason === 'playwright-protocol-logging-active' &&
      pRuntimePwDebug.data?.decryptCalls === 0,
    JSON.stringify(pRuntimePwDebug.data ?? pRuntimePwDebug).slice(0, 140),
  );
  check(
    'C16h real Electron preload-error latch -> isolated-preload-error & 0 decrypt calls',
    pPreloadErr.ok &&
      pPreloadErr.data?.cap?.available === false &&
      pPreloadErr.data?.cap?.reason === 'isolated-preload-error' &&
      pPreloadErr.data?.decryptCalls === 0,
    JSON.stringify(pPreloadErr.data ?? pPreloadErr).slice(0, 140),
  );

  await finish(failed > 0 ? 1 : 0, {
    baseUrl: testbed.baseUrl,
    secondOriginBaseUrl: testbed.secondOriginBaseUrl,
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
