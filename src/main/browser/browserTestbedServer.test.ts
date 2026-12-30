import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import {
  startBrowserTestbedServer,
  TESTBED_MARKERS,
  type BrowserTestbedServer,
} from '../../../test/e2e/fixtures/browserTestbedServer';

describe('browserTestbedServer (Step 0 local characterization fixture)', () => {
  let srv: BrowserTestbedServer | undefined;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = undefined;
    }
  });

  it('serves all 4 page categories with deterministic markers, status codes, large payload (>60k), and exact download SHA-256', async () => {
    srv = await startBrowserTestbedServer();
    expect(srv.port).toBeGreaterThan(0);
    expect(srv.baseUrl).toBe(`http://127.0.0.1:${srv.port}`);

    // 1. Multi-tab isolation & anti-focus pages
    const tabA = await fetch(srv.urls.tabA);
    expect(tabA.status).toBe(200);
    const tabAHtml = await tabA.text();
    expect(tabAHtml).toContain(TESTBED_MARKERS.tabA);
    expect(tabAHtml).toContain('__focusEvents');

    const tabB = await fetch(srv.urls.tabB);
    expect(tabB.status).toBe(200);
    expect(await tabB.text()).toContain(TESTBED_MARKERS.tabB);

    // 2. 504 / blank / API endpoints
    const r504 = await fetch(srv.urls.status504);
    expect(r504.status).toBe(504);

    const blank = await fetch(srv.urls.blank);
    expect(blank.status).toBe(200);
    expect(await blank.text()).toContain('<body></body>');

    const apiOk = await fetch(srv.urls.apiData);
    expect(apiOk.status).toBe(200);
    expect(await apiOk.json()).toEqual({ source: 'real-server', ok: true });

    const api500 = await fetch(srv.urls.apiFail500);
    expect(api500.status).toBe(500);

    // 3. Large payload (>65 KiB) & deterministic download
    const large = await fetch(srv.urls.largeText);
    expect(large.status).toBe(200);
    const largeText = await large.text();
    expect(srv.largeTextBytes).toBeGreaterThan(65_000);
    expect(largeText).toContain(TESTBED_MARKERS.largeStart);
    expect(largeText).toContain(TESTBED_MARKERS.largeEnd);

    const dl = await fetch(srv.urls.downloadSample);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment');
    expect(dl.headers.get('content-disposition')).toContain(TESTBED_MARKERS.downloadFilename);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    expect(dlBuf.length).toBe(srv.expectedDownloadBytes);
    expect(createHash('sha256').update(dlBuf).digest('hex')).toBe(srv.expectedDownloadSha256);

    // 4. Controlled input + dialog + popup pages
    const form = await fetch(srv.urls.formDialog);
    expect(form.status).toBe(200);
    const formHtml = await form.text();
    expect(formHtml).toContain('controlled-input');
    expect(formHtml).toContain(TESTBED_MARKERS.confirmMessage);
    expect(formHtml).toContain(TESTBED_MARKERS.alertMessage);

    const opener = await fetch(srv.urls.popupOpener);
    expect(opener.status).toBe(200);
    expect(await opener.text()).toContain('open-popup');

    const child = await fetch(srv.urls.popupChild);
    expect(child.status).toBe(200);
    expect(await child.text()).toContain(TESTBED_MARKERS.popupChild);

    // Unknown route -> 404
    const missing = await fetch(`${srv.baseUrl}/does-not-exist`);
    expect(missing.status).toBe(404);
  });
});
