/**
 * browserTestbedServer —— Step 0 零外网本地 HTTP 表征靶场（供真实 Electron WCV 运行器与单测复用）。
 *
 * 首批覆盖 4 类真实页面形态：
 * 1. 多标签隔离与防抢焦（/tab-a、/tab-b、/popup-opener）
 * 2. 504 错页 / 纯白空页 / API 正常与 500 端点（/status-504、/blank、/api/data、/api/fail-500）
 * 3. 大响应正文与确定性文件下载（/large-text、/download/sample.txt）
 * 4. 受控输入框 + 原生 JS Dialog（/form-dialog）
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const TESTBED_MARKERS = {
  tabA: 'CS_TESTBED_TAB_A_BEACON',
  tabB: 'CS_TESTBED_TAB_B_BEACON',
  popupChild: 'CS_TESTBED_POPUP_CHILD_BEACON',
  largeStart: 'CS_LARGE_TEXT_START_0001',
  largeEnd: 'CS_LARGE_TEXT_END_TAIL',
  alertMessage: 'CS_TESTBED_ALERT_MSG',
  confirmMessage: 'CS_TESTBED_CONFIRM_MSG',
  downloadFilename: 'sample.txt',
} as const;

export interface BrowserTestbedUrls {
  tabA: string;
  tabB: string;
  popupOpener: string;
  popupChild: string;
  status504: string;
  blank: string;
  apiData: string;
  apiFail500: string;
  largeText: string;
  downloadSample: string;
  formDialog: string;
}

export interface BrowserTestbedServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly urls: BrowserTestbedUrls;
  readonly expectedDownloadSha256: string;
  readonly expectedDownloadBytes: number;
  readonly largeTextBytes: number;
  close(): Promise<void>;
}

const DOWNLOAD_CONTENT = Buffer.from(
  `CyberSlots Browser MCP Testbed Download Fixture\n` +
    Array.from({ length: 64 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}: deterministic-payload-chunk`).join('\n') +
    '\n',
  'utf8',
);

const DOWNLOAD_SHA256 = createHash('sha256').update(DOWNLOAD_CONTENT).digest('hex');

const LARGE_TEXT_BODY = [
  TESTBED_MARKERS.largeStart,
  ...Array.from(
    { length: 900 },
    (_, i) =>
      `Row ${String(i + 1).padStart(4, '0')}: CyberSlots large response characterization payload segment alpha-beta-gamma-delta.`,
  ),
  TESTBED_MARKERS.largeEnd,
].join('\n');

function renderStyledTabHtml(title: string, marker: string, bg: string, bodyExtra = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; background: ${bg}; color: #111827; }
    .card { padding: 16px; border: 2px solid #1f2937; border-radius: 8px; background: #ffffff; max-width: 640px; }
    .badge { display: inline-block; padding: 4px 10px; background: #2563eb; color: #ffffff; border-radius: 4px; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">${title}</span>
    <h1 id="marker">${marker}</h1>
    <p id="focus-log">focus-events=0</p>
    ${bodyExtra}
  </main>
  <script>
    window.__focusEvents = 0;
    window.addEventListener('focus', () => {
      window.__focusEvents += 1;
      const el = document.getElementById('focus-log');
      if (el) el.textContent = 'focus-events=' + window.__focusEvents;
    });
  </script>
</body>
</html>`;
}

function renderFormDialogHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Testbed Form & Dialog</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; background: #f8fafc; color: #0f172a; }
    .box { display: flex; flex-direction: column; gap: 12px; max-width: 480px; }
    input, button { padding: 8px 12px; font-size: 14px; }
  </style>
</head>
<body>
  <main class="box">
    <h1>Controlled Form &amp; Dialog</h1>
    <label for="controlled-input">Controlled Field</label>
    <input id="controlled-input" aria-label="Controlled Field" type="text" value="" />
    <div id="input-echo">echo:</div>
    <button id="btn-submit" type="button">Submit Controlled</button>
    <div id="submit-result">submitted:none</div>
    <button id="btn-alert" type="button">Trigger Alert</button>
    <button id="btn-confirm" type="button">Trigger Confirm</button>
    <div id="dialog-result">dialog:none</div>
    <button id="btn-fetch-api" type="button">Fetch API</button>
    <pre id="api-result">api:none</pre>
    <a id="dl-link" href="/download/sample.txt" download="sample.txt">Download Sample</a>
  </main>
  <script>
    let controlledState = '';
    const input = document.getElementById('controlled-input');
    const echo = document.getElementById('input-echo');
    const submitResult = document.getElementById('submit-result');
    const dialogResult = document.getElementById('dialog-result');
    const apiResult = document.getElementById('api-result');

    input.addEventListener('input', (ev) => {
      controlledState = String(ev.target.value || '');
      input.value = controlledState;
      echo.textContent = 'echo:' + controlledState;
    });

    document.getElementById('btn-submit').addEventListener('click', () => {
      // Only reflects state updated via genuine input events (characterizes controlled React inputs)
      submitResult.textContent = 'submitted:' + controlledState;
    });

    document.getElementById('btn-alert').addEventListener('click', () => {
      window.alert(${JSON.stringify(TESTBED_MARKERS.alertMessage)});
      dialogResult.textContent = 'dialog:alert-closed';
    });

    document.getElementById('btn-confirm').addEventListener('click', () => {
      const ok = window.confirm(${JSON.stringify(TESTBED_MARKERS.confirmMessage)});
      dialogResult.textContent = ok ? 'dialog:confirmed' : 'dialog:dismissed';
    });

    document.getElementById('btn-fetch-api').addEventListener('click', async () => {
      const res = await fetch('/api/data');
      apiResult.textContent = 'api:' + res.status + ':' + (await res.text());
    });
  </script>
</body>
</html>`;
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  switch (url.pathname) {
    case '/tab-a': {
      const html = renderStyledTabHtml(
        'Testbed Tab A',
        TESTBED_MARKERS.tabA,
        '#dbeafe',
        '<button id="tab-a-btn" type="button">Tab A Action</button><a id="tab-a-dl" href="/download/sample.txt" download="sample.txt">Download Sample</a>',
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    case '/tab-b': {
      const html = renderStyledTabHtml(
        'Testbed Tab B',
        TESTBED_MARKERS.tabB,
        '#dcfce7',
        '<button id="tab-b-btn" type="button">Tab B Action</button>',
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    case '/popup-opener': {
      const html = renderStyledTabHtml(
        'Popup Opener',
        'CS_TESTBED_POPUP_OPENER',
        '#fef3c7',
        '<button id="open-popup" type="button" onclick="window.open(\'/popup-child\', \'_blank\')">Open Child</button>',
      );
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    case '/popup-child': {
      const html = renderStyledTabHtml('Popup Child', TESTBED_MARKERS.popupChild, '#fce7f3');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    case '/status-504': {
      res
        .writeHead(504, { 'content-type': 'text/html; charset=utf-8' })
        .end('<!doctype html><html><head><title>504 Gateway Timeout</title></head><body><h1>504 Gateway Timeout</h1></body></html>');
      return;
    }
    case '/blank': {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<!doctype html><html><head><title>Blank Page</title><style>html,body{margin:0;background:#ffffff;}</style></head><body></body></html>');
      return;
    }
    case '/api/data': {
      res
        .writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        .end(JSON.stringify({ source: 'real-server', ok: true }));
      return;
    }
    case '/api/fail-500': {
      res
        .writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        .end(JSON.stringify({ error: 'simulated-500' }));
      return;
    }
    case '/large-text': {
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Large Text</title></head><body><pre id="large-body">${LARGE_TEXT_BODY}</pre></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    case '/download/sample.txt': {
      res
        .writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="${TESTBED_MARKERS.downloadFilename}"`,
          'content-length': String(DOWNLOAD_CONTENT.length),
          'cache-control': 'no-store',
        })
        .end(DOWNLOAD_CONTENT);
      return;
    }
    case '/form-dialog': {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(renderFormDialogHtml());
      return;
    }
    default: {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found');
    }
  }
}

export async function startBrowserTestbedServer(): Promise<BrowserTestbedServer> {
  const server: Server = createServer(handleRequest);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== 'number') {
    await new Promise<void>((r) => server.close(() => r()));
    throw new Error('Failed to bind browser testbed server port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    port: addr.port,
    baseUrl,
    urls: {
      tabA: `${baseUrl}/tab-a`,
      tabB: `${baseUrl}/tab-b`,
      popupOpener: `${baseUrl}/popup-opener`,
      popupChild: `${baseUrl}/popup-child`,
      status504: `${baseUrl}/status-504`,
      blank: `${baseUrl}/blank`,
      apiData: `${baseUrl}/api/data`,
      apiFail500: `${baseUrl}/api/fail-500`,
      largeText: `${baseUrl}/large-text`,
      downloadSample: `${baseUrl}/download/sample.txt`,
      formDialog: `${baseUrl}/form-dialog`,
    },
    expectedDownloadSha256: DOWNLOAD_SHA256,
    expectedDownloadBytes: DOWNLOAD_CONTENT.length,
    largeTextBytes: Buffer.byteLength(LARGE_TEXT_BODY, 'utf8'),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
