// @vitest-environment jsdom
/**
 * MdBlockBudget.test.tsx — Phase 2 巨型代码块折叠切片 + 契约 277 完整复制 + 巨型 Markdown 块级预算单测。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MD_GIANT_BUDGET_CHARS, splitMarkdownAtSafeBlockBoundary } from '@shared/mdBlockBudget';
import MdPre from './MdCodeBlock';
import { MdRender } from './MdRender';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.restoreAllMocks();
});

describe('splitMarkdownAtSafeBlockBoundary', () => {
  it('不在开放代码围栏或表格内部切分，只在安全空行边界切分', () => {
    const intro = 'Paragraph intro.\n\n';
    const bigFence = `\`\`\`ts\n${'const a = 1;\n\n'.repeat(400)}\`\`\`\n\n`;
    const outro = 'Trailing paragraph after fence.\n\nFinal line.';
    const source = intro + bigFence + outro;

    // targetChars 恰好落在围栏内部，切分点必须越过整个围栏到围栏后的空行
    const cut = splitMarkdownAtSafeBlockBoundary(source, intro.length + 1000);
    expect(cut).toBeGreaterThanOrEqual(intro.length + bigFence.length);
    const prefix = source.slice(0, cut);
    const fenceTicks = prefix.match(/```/g) ?? [];
    expect(fenceTicks.length % 2).toBe(0);
  });

  it('单块巨型围栏无外部边界时保持整块不破语法', () => {
    const onlyFence = `\`\`\`python\n${'x = 1\n\n'.repeat(500)}\`\`\``;
    const cut = splitMarkdownAtSafeBlockBoundary(onlyFence, 2000);
    expect(cut).toBe(onlyFence.length);
  });
});

describe('MdCodeBlock 折叠态切片与契约 277 完整复制', () => {
  it('超过 200 行的折叠态代码块只渲染切片预览，点击复制仍完整复制全部 450 行，点击展开恢复全量', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const totalLines = 450;
    const lines = Array.from({ length: totalLines }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    const fullCode = `${lines.join('\n')}\n`;

    act(() => {
      root!.render(
        <MdPre>
          <code className="language-ts">{fullCode}</code>
        </MdPre>,
      );
    });

    const pre = container!.querySelector('pre');
    expect(pre).not.toBeNull();
    // 折叠态仅渲染预览切片，不包含末尾第 450 行
    expect(pre!.textContent).toContain('line_1');
    expect(pre!.textContent).not.toContain('line_450');

    // 点击复制按钮（即使处于折叠切片态，契约 277 要求完整复制全部 450 行）
    const buttons = [...container!.querySelectorAll('button')];
    const copyBtn = buttons.find((b) => /copy|复制/i.test(b.getAttribute('aria-label') ?? b.getAttribute('title') ?? ''));
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(fullCode);

    // 点击底部展开按钮后完整渲染全部 450 行
    const expandBtn = buttons[buttons.length - 1]!;
    act(() => {
      expandBtn.click();
    });
    expect(container!.querySelector('pre')!.textContent).toContain('line_450');
  });
});

describe('MdRender 巨型 Markdown 块级渲染预算', () => {
  it('超过 48 KiB 的多段落 Markdown 仅先挂载首块并展示展开按钮，点击展开后逐步呈现后续块', () => {
    const paragraphs = Array.from(
      { length: 400 },
      (_, i) => `Section ${i + 1}: ${'detailed markdown analysis paragraph content '.repeat(6)}`,
    );
    const giantMd = paragraphs.join('\n\n');
    expect(giantMd.length).toBeGreaterThan(MD_GIANT_BUDGET_CHARS * 2);

    act(() => {
      root!.render(<MdRender text={giantMd} sessionId="s-md" messageId="m-md" />);
    });

    expect(container!.textContent).toContain('Section 1:');
    expect(container!.textContent).not.toContain('Section 400:');
    const expandBtn = container!.querySelector('[data-md-block-expand]') as HTMLButtonElement | null;
    expect(expandBtn).not.toBeNull();

    // 多次点击展开直至全文可见
    for (let step = 0; step < 5; step += 1) {
      const btn = container!.querySelector('[data-md-block-expand]') as HTMLButtonElement | null;
      if (!btn) break;
      act(() => {
        btn.click();
      });
    }
    expect(container!.textContent).toContain('Section 400:');
    expect(container!.querySelector('[data-md-block-expand]')).toBeNull();
  });
});
