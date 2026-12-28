// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import WebAcceptCompareDialog from '../components/WebAcceptCompareDialog';
import { useWebAcceptStore } from './webAcceptStore';

let container: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useWebAcceptStore.setState({ batches: {}, compare: null });
  vi.restoreAllMocks();
});

describe('webAcceptStore & WebAcceptCompareDialog 像素级复验', () => {
  it('openCompare 携带 baselineDataUrl 调用 webRecapture 并保存 diff 结果，支持开关热力图', async () => {
    const webRecapture = vi.fn().mockResolvedValue({
      ok: true,
      dataUrl: 'data:image/png;base64,CUR',
      diffStatus: 'different',
      diffRatio: 0.125,
      diffPixels: 10,
      totalPixels: 80,
      diffDataUrl: 'data:image/png;base64,DIFF',
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webRecapture,
      attachmentDataUrl: vi.fn().mockResolvedValue('data:image/png;base64,DISK'),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    };

    useWebAcceptStore.setState({
      batches: {
        s1: [
          {
            id: 'b1',
            sessionId: 's1',
            createdAt: 1,
            kind: 'annotations',
            url: 'https://example.com',
            title: 'Home',
            ownership: 'local',
            pending: true,
            items: [
              {
                id: 'i1',
                selector: '#hero-btn',
                region: false,
                box: { x: 10, y: 20, width: 100, height: 40 },
                instruction: 'Change color',
                thumbDataUrl: 'data:image/png;base64,BASE',
              },
            ],
          },
        ],
      },
      compare: null,
    });

    await act(async () => {
      root.render(<WebAcceptCompareDialog />);
    });

    await act(async () => {
      useWebAcceptStore.getState().openCompare('s1', 'b1', 'i1');
    });
    await flush();

    expect(webRecapture).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        selector: '#hero-btn',
        baselineDataUrl: 'data:image/png;base64,BASE',
      }),
    );

    const compare = useWebAcceptStore.getState().compare;
    expect(compare?.phase).toBe('ok');
    expect(compare?.diffStatus).toBe('different');
    expect(compare?.diffPixels).toBe(10);
    expect(compare?.diffDataUrl).toBe('data:image/png;base64,DIFF');

    const badge = document.body.querySelector('[data-accept-diff-badge]');
    expect(badge?.textContent).toContain('12.5%');
    expect(badge?.textContent).toContain('10 px');
    expect(document.body.querySelectorAll('img')).toHaveLength(3);

    const toggleBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('隐藏热力图') || b.textContent?.includes('Hide diff heatmap'),
    );
    expect(toggleBtn).toBeDefined();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(document.body.querySelectorAll('img')).toHaveLength(2);
  });

  it('按 batchId 严格 FIFO 隔离快照请求：跨批次不互踩且 removeBatch 丢弃迟到回包', async () => {
    const resolvers: Array<(v: unknown[]) => void> = [];
    const sessionChangesList = vi.fn(() => new Promise<unknown[]>((res) => {
      resolvers.push(res);
    }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionChangesList,
    };

    const mkAnnotation = (id: string) => ({
      id,
      url: 'https://example.com',
      title: 'Home',
      ownership: 'local' as const,
      selector: `#${id}`,
      box: { x: 0, y: 0, width: 100, height: 40 },
      viewport: { width: 1280, height: 800, dpr: 1 },
      scroll: { x: 0, y: 0 },
      region: false,
      instruction: id,
      frameStale: false,
      createdAt: 1,
    });

    await act(async () => {
      useWebAcceptStore.getState().recordAnnotations('s-fifo', [mkAnnotation('a1')]);
      useWebAcceptStore.getState().recordAnnotations('s-fifo', [mkAnnotation('a2')]);
      useWebAcceptStore.getState().anchorTurn('s-fifo', 1, true);
      useWebAcceptStore.getState().anchorTurn('s-fifo', 2, true);
    });
    expect(sessionChangesList).toHaveBeenCalledTimes(2);
    const [b1, b2] = useWebAcceptStore.getState().batches['s-fifo']!;

    // 先移除 b1，再让 b2 与 b1 的迟到回包依次落地
    await act(async () => {
      useWebAcceptStore.getState().removeBatch('s-fifo', b1!.id);
      resolvers[1]!([{ path: '/a.ts', name: 'a.ts', status: 'modified', adds: 1, dels: 0, sessions: 1 }]);
      resolvers[0]!([{ path: '/stale.ts', name: 'stale.ts', status: 'modified', adds: 9, dels: 0, sessions: 1 }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    const left = useWebAcceptStore.getState().batches['s-fifo'] ?? [];
    expect(left).toHaveLength(1);
    expect(left[0]!.id).toBe(b2!.id);
    expect(left[0]!.baseline).toBe('/a.ts:1:0');
  });
});
