// @vitest-environment jsdom
/**
 * MdBlockBudget.test.tsx — Phase 2 巨型代码块契约 64 零结构切片延迟高亮 + 契约 277 完整复制 + 巨型 Markdown 块级预算单测。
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
  it('不在开放代码围栏（``` / ~~~ / 4-backtick / 列表与引用缩进）、$$ 数学块或表格内部切分，且识别单行行内反引号', () => {
    const intro = 'Paragraph intro.\n\n';
    const bigFence = `\`\`\`ts\n${'const a = 1;\n\n'.repeat(400)}\`\`\`\n\n`;
    const outro = 'Trailing paragraph after fence.\n\nFinal line.';
    const source = intro + bigFence + outro;

    const cut = splitMarkdownAtSafeBlockBoundary(source, intro.length + 1000);
    expect(cut).toBeGreaterThanOrEqual(intro.length + bigFence.length);
    const prefix = source.slice(0, cut);
    const fenceTicks = prefix.match(/```/g) ?? [];
    expect(fenceTicks.length % 2).toBe(0);

    // ~~~ 波浪围栏与 4-backtick 嵌套围栏
    const tildeSrc = `Intro\n\n~~~\n${'line\n\n'.repeat(200)}~~~\n\nAfter tilde.`;
    const tildeCut = splitMarkdownAtSafeBlockBoundary(tildeSrc, 400);
    expect(tildeSrc.slice(0, tildeCut)).toContain('~~~\n\n');

    const fourTickSrc = `Intro\n\n\`\`\`\`md\n\`\`\`js\n${'x\n\n'.repeat(200)}\`\`\`\n\`\`\`\`\n\nAfter 4-tick.`;
    const fourCut = splitMarkdownAtSafeBlockBoundary(fourTickSrc, 400);
    expect(fourTickSrc.slice(0, fourCut)).toContain('````\n\n');

    // 引用/列表缩进围栏与 $$ 数学块
    const quotedFence = `Top\n\n> \`\`\`ts\n${'> const q = 1;\n>\n'.repeat(200)}> \`\`\`\n\nAfter quoted.`;
    const quotedCut = splitMarkdownAtSafeBlockBoundary(quotedFence, 500);
    expect(quotedFence.slice(0, quotedCut)).toContain('> ```\n\n');

    const mathSrc = `Top\n\n$$\n${'a + b = c\n\n'.repeat(200)}$$\n\nAfter math.`;
    const mathCut = splitMarkdownAtSafeBlockBoundary(mathSrc, 400);
    expect(mathSrc.slice(0, mathCut)).toContain('$$\n\n');

    // 单行行内反引号跨度 ```js``` 不得错误置位 inFenceChar 导致跳过切分
    const inlineTicks = `\`\`\`js\`\`\` is inline.\n\n${'Normal paragraph text here.\n\n'.repeat(120)}`;
    const inlineCut = splitMarkdownAtSafeBlockBoundary(inlineTicks, 600);
    expect(inlineCut).toBeLessThan(inlineTicks.length);

    // CommonMark §4.5：代码块内 4 空格缩进的 ``` 伪闭栏绝不能提前关闭开放代码围栏
    const indentedPseudoClose = `Intro\n\n\`\`\`md\nline 1\n    \`\`\`\n\n${'still inside fence\n\n'.repeat(120)}\`\`\`\n\nAfter real close.`;
    const pseudoCut = splitMarkdownAtSafeBlockBoundary(indentedPseudoClose, 400);
    expect(pseudoCut).toBeGreaterThanOrEqual(indentedPseudoClose.indexOf('After real close.'));

    // CommonMark §5.2：有序列表续行缩进（如 `10.\n    ```ts`）内嵌合法代码围栏绝不能在围栏内空行处腰斩
    const orderedListContinuationFence = `10.\n    \`\`\`ts\n    const a = 1;\n\n${'    const b = 2;\n\n'.repeat(120)}    \`\`\`\n\nAfter list fence.`;
    const listFenceCut = splitMarkdownAtSafeBlockBoundary(orderedListContinuationFence, 400);
    expect(listFenceCut).toBeGreaterThanOrEqual(orderedListContinuationFence.indexOf('After list fence.'));
  });

  it('巨型表格支持 [0.4x, 1.0x] 回落与 minCutoff 严格推进（点击展开不原地踏步），文末引用/脚注定义整篇保护', () => {
    const pre = `${'Prefix paragraph content.\n\n'.repeat(30)}`; // ~810 chars
    const giantTable = `| col1 | col2 |\n| --- | --- |\n${'| val1 | val2 |\n'.repeat(200)}\n\nAfter table.\n\nEnd.`;
    const src = pre + giantTable;

    // 首次切分落在表格前的安全回落空行
    const cut1 = splitMarkdownAtSafeBlockBoundary(src, 1200, 0);
    expect(cut1).toBeLessThan(src.length);
    expect(src.slice(0, cut1)).not.toContain('| val1 |');

    // 传入 minCutoff = cut1 再次展开：必须严格推进（绝不原地返回 cut1）
    const cut2 = splitMarkdownAtSafeBlockBoundary(src, cut1 + 1200, cut1);
    expect(cut2).toBeGreaterThan(cut1);

    // 尾部含引用链接定义 [ref]: url 或脚注 [^1]: 时保守整篇不切
    const refSrc = `${'Paragraph with [link][r1].\n\n'.repeat(120)}[r1]: https://example.com\n`;
    expect(splitMarkdownAtSafeBlockBoundary(refSrc, 600)).toBe(refSrc.length);

    const footnoteSrc = `${'Paragraph with note[^1].\n\n'.repeat(120)}[^1]: footnote body\n`;
    expect(splitMarkdownAtSafeBlockBoundary(footnoteSrc, 600)).toBe(footnoteSrc.length);
  });

  it('单块巨型围栏无外部边界时保持整块不破语法', () => {
    const onlyFence = `\`\`\`python\n${'x = 1\n\n'.repeat(500)}\`\`\``;
    const cut = splitMarkdownAtSafeBlockBoundary(onlyFence, 2000);
    expect(cut).toBe(onlyFence.length);
  });
});

describe('MdCodeBlock 契约 64 零结构切片延迟高亮与契约 277 完整复制', () => {
  it('超过 1000 行的折叠态代码块与 >200 行 diff 保留全量 DOM 行（支持 Ctrl+A）且延迟着色，复制得全文，展开后恢复高亮', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const totalLines = 1200;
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
    // 契约 64：严禁结构切片，折叠态 DOM 保留全部 1200 行，且跳过 hljs 高亮 DOM 节点开销
    expect(pre!.textContent).toContain('line_1');
    expect(pre!.textContent).toContain('line_1200');
    expect(pre!.querySelector('.hljs')).toBeNull();

    // 契约 277：一键复制完整复制全部 1200 行
    const buttons = [...container!.querySelectorAll('button')];
    const copyBtn = buttons.find((b) => /copy|复制/i.test(b.getAttribute('aria-label') ?? b.getAttribute('title') ?? ''));
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(fullCode);

    // 点击底部展开按钮后挂载完整 hljs 语法高亮节点
    const expandBtn = buttons[buttons.length - 1]!;
    act(() => {
      expandBtn.click();
    });
    expect(container!.querySelector('pre')!.textContent).toContain('line_1200');
    expect(container!.querySelector('pre .hljs')).not.toBeNull();

    // >200 行折叠态 diff 块同样保留全量 DOM 行、延迟逐行 span 拆节点，展开后恢复 .md-diff-add
    const diffCode = `${Array.from({ length: 260 }, (_, i) => `+added line ${i}`).join('\n')}\n`;
    act(() => {
      root!.render(
        <MdPre key="diff-giant">
          <code className="language-diff">{diffCode}</code>
        </MdPre>,
      );
    });
    expect(container!.querySelector('pre')!.textContent).toContain('+added line 259');
    expect(container!.querySelector('pre .md-diff-add')).toBeNull();
    const diffBtns = [...container!.querySelectorAll('button')];
    act(() => {
      diffBtns[diffBtns.length - 1]!.click();
    });
    expect(container!.querySelector('pre .md-diff-add')).not.toBeNull();
  });
});

describe('MdRender 巨型 Markdown 块级渲染预算', () => {
  it('超过 48 KiB 的多段落 Markdown 仅先挂载首块，点击展开逐步呈现，切消息重置，streaming/allowRawHtml 跳过预算，as="span" 不嵌套 div', () => {
    const paragraphs = Array.from(
      { length: 400 },
      (_, i) => `Section ${i + 1}: ${'detailed markdown analysis paragraph content '.repeat(6)}`,
    );
    const giantMd = paragraphs.join('\n\n');
    expect(giantMd.length).toBeGreaterThan(MD_GIANT_BUDGET_CHARS * 2);

    act(() => {
      root!.render(<MdRender text={giantMd} sessionId="s-md" messageId="m-md-1" />);
    });

    expect(container!.textContent).toContain('Section 1:');
    expect(container!.textContent).not.toContain('Section 400:');
    expect(container!.querySelector('[data-md-block-expand]')).not.toBeNull();

    // 展开一次后切换到另一条消息：预算必须重置回首块
    act(() => {
      (container!.querySelector('[data-md-block-expand]') as HTMLButtonElement).click();
    });
    act(() => {
      root!.render(<MdRender text={giantMd} sessionId="s-md" messageId="m-md-2" />);
    });
    expect(container!.textContent).not.toContain('Section 400:');

    // 多次点击展开直至全文可见
    for (let step = 0; step < 6; step += 1) {
      const btn = container!.querySelector('[data-md-block-expand]') as HTMLButtonElement | null;
      if (!btn) break;
      act(() => {
        btn.click();
      });
    }
    expect(container!.textContent).toContain('Section 400:');
    expect(container!.querySelector('[data-md-block-expand]')).toBeNull();

    // as="span" 时展开包装器为 span（不在 span 内嵌套 div）
    act(() => {
      root!.render(<MdRender text={giantMd} as="span" sessionId="s-md" messageId="m-md-span" />);
    });
    const spanHost = container!.firstElementChild;
    expect(spanHost?.tagName).toBe('SPAN');
    expect(spanHost?.querySelector('div')).toBeNull();
    expect(spanHost?.querySelector('[data-md-block-expand]')).not.toBeNull();

    // streaming / allowRawHtml 跳过块级预算
    act(() => {
      root!.render(<MdRender text={giantMd} streaming sessionId="s-md" messageId="m-md-stream" />);
    });
    expect(container!.querySelector('[data-md-block-expand]')).toBeNull();
    act(() => {
      root!.render(<MdRender text={giantMd} allowRawHtml sessionId="s-md" messageId="m-md-raw" />);
    });
    expect(container!.querySelector('[data-md-block-expand]')).toBeNull();
  });
});
