// @vitest-environment jsdom
/**
 * cmFindPanel 回归测试：
 * 输入搜索词或切换匹配选项（Aa/ab/.*）时应立即定位当前/首个匹配区间（使 .cm-searchMatch-selected
 * 生效且计数显示 "1 of N"），同时保持搜索框焦点不跳回正文；修改替换文本时不得移动光标。
 */
import { closeSearchPanel, openSearchPanel } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';

import { vsFindSearch, type VsFindPanelOptions } from './cmFindPanel';

const views: EditorView[] = [];

function createEditor(
  doc: string,
  anchor = 0,
  head = anchor,
  opts?: VsFindPanelOptions,
): { view: EditorView; host: HTMLDivElement } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [vsFindSearch(opts)],
    }),
    parent: host,
  });
  views.push(view);
  return { view, host };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function typeIn(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(() => {
  while (views.length) {
    const v = views.pop()!;
    v.dom.parentElement?.remove();
    v.destroy();
  }
});

describe('cmFindPanel 即时定位当前匹配', () => {
  it('输入查询词后立即选中首个匹配、显示 "1 of N" 且不抢搜索框焦点', () => {
    const { view, host } = createEditor('alpha White beta WhiteList gamma whitelist delta WhiteList');
    openSearchPanel(view);

    const searchInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[main-field="true"]')!;
    const countLabel = host.querySelector<HTMLSpanElement>('.cm-vsf-count')!;
    expect(document.activeElement).toBe(searchInput);

    typeIn(searchInput, 'White');
    expect(countLabel.textContent).toBe('1 of 4');
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('White');
    expect(view.state.selection.main.from).toBe(6);
    expect(document.activeElement).toBe(searchInput);

    // 逐步补全查询词（White → WhiteList）：从当前 sel.from 起查，锚定在当前匹配而非跳到下一处
    typeIn(searchInput, 'WhiteList');
    expect(countLabel.textContent).toBe('1 of 3');
    expect(view.state.selection.main.from).toBe(17);
  });

  it('从文档末尾附近搜索时回绕选中第 1 处；切换 Aa 重新定位匹配', () => {
    const doc = 'white Alpha WhiteList beta white';
    const { view, host } = createEditor(doc, doc.length);
    openSearchPanel(view);

    const searchInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[main-field="true"]')!;
    const countLabel = host.querySelector<HTMLSpanElement>('.cm-vsf-count')!;
    const caseBtn = host.querySelector<HTMLButtonElement>('.cm-vsf-toggle[aria-label="match case"]')!;

    typeIn(searchInput, 'White');
    expect(countLabel.textContent).toBe('1 of 3');
    expect(view.state.selection.main.from).toBe(0);

    // 切换区分大小写：只剩 "WhiteList" 中的 White
    caseBtn.click();
    expect(countLabel.textContent).toBe('1 of 1');
    expect(view.state.selection.main.from).toBe(12);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('White');
  });

  it('仅修改替换框文本时不移动编辑器选区；清空或无效正则时不抛错且保留选区', () => {
    const { view, host } = createEditor('foo bar foo');
    openSearchPanel(view);

    const searchInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[main-field="true"]')!;
    const replaceInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[aria-label="Replace"]')!;
    const reBtn = host.querySelector<HTMLButtonElement>('.cm-vsf-toggle[aria-label="regexp"]')!;

    typeIn(searchInput, 'foo');
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(3);

    // 手动移动光标到末尾后仅改替换框，不得拉回光标
    view.dispatch({ selection: { anchor: 11 } });
    typeIn(replaceInput, 'baz');
    expect(view.state.selection.main.from).toBe(11);

    // 清空与非法正则不抛错、不改动光标
    typeIn(searchInput, '');
    expect(view.state.selection.main.from).toBe(11);
    reBtn.click();
    typeIn(searchInput, '[');
    expect(view.state.selection.main.from).toBe(11);
  });

  it('鼠标点按 Aa/ab/.* 后焦点交还搜索框且回车跳下一处；键盘激活保留按钮焦点', () => {
    const { view, host } = createEditor('alpha WhiteList beta WhiteList gamma WhiteList');
    openSearchPanel(view);

    const searchInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[main-field="true"]')!;
    const countLabel = host.querySelector<HTMLSpanElement>('.cm-vsf-count')!;
    const caseBtn = host.querySelector<HTMLButtonElement>('.cm-vsf-toggle[aria-label="match case"]')!;
    const wordBtn = host.querySelector<HTMLButtonElement>('.cm-vsf-toggle[aria-label="by word"]')!;
    const reBtn = host.querySelector<HTMLButtonElement>('.cm-vsf-toggle[aria-label="regexp"]')!;

    typeIn(searchInput, 'WhiteList');
    expect(countLabel.textContent).toBe('1 of 3');

    // 模拟真实鼠标点按（先聚焦按钮再派发 detail=1 的 click）
    for (const btn of [caseBtn, wordBtn, reBtn]) {
      btn.focus();
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(document.activeElement).toBe(searchInput);
      // 还原开关
      btn.focus();
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(document.activeElement).toBe(searchInput);
    }

    // 点按 Aa 后立即在搜索框按 Enter 应跳至第 2 处，而非触发按钮取消激活
    caseBtn.focus();
    caseBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(caseBtn.classList.contains('active')).toBe(true);
    expect(document.activeElement).toBe(searchInput);
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(countLabel.textContent).toBe('2 of 3');
    expect(caseBtn.classList.contains('active')).toBe(true);

    // 键盘激活（detail=0）保留按钮焦点，便于连续按 Space 切换
    caseBtn.focus();
    caseBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(document.activeElement).toBe(caseBtn);
    expect(caseBtn.classList.contains('active')).toBe(false);
  });

  it('携带记忆查询词重开面板时自动重新定位当前命中；恢复态（shouldFocusOnMount=false）保留原选区', async () => {
    let allowFocus = true;
    const doc = 'start WhiteList middle WhiteList end';
    const { view, host } = createEditor(doc, 0, 0, {
      shouldFocusOnMount: () => allowFocus,
    });

    openSearchPanel(view);
    const firstInput = host.querySelector<HTMLInputElement>('.cm-vsf-input[main-field="true"]')!;
    typeIn(firstInput, 'WhiteList');
    expect(host.querySelector('.cm-vsf-count')?.textContent).toBe('1 of 2');

    // 关闭面板、光标移到两处命中之间，再主动重开 → 应定位第 2 处（23..32）
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 18 } });
    openSearchPanel(view);
    await flushMicrotasks();
    expect(view.state.selection.main.from).toBe(23);
    expect(view.state.selection.main.to).toBe(32);
    expect(host.querySelector('.cm-vsf-count')?.textContent).toBe('2 of 2');
    expect(document.activeElement).toBe(host.querySelector('.cm-vsf-input[main-field="true"]'));

    // 恢复态重挂（shouldFocusOnMount=false）→ 不抢焦点、不改动用户原选区
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 3 } });
    allowFocus = false;
    openSearchPanel(view);
    await flushMicrotasks();
    expect(view.state.selection.main.from).toBe(3);
    expect(view.state.selection.main.to).toBe(3);
    expect(host.querySelector('.cm-vsf-count')?.textContent).toBe('2');

    // 主动重开后立即关闭（microtask 执行前销毁面板）→ 不改动光标、不抛错
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 2 } });
    allowFocus = true;
    openSearchPanel(view);
    closeSearchPanel(view);
    await flushMicrotasks();
    expect(view.state.selection.main.from).toBe(2);
    expect(view.state.selection.main.to).toBe(2);
  });
});
