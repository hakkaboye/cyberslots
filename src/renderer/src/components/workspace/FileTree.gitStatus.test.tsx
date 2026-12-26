// @vitest-environment jsdom
/**
 * FileTree git 状态容错回归测试：
 * 当 fsGitStatus 抛错（如 Harness 隔离拒绝 CS_HARNESS_DENIED 或非 git 目录）时，
 * 不弹全树红色报错横幅，且已展开目录仍正常刷新子项。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../../store/chatStore';
import { ensureSessionMemory } from '../../store/rightPanelMemoryStore';
import FileTree from './FileTree';

const roots: Root[] = [];

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  useChatStore.setState({ settings: null });
});

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('FileTree fsGitStatus graceful degradation', () => {
  it('fsGitStatus 被 Harness 拒绝时不显示报错横幅且仍加载已展开子目录', async () => {
    const sessionId = 'ft-git-fallback-s1';
    const rootDir = '/sandbox/demo';
    const subDir = '/sandbox/demo/src';
    const mem = ensureSessionMemory(sessionId);
    expect(mem).not.toBeNull();
    mem!.fileTree.expanded = { [subDir]: subDir };

    const fsTree = vi.fn(async (_owner: string, dir: string) => {
      if (dir === rootDir) {
        return [
          { name: 'src', path: subDir, dir: true },
          { name: 'README.md', path: `${rootDir}/README.md`, dir: false },
        ];
      }
      if (dir === subDir) {
        return [{ name: 'index.ts', path: `${subDir}/index.ts`, dir: false }];
      }
      return [];
    });
    const fsGitStatus = vi.fn().mockRejectedValue(new Error('[CS_HARNESS_DENIED] Harness blocked fs:git-status'));

    Object.assign(window, {
      cyberslots: {
        fsTree,
        fsGitStatus,
        logWrite: vi.fn().mockResolvedValue(undefined),
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FileTree roots={[rootDir]} sessionId={sessionId} onOpenFile={vi.fn()} />);
    });
    await flush();

    expect(fsGitStatus).toHaveBeenCalledWith(rootDir);
    expect(fsTree).toHaveBeenCalledWith(rootDir, subDir);
    expect(host.textContent).not.toContain('CS_HARNESS_DENIED');
    expect(host.textContent).not.toContain('fs:git-status');
    expect(host.textContent).toContain('README.md');
    expect(host.textContent).toContain('index.ts');
  });
});
