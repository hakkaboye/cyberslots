/**
 * TerminalPanel — 右侧 dock 内嵌终端（xterm.js + 主进程 node-pty 真 TTY）。
 *
 * 按终端 tab id 建 / 复用后端 PTY（cwd = 选定的工作区根目录）；支持多实例，
 * 非活动 tab 用 hidden 隐藏（xterm 实例保活，切回时滚动缓冲不丢）。
 * 尺寸自适应精准扣除父容器 padding 与滚动条安全间隙（防最右侧文字与垂直滚动条重叠），
 * 并把尺寸同步给 PTY。标题与关闭按钮由 RightDock 的统一 tab 栏接管，本组件只渲染终端本体。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { MessageSquarePlus } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';

import {
  TERMINAL_MINIMUM_CONTRAST_RATIO,
  buildTerminalTheme,
  colorSchemeFromMode,
  colorSchemeReportSeq,
  decrpm2031ReplySeq,
  disposeXtermSafely,
  formatTerminalErrorLine,
  type TerminalColorScheme,
  type TerminalTheme,
} from '@shared/terminalTheme';
import { rlog } from '../log/logger';
import { useChatStore } from '../store/chatStore';
import {
  getTerminalColorSchemeMemory,
  getTerminalScrollMemory,
  setTerminalColorSchemeMemory,
  setTerminalScrollMemory,
} from '../store/rightPanelMemoryStore';
import { useT } from '../i18n';
import { copyText, readClipboardText } from '../lib/clipboard';
import { isExpandLinkModifiers } from '../shortcuts';
import { TerminalLinkProvider } from './terminalLinks';
import { dockWidthTransitionClass } from './rightDockWidth';
import { createTerminalWebglController, type TerminalWebglController } from './terminalWebgl';

/** 选区浮动按钮的定位快照（相对根容器）。 */
interface SelBtnState {
  top: number;
  left: number;
  lines: number;
}

/**
 * 滚动条与文字右缘安全间隙（px）：
 * xterm 的 .xterm-viewport 滚动条浮在容器右边缘（样式定义宽 4px，交互热区约 8px）。
 * 官方 FitAddon 未扣除宿主容器 padding 且未预留滚动条槽位，导致最右列文字（尤其全角中文字符）
 * 与垂直滚动条像素重合。
 * 预留 14px 安全余量（约等于 1 个全角字符或 1.5~2 个半角字符宽 + 滚动条宽度），
 * 确保终端内容在右侧滚动条出现时依然留有舒适呼吸间距，绝不压字。
 */
export const TERMINAL_SCROLLBAR_GUTTER = 14;

/** 从 xterm 内部渲染尺寸读单元格 CSS 像素（canvas 兜底，避免内部字段漂移时崩）。 */
export function readCellSize(term: Terminal): { w: number; h: number } | null {
  const el = term.element;
  if (!el) return null;
  const core = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number; height?: number } } } } } })._core;
  const cell = core?._renderService?.dimensions?.css?.cell;
  if (cell?.width && cell?.height) return { w: cell.width, h: cell.height };
  const canvas = el.querySelector<HTMLElement>('.xterm-screen canvas');
  if (canvas && term.cols > 0 && term.rows > 0) {
    const r = canvas.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { w: r.width / term.cols, h: r.height / term.rows };
  }
  return null;
}

/** 计算适配容器尺寸的终端行列数（精准扣除父容器 padding 与滚动条安全间隙）。 */
export function calculateTerminalDimensions(
  term: Terminal,
  host: HTMLElement,
  scrollbarGutter = TERMINAL_SCROLLBAR_GUTTER,
): { cols: number; rows: number } | null {
  const el = term.element;
  if (!el || !host) return null;
  const cell = readCellSize(term);
  if (!cell || cell.w <= 0 || cell.h <= 0) return null;

  const style = window.getComputedStyle(host);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;

  const rect = host.getBoundingClientRect();
  const rawW = rect.width > 0 ? rect.width : host.clientWidth;
  const rawH = rect.height > 0 ? rect.height : host.clientHeight;

  // 宿主提供给终端内容区的物理可用宽高
  const availW = Math.max(0, rawW - padLeft - padRight);
  const availH = Math.max(0, rawH - padTop - padBottom);
  if (availW <= 0 || availH <= 0) return null;

  // 扣除滚动条安全间距，杜绝文字右缘与滚动条发生像素级重叠
  const contentW = Math.max(0, availW - scrollbarGutter);

  const cols = Math.max(2, Math.floor(contentW / cell.w));
  const rows = Math.max(1, Math.floor(availH / cell.h));

  return { cols, rows };
}

/** 调整终端尺寸（尺寸有变时清屏重排并同步至终端）。 */
export function fitTerminal(
  term: Terminal,
  host: HTMLElement,
  scrollbarGutter = TERMINAL_SCROLLBAR_GUTTER,
): { cols: number; rows: number } | null {
  const dims = calculateTerminalDimensions(term, host, scrollbarGutter);
  if (!dims) return null;

  if (term.cols !== dims.cols || term.rows !== dims.rows) {
    const core = (term as unknown as { _core?: { _renderService?: { clear?: () => void } } })._core;
    core?._renderService?.clear?.();
    term.resize(dims.cols, dims.rows);
  }
  return dims;
}

/** 与应用配色对齐的终端主题（读 CSS 变量并委托共享模块生成明暗配套配色）。 */
function readTheme(): TerminalTheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string): string => cs.getPropertyValue(name).trim();
  const scheme = colorSchemeFromMode(document.documentElement.dataset.mode);
  return buildTerminalTheme(
    {
      background: v('--bg-input'),
      foreground: v('--ink'),
      cursor: v('--accent'),
      selectionBackground: v('--bg-active'),
    },
    scheme,
  );
}

function applyTerminalScrollMemory(term: Terminal, sessionId: string, termId: string): void {
  const saved = getTerminalScrollMemory(sessionId, termId);
  if (!saved) return;
  if (saved.atBottom) {
    term.scrollToBottom();
  } else {
    const target = Math.max(0, term.buffer.active.baseY - saved.offsetFromBottomRows);
    term.scrollToLine(target);
  }
}

export default function TerminalPanel({
  termId,
  cwd,
  width,
  resizing = false,
  hidden,
  sessionId,
}: {
  termId: string;
  cwd: string;
  width: number;
  resizing?: boolean;
  hidden: boolean;
  sessionId: string;
}): JSX.Element {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const webglCtrlRef = useRef<{ ctrl: TerminalWebglController; termId: string; cwd: string } | null>(null);
  const scrollReadyRef = useRef(false);
  // hidden 是切换 tab 的瞬时态，effect 里读最新值需走 ref。
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const [selBtn, setSelBtn] = useState<SelBtnState | null>(null);
  const addSelection = useChatStore((s) => s.addSelection);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      minimumContrastRatio: TERMINAL_MINIMUM_CONTRAST_RATIO,
      theme: readTheme(),
      // 回滚行数上限：xterm 无「无限」模式，超限行会被丢弃（往上滚不到真正的
      // 开头）。内存代价 ≈ 行数 × 列数 × 8B（BufferLine 按整列宽分配），
      // dock 终端较窄（~50-120 列），5 万行约 20-48MB/实例，可接受。
      scrollback: 50000,
    });
    // URL 可点击：hover 下划线高亮。
    // - 普通点击 / Ctrl+点击：window.open → 主进程拦截 → 系统浏览器；
    // - Alt+点击：内置浏览器面板打开；
    // - Ctrl+Shift+点击：内置浏览器打开，并同时进入「放大」模式（dockFocus）。
    // 只放行 http/https，与主进程外链规则一致。
    // 支持视觉折行与硬换行断行的 URL（见 terminalLinks.ts）
    term.registerLinkProvider(
      new TerminalLinkProvider(term, (e, uri) => {
        if (!/^https?:\/\//i.test(uri)) return;
        if (isExpandLinkModifiers(e)) {
          void useChatStore.getState().webOpenInPanel(sessionId, uri, true).catch(() => undefined);
          return;
        }
        if (e.altKey && !e.ctrlKey && !e.metaKey) {
          void useChatStore.getState().webOpenInPanel(sessionId, uri).catch(() => undefined);
          return;
        }
        window.open(uri, '_blank', 'noopener');
      }),
    );
    term.open(host);
    termRef.current = term;

    /** 选区存在且终点可见时，把「添加到对话」按钮钉到选区末端右下角。 */
    const updateSelBtn = (): void => {
      const root = rootRef.current;
      if (!root || hiddenRef.current) {
        setSelBtn(null);
        return;
      }
      const text = term.getSelection();
      const range = term.getSelectionPosition();
      if (!text || !range) {
        setSelBtn(null);
        return;
      }
      const cell = readCellSize(term);
      if (!cell) {
        setSelBtn(null);
        return;
      }
      // getSelectionPosition 实际返回 0-based buffer 坐标（end.x 为排他列），
      // 类型注释里的 1-based 与实现不符 —— 这里按实现算。
      let endRow = range.end.y - term.buffer.active.viewportY;
      let endCol = range.end.x;
      // 整行选到下一行行首（end.x === 0）时，钉到上一行末尾更贴内容。
      if (endCol === 0 && endRow > 0) {
        endRow -= 1;
        endCol = term.cols;
      }
      if (endRow < 0 || endRow >= term.rows) {
        setSelBtn(null);
        return;
      }
      const el = term.element;
      if (!el) {
        setSelBtn(null);
        return;
      }
      const termRect = el.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n').length || 1;
      setSelBtn({
        top: Math.max(0, Math.min(termRect.top - rootRect.top + (endRow + 1) * cell.h + 6, rootRect.height - 30)),
        left: Math.max(8, Math.min(termRect.left - rootRect.left + endCol * cell.w, rootRect.width - 150)),
        lines,
      });
    };

    const saveScrollMemory = (): void => {
      if (!scrollReadyRef.current || hiddenRef.current) return;
      const buf = term.buffer.active;
      const offset = Math.max(0, buf.baseY - buf.viewportY);
      setTerminalScrollMemory(sessionIdRef.current, termId, {
        atBottom: offset === 0,
        offsetFromBottomRows: offset,
      });
    };

    // 选区变化/滚动/尺寸变化都会让按钮位置失效，统一重算；滚动同时记入纯内存 Tier A。
    const offSel = term.onSelectionChange(updateSelBtn);
    const offScroll = term.onScroll(() => {
      updateSelBtn();
      saveScrollMemory();
    });
    const offResize = term.onResize(updateSelBtn);

    // Ctrl+C（有选区时复制而非发 ^C）；Ctrl+Shift+C 恒为复制。复制后保留选区，
    // 用户仍可继续点「添加到对话」。
    const copySelection = (): void => {
      const text = term.getSelection();
      if (!text) return;
      // 终端内的复制/粘贴无菜单反馈位，保持静默；失败不抛即可。
      void copyText(text);
    };
    const pasteClipboard = (): void => {
      void readClipboardText().then((text) => {
        if (alive && text) term.paste(text);
      });
    };
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const key = e.key.toLowerCase();
      // Ctrl+Shift+V → 粘贴（对称 Ctrl+Shift+C 复制）。
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && key === 'v') {
        pasteClipboard();
        return false;
      }
      // Ctrl+C / Ctrl+Shift+C → 复制（有选区时拦截，无选区放行 ^C 给 shell）。
      const isC = key === 'c';
      if (!e.ctrlKey || e.altKey || e.metaKey || !isC) return true;
      if (e.shiftKey) {
        if (term.hasSelection()) copySelection();
        return false;
      }
      if (term.hasSelection()) {
        copySelection();
        return false;
      }
      return true; // 无选区时放行 ^C 给 shell
    });

    // 右键粘贴：与 Windows Terminal / VS Code 终端行为一致 ——
    // 有选区时右键复制并清选区，无选区时右键粘贴剪贴板。
    const onContextMenu = (e: MouseEvent): void => {
      e.preventDefault();
      if (term.hasSelection()) {
        copySelection();
        term.clearSelection();
      } else {
        pasteClipboard();
      }
    };
    const termEl = term.element;
    termEl?.addEventListener('contextmenu', onContextMenu);

    // 后端 PTY：先订阅输出流再 create —— create 返回回放缓存（原始输出截尾），
    // HMR/切会话重挂载时 xterm 缓冲清零、靠它重建滚动历史；订阅在前的窗口期内
    // 到达的新输出先压入 pending，回放写完再按序补写，避免新旧顺序颠倒。
    let alive = true;
    let replayed = false;
    let replaying = false;
    let createFailed = false;
    let lastSentCols = 0;
    let lastSentRows = 0;
    let syncSize = (): void => {};
    // DEC Mode 2031 / DSR 996 状态（@xterm/xterm@5.5.0 原生未实现，补齐后 omp 等 TUI 可随主题热切）；
    // 跨重挂载保存在 Tier A rightPanelMemoryStore，解决卸载期切主题与 4MB replay 截尾失同步。
    const savedSchemeMem = getTerminalColorSchemeMemory(sessionIdRef.current, termId);
    let mode2031 = savedSchemeMem?.cwd === cwd ? savedSchemeMem.mode2031 : false;
    let lastReportedScheme: TerminalColorScheme | null =
      savedSchemeMem?.cwd === cwd ? savedSchemeMem.lastReportedScheme : null;
    const currentScheme = (): TerminalColorScheme =>
      colorSchemeFromMode(document.documentElement.dataset.mode);
    let replayStartScheme: TerminalColorScheme = currentScheme();
    const persistColorScheme = (): void => {
      if (!alive || replaying || createFailed) return;
      setTerminalColorSchemeMemory(sessionIdRef.current, termId, {
        cwd,
        mode2031,
        lastReportedScheme,
      });
    };
    const hasStandaloneParam = (params: (number | number[])[], target: number): boolean =>
      params.some((p, i) => p === target && !Array.isArray(params[i + 1]));
    const sendPtyInput = (data: string): void => {
      if (!alive || createFailed) return;
      void window.cyberslots.terminalInput(termId, data).catch((err) => {
        if (!alive) return;
        rlog.warn('terminal', 'terminal input failed', {
          termId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };
    const pending: string[] = [];
    const offData = window.cyberslots.onTerminalData((payload) => {
      if (!alive || payload.id !== termId || createFailed) return;
      if (replayed) term.write(payload.data);
      else pending.push(payload.data);
    });
    const parserDisposables: Array<{ dispose: () => void }> = [];
    if (term.parser) {
      // 窥探 OSC 10 堆叠查询（OSC 10;fg;? 中 slot 1 为背景查询），闭环启动竞态。
      parserDisposables.push(
        term.parser.registerOscHandler(10, (data) => {
          if (!replaying && data.split(';')[1] === '?') {
            lastReportedScheme = currentScheme();
            if (mode2031) persistColorScheme();
          }
          return false;
        }),
      );
      // OSC 11（slot 0 为背景）：回放期抑制纯查询以免向存活 PTY 注入脏应答；实时查询仅记背景色。
      parserDisposables.push(
        term.parser.registerOscHandler(11, (data) => {
          const slots = data.split(';');
          if (slots[0] === '?') {
            if (replaying && slots.length === 1) return true;
            if (!replaying) {
              lastReportedScheme = currentScheme();
              if (mode2031) persistColorScheme();
            }
          }
          return false;
        }),
      );
      // DECRQM: CSI ? 2031 $ p → 回报 2031 可设置（已开启回报 1$y，未开启回报 2$y）。
      parserDisposables.push(
        term.parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, (params) => {
          if (params.length !== 1 || params[0] !== 2031) return false;
          if (!replaying) sendPtyInput(decrpm2031ReplySeq(mode2031));
          return true;
        }),
      );
      // DECSET: CSI ? 2031 h（兼容多参数序列，多参返回 false 透传；排除 2031:0 子参数误匹配）。
      parserDisposables.push(
        term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
          if (!hasStandaloneParam(params, 2031)) return false;
          mode2031 = true;
          const cur = currentScheme();
          if (replaying) {
            // 回放期保留已记忆的 lastReportedScheme；若无记忆则锚定回放开始时的配色以捕获回放期热切。
            if (lastReportedScheme === null) lastReportedScheme = replayStartScheme;
          } else {
            if (lastReportedScheme !== null && lastReportedScheme !== cur) {
              sendPtyInput(colorSchemeReportSeq(cur));
            }
            lastReportedScheme = cur;
            persistColorScheme();
          }
          return params.length === 1;
        }),
      );
      // DECRST: CSI ? 2031 l。
      parserDisposables.push(
        term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
          if (!hasStandaloneParam(params, 2031)) return false;
          mode2031 = false;
          lastReportedScheme = null;
          persistColorScheme();
          return params.length === 1;
        }),
      );
      // DSR 996: CSI ? 996 n → CSI ? 997 ; 1|2 n。
      parserDisposables.push(
        term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
          if (params.length !== 1 || params[0] !== 996) return false;
          if (!replaying) {
            const cur = currentScheme();
            lastReportedScheme = cur;
            sendPtyInput(colorSchemeReportSeq(cur));
            if (mode2031) persistColorScheme();
          }
          return true;
        }),
      );
      // RIS (ESC c) / DECSTR (CSI ! p) 复位时同步清掉 Mode 2031 状态。
      parserDisposables.push(
        term.parser.registerEscHandler({ final: 'c' }, () => {
          mode2031 = false;
          lastReportedScheme = null;
          persistColorScheme();
          return false;
        }),
      );
      parserDisposables.push(
        term.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
          mode2031 = false;
          lastReportedScheme = null;
          persistColorScheme();
          return false;
        }),
      );
    }
    const flushAfterReplay = (): void => {
      if (!alive) return;
      replaying = false;
      // 回放结束（且冲刷 pending 前）补查主题差异：覆盖卸载期切主题、4MB 截尾与回放期切主题。
      const cur = currentScheme();
      if (mode2031 && lastReportedScheme !== null && cur !== lastReportedScheme) {
        lastReportedScheme = cur;
        sendPtyInput(colorSchemeReportSeq(cur));
      }
      persistColorScheme();
      for (const d of pending) term.write(d);
      pending.length = 0;
      replayed = true;
      // macOS 下 terminalCreate 会 await login shell env，早先发出的 terminalResize
      // 可能因 PTY 尚未建立被主进程静默丢弃；建档完成后清去重缓存并补同步一次。
      lastSentCols = 0;
      lastSentRows = 0;
      if (!hiddenRef.current) syncSize();
      term.write('', () => {
        if (!alive) return;
        applyTerminalScrollMemory(term, sessionIdRef.current, termId);
        scrollReadyRef.current = true;
      });
    };
    void window.cyberslots
      .terminalCreate(termId, cwd, sessionId)
      .then((replay) => {
        if (!alive) return;
        if (replay) {
          replayStartScheme = currentScheme();
          replaying = true;
          term.write(replay, flushAfterReplay);
        } else {
          flushAfterReplay();
        }
      })
      .catch((err) => {
        if (!alive) return;
        createFailed = true;
        replaying = false;
        pending.length = 0;
        const message = err instanceof Error ? err.message : String(err);
        rlog.warn('terminal', 'terminal create failed', { termId, error: message });
        // 隔离模式（Harness）下不往缓冲写入红字以免干扰渲染断言；真实 PTY 失败给予可见提示。
        if (!message.includes('[CS_HARNESS_DENIED]')) {
          term.write(formatTerminalErrorLine(message));
        }
      });
    const inputDisp = term.onData(sendPtyInput);

    // 尺寸同步：初次 + 面板 resize / hidden→显示 → fitTerminal → 通知 PTY resize。
    // 仅在可见、拟合有效且行列变化时发送 IPC，避免挂载/RO/字体就绪及隐藏态重复下发 resize。
    syncSize = (): void => {
      let dims: { cols: number; rows: number } | null = null;
      try {
        dims = fitTerminal(term, host);
      } catch {
        /* host 尚未布局 */
      }
      if (
        !hiddenRef.current &&
        !createFailed &&
        dims &&
        term.cols >= 1 &&
        term.rows >= 1 &&
        (term.cols !== lastSentCols || term.rows !== lastSentRows)
      ) {
        const sentCols = term.cols;
        const sentRows = term.rows;
        lastSentCols = sentCols;
        lastSentRows = sentRows;
        void window.cyberslots.terminalResize(termId, sentCols, sentRows).catch((err) => {
          if (!alive) return;
          const errorMsg = err instanceof Error ? err.message : String(err);
          rlog.warn('terminal', 'terminal resize failed', {
            termId,
            error: errorMsg,
          });
          // 瞬态 IPC 失败回滚去重缓存以允许后续重试；Harness 拒绝/createFailed 不回滚避免刷日志。
          if (!createFailed && !errorMsg.includes('[CS_HARNESS_DENIED]') && lastSentCols === sentCols && lastSentRows === sentRows) {
            lastSentCols = 0;
            lastSentRows = 0;
          }
        });
      }
      // fit 后单元格尺寸可能变化，重新钉按钮位置。
      updateSelBtn();
    };
    // 桌面端 WebGL2 懒加载保活（消除 DOM 渲染器框线 Span 漏检与 SGR 7 反显缺陷）；
    // 必须在 updateSelBtn 声明之后构造，避免 syncSize 回调 TDZ。
    const webglCtrl = createTerminalWebglController({
      termId,
      term,
      isHidden: () => hiddenRef.current,
      onAfterRendererSwitch: syncSize,
    });
    webglCtrlRef.current = { ctrl: webglCtrl, termId, cwd };
    // 初始可见时先附着 WebGL（内部已触发一次 syncSize，避免挂载期双 fit/resize）。
    if (!webglCtrl.attachIfVisible()) syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(host);
    // 字体异步加载就绪后重测字符尺寸并清图集，避免初始尺寸与字形图集停留兜底字体。
    void document.fonts?.ready?.then(() => {
      if (!alive) return;
      (
        term as unknown as { _core?: { _charSizeService?: { measure?: () => void } } }
      )._core?._charSizeService?.measure?.();
      term.clearTextureAtlas?.();
      if (!hiddenRef.current) syncSize();
    });
    // 仅当前可见且焦点不在文本输入框内时自动聚焦终端，防止后台 tab 预挂载或回退抢走输入焦点。
    if (!hiddenRef.current) {
      const active = document.activeElement;
      const inEditable =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable);
      if (!inEditable) term.focus();
    }

    // 运行时切明暗模式 → 重读主题（含 ANSI 调色板），并在开启 DEC Mode 2031 时
    // 主动向 PTY 发送 CSI ?997;1|2n，令 omp 等支持动态配色的 TUI 实时重绘（无需切对话）。
    const mo = new MutationObserver(() => {
      if (!alive) return;
      term.options.theme = readTheme();
      const nextScheme = currentScheme();
      if (mode2031 && !replaying && nextScheme !== lastReportedScheme) {
        lastReportedScheme = nextScheme;
        persistColorScheme();
        sendPtyInput(colorSchemeReportSeq(nextScheme));
      }
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });

    return () => {
      saveScrollMemory();
      scrollReadyRef.current = false;
      alive = false;
      ro.disconnect();
      mo.disconnect();
      offSel.dispose();
      offScroll.dispose();
      offResize.dispose();
      offData();
      inputDisp.dispose();
      for (const d of parserDisposables) d.dispose();
      termEl?.removeEventListener('contextmenu', onContextMenu);
      // 严格先释放 WebGL 再安全销毁 xterm，规避 _core 先销毁与 Viewport 延迟回调 TypeError。
      webglCtrl.dispose();
      webglCtrlRef.current = null;
      termRef.current = null;
      disposeXtermSafely(term);
      // 后端 shell 保留（不 dispose）—— 关 tab 时由 store.removeTerminal 收尾。
    };
  }, [termId, cwd]);

  // 首次可见（或 LRU 驱逐/contextLoss 恢复）在浏览器绘制与 ResizeObserver 之前同步挂载 WebGL，
  // 热 tab 切回时仅 O(1) 刷新 LRU；绑定 (termId, cwd) 防止同帧切换实例时误挂载到即将销毁对象。
  useLayoutEffect(() => {
    if (hidden) return;
    const entry = webglCtrlRef.current;
    if (!entry || entry.termId !== termId || entry.cwd !== cwd) return;
    entry.ctrl.attachIfVisible();
  }, [hidden, termId, cwd]);

  // 切回终端 tab（hidden false）后恢复已记忆的滚屏高度（display:none 切回可能重置 viewportY）。
  useEffect(() => {
    if (hidden) return;
    const term = termRef.current;
    if (!term || !scrollReadyRef.current) return;
    const raf = requestAnimationFrame(() => {
      if (termRef.current === term) applyTerminalScrollMemory(term, sessionId, termId);
    });
    return () => cancelAnimationFrame(raf);
  }, [hidden, sessionId, termId]);

  // hidden 时保持挂载（xterm 缓冲保活），显示时 ResizeObserver 触发重排。
  // 宽度由 RightDock 统一管理（dock 左缘把手拖拽）。
  const addToChat = (): void => {
    if (!selBtn) return;
    const text = termRef.current?.getSelection();
    if (!text) return;
    addSelection(sessionId, {
      id: crypto.randomUUID(),
      termId,
      cwd,
      fileName: cwd.split(/[\\/]/).filter(Boolean).pop() ?? termId,
      text,
    });
    // 与文件预览一致：投递后清掉选区，按钮收起。
    termRef.current?.clearSelection();
    setSelBtn(null);
  };

  const widthTransition = dockWidthTransitionClass(resizing);

  return (
    // hidden↔visible 切换时 panel-in 重播：每次唤起终端 tab 都有滑入动画
    // （display:none→flex 会重新触发 animation）。
    <div
      ref={rootRef}
      data-testid="terminal-panel"
      className={`${hidden ? 'hidden' : `panel-in flex${widthTransition ? ` ${widthTransition}` : ''}`} relative min-h-0 shrink-0 flex-col bg-bg-input`}
      style={{ width }}
    >
      {/* xterm 挂载点：左留 10px 给终端字符呼吸感，右留 2px 靠边对齐滚动条，背景由主题变量驱动 */}
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden pl-2.5 pr-0.5 py-1.5" />
      {selBtn && (
        <button
          style={{ top: selBtn.top, left: selBtn.left }}
          // mousedown 阻止默认：保住 xterm 选区，click 才能拿到完整快照。
          onMouseDown={(e) => e.preventDefault()}
          onClick={addToChat}
          className="absolute z-20 flex animate-[sel-pop_.14s_ease-out] items-center gap-1.5 rounded-full bg-accent py-1 pl-2.5 pr-1.5 text-[11px] font-medium text-white shadow-lg shadow-accent/25 transition hover:brightness-110 active:scale-95"
        >
          <MessageSquarePlus size={12} />
          {t('addToChat')}
          {/* 选区行数徽标 — 投递前就能确认范围 */}
          <span className="rounded-full bg-white/20 px-1.5 font-mono text-[10px] leading-4 tabular-nums">{t('selLineCount', { n: selBtn.lines })}</span>
        </button>
      )}
    </div>
  );
}
