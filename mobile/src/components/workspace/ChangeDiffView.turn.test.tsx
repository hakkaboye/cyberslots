/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const callMock = vi.fn();

vi.mock('../../store/remoteStore', () => ({
  client: {
    call: (...args: unknown[]) => callMock(...args),
  },
}));

import { ChangeDiffView } from './ChangeDiffView';
import { useI18nStore } from '../../i18n';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  callMock.mockReset();
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

describe('ChangeDiffView turn mode', () => {
  it('reloads when turnMessageId changes for the same path, hides gitState, and handles missing/null payloads', async () => {
    callMock
      .mockResolvedValueOnce({ path: '/repo/a.ts', before: 'old1\n', after: 'new1\n' })
      .mockResolvedValueOnce(null);

    await act(async () => {
      root.render(
        <ChangeDiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m1"
          refreshKey="m1"
          gitState="committed"
        />,
      );
    });
    await flush();

    expect(callMock).toHaveBeenCalledWith(
      'session.turnFileDiff',
      { sessionId: 's1', messageId: 'm1', path: '/repo/a.ts' },
      30_000,
    );
    expect(host.textContent).toContain('本轮快照');
    expect(host.textContent).toContain('new1');
    expect(host.textContent).not.toContain('已提交');

    await act(async () => {
      root.render(
        <ChangeDiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m2"
          refreshKey="m2"
        />,
      );
    });
    await flush();

    expect(callMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('快照服务当前不可用');
    expect(host.textContent).not.toContain('+0');
    expect(host.textContent).not.toContain('−0');

    callMock.mockResolvedValueOnce({ path: '/repo/a.ts', before: null, after: null, missing: 'unknown-future' });
    await act(async () => {
      root.render(
        <ChangeDiffView
          sessionId="s1"
          path="/repo/a.ts"
          turnMessageId="m3"
          refreshKey="m3"
        />,
      );
    });
    await flush();
    expect(host.textContent).toContain('快照服务当前不可用');
  });
});
