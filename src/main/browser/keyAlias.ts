/**
 * keyAlias —— `press_key` 多键序列解析、常用键别名规范化与前置合法性校验（L0 纯叶子）。
 *
 * 独立实现，零触碰 `src/shared/sensitiveText.ts`，零 playwright / electron / fs 依赖：
 * - 支持常见别名（esc/return/del/bs/space/up/down/left/right/pgup/pgdn/ctrl/cmd/opt 等）；
 * - 支持组合键（`Control+a` / `ctrl+shift+k` / `Shift+Tab` / `ControlOrMeta+KeyA`）；
 * - 支持空格分隔多键序列（如 `"ArrowDown ArrowDown Enter"` / `"ctrl+a Backspace"`）；
 * - 非法键名前置拦截并产出结构化 `UNSUPPORTED_KEY_NAME` 错误信封（不调用 Playwright）。
 */

import { L } from "../i18n";
import { errorEnvelopeResult } from "./errorEnvelope";
import type { PageToolResult } from "./toolResult";

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "Control",
  control: "Control",
  shift: "Shift",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
  windows: "Meta",
  super: "Meta",
  controlormeta: "ControlOrMeta",
  cmdorctrl: "ControlOrMeta",
  ctrlorcmd: "ControlOrMeta",
  mod: "ControlOrMeta",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  // Navigation & editing
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  ret: "Enter",
  cr: "Enter",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  backspace: "Backspace",
  bs: "Backspace",
  back: "Backspace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  home: "Home",
  end: "End",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pgdown: "PageDown",
  pagedown: "PageDown",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  // Modifiers as standalone keys
  ctrl: "Control",
  control: "Control",
  controlleft: "ControlLeft",
  controlright: "ControlRight",
  shift: "Shift",
  shiftleft: "ShiftLeft",
  shiftright: "ShiftRight",
  alt: "Alt",
  opt: "Alt",
  option: "Alt",
  altleft: "AltLeft",
  altright: "AltRight",
  altgraph: "AltGraph",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
  super: "Meta",
  metaleft: "MetaLeft",
  metaright: "MetaRight",
  controlormeta: "ControlOrMeta",
  // Lock & system keys
  capslock: "CapsLock",
  numlock: "NumLock",
  scrolllock: "ScrollLock",
  pause: "Pause",
  printscreen: "PrintScreen",
  contextmenu: "ContextMenu",
  clear: "Clear",
  help: "Help",
  select: "Select",
  execute: "Execute",
  undo: "Undo",
  redo: "Redo",
  cut: "Cut",
  copy: "Copy",
  paste: "Paste",
  find: "Find",
  // Punctuation / physical code names
  backquote: "Backquote",
  minus: "Minus",
  equal: "Equal",
  backslash: "Backslash",
  bracketleft: "BracketLeft",
  bracketright: "BracketRight",
  semicolon: "Semicolon",
  quote: "Quote",
  comma: "Comma",
  period: "Period",
  slash: "Slash",
  intlbackslash: "IntlBackslash",
  plus: "+",
  // Numpad
  numpadenter: "NumpadEnter",
  numpadadd: "NumpadAdd",
  numpadsubtract: "NumpadSubtract",
  numpadmultiply: "NumpadMultiply",
  numpaddivide: "NumpadDivide",
  numpaddecimal: "NumpadDecimal",
  // Media keys
  mediaplaypause: "MediaPlayPause",
  mediastop: "MediaStop",
  mediatracknext: "MediaTrackNext",
  mediatrackprevious: "MediaTrackPrevious",
  audiovolumeup: "AudioVolumeUp",
  audiovolumedown: "AudioVolumeDown",
  audiovolumemute: "AudioVolumeMute",
};

const FUNCTION_KEY_RE = /^f([1-9]|1[0-9]|2[0-4])$/i;
const KEY_CODE_RE = /^Key([A-Z])$/;
const DIGIT_CODE_RE = /^Digit([0-9])$/;
const NUMPAD_DIGIT_RE = /^Numpad([0-9])$/;

function isSinglePrintableChar(token: string): boolean {
  const chars = Array.from(token);
  if (chars.length !== 1) return false;
  const code = chars[0]!.codePointAt(0) ?? 0;
  // ASCII printable (0x21..0x7E) or non-ASCII graphic character (reject C0/C1 control chars & whitespace)
  return (code >= 0x21 && code <= 0x7e) || (code >= 0xa1 && !/\s/u.test(chars[0]!));
}

/** 规范化单个非修饰键名；非法则返回 undefined。 */
export function normalizeSingleKey(raw: string): string | undefined {
  if (!raw) return undefined;
  if (raw === " ") return "Space";
  if (isSinglePrintableChar(raw)) return raw;
  const lower = raw.toLowerCase();
  const alias = KEY_ALIASES[lower];
  if (alias) return alias;
  const fMatch = FUNCTION_KEY_RE.exec(raw);
  if (fMatch) return `F${fMatch[1]}`;
  if (KEY_CODE_RE.test(raw) || DIGIT_CODE_RE.test(raw) || NUMPAD_DIGIT_RE.test(raw)) {
    return raw;
  }
  return undefined;
}

/** 规范化单个按键或组合键（如 `ctrl+shift+a` → `Control+Shift+a`，`Control++` → `Control++`）。 */
export function normalizeKeyChord(token: string): string | undefined {
  if (!token) return undefined;
  if (token === "+" || token === " ") return normalizeSingleKey(token);
  if (!token.includes("+")) {
    return normalizeSingleKey(token);
  }
  // 处理结尾为 `++` 的情况（如 `Control++` 表示 Control + "+"）
  const endsWithPlusKey = token.endsWith("++");
  const core = endsWithPlusKey ? token.slice(0, -2) : token;
  const parts = core.split("+");
  if (parts.some((p) => p.length === 0)) return undefined;

  const modParts = endsWithPlusKey ? parts : parts.slice(0, -1);
  const finalKeyRaw = endsWithPlusKey ? "+" : parts[parts.length - 1]!;
  if (modParts.length === 0) return undefined;

  const normalizedMods: string[] = [];
  const seenMods = new Set<string>();
  for (const mod of modParts) {
    const canon = MODIFIER_ALIASES[mod.toLowerCase()];
    if (!canon) return undefined;
    if (!seenMods.has(canon)) {
      seenMods.add(canon);
      normalizedMods.push(canon);
    }
  }
  const normalizedKey = normalizeSingleKey(finalKeyRaw);
  if (!normalizedKey) return undefined;
  return [...normalizedMods, normalizedKey].join("+");
}

export type KeyParseResult =
  | { readonly ok: true; readonly keys: readonly string[] }
  | {
      readonly ok: false;
      readonly errorCode: "UNSUPPORTED_KEY_NAME";
      readonly invalidToken: string;
      readonly error: string;
    };

/**
 * 解析 `press_key` 输入为标准 Playwright 键名序列：
 * - 单空格 `" "` 视为 `["Space"]`；
 * - 空格分隔多段视为顺序按键序列（如 `"ArrowDown ArrowDown Enter"` → `["ArrowDown", "ArrowDown", "Enter"]`）；
 * - 任一非法段即前置拒绝返回 `UNSUPPORTED_KEY_NAME`。
 */
export function parseKeySequence(rawKeys: string): KeyParseResult {
  if (typeof rawKeys !== "string" || rawKeys.length === 0) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_KEY_NAME",
      invalidToken: String(rawKeys ?? ""),
      error: `Unsupported keyboard input "${String(rawKeys ?? "")}": keys must be a non-empty key name or space-separated sequence`,
    };
  }
  if (rawKeys === " ") {
    return { ok: true, keys: ["Space"] };
  }
  const trimmed = rawKeys.trim();
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "UNSUPPORTED_KEY_NAME",
      invalidToken: rawKeys,
      error: `Unsupported keyboard input "${rawKeys}": use "Space" for spacebar`,
    };
  }
  const rawTokens = trimmed.split(/\s+/);
  const keys: string[] = [];
  for (const tok of rawTokens) {
    const normalized = normalizeKeyChord(tok);
    if (!normalized) {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_KEY_NAME",
        invalidToken: tok,
        error: L(
          `Unsupported keyboard input "${tok}"：不支持的键名或组合键（示例：Enter、Escape、Tab、Control+a、ArrowDown Enter）`,
          `Unsupported keyboard input "${tok}": invalid key name or modifier chord (examples: Enter, Escape, Tab, Control+a, ArrowDown Enter)`,
        ),
      };
    }
    keys.push(normalized);
  }
  return { ok: true, keys };
}

/** 构造前置按键校验失败的统一 ErrorEnvelope（category: "arg"，跳过盲挂 [env]）。 */
export function unsupportedKeyEnvelope(
  failure: Extract<KeyParseResult, { ok: false }>,
  pageId?: string,
): PageToolResult {
  return errorEnvelopeResult({
    errorCode: failure.errorCode,
    category: "arg",
    recoverable: true,
    error: failure.error,
    ...(pageId ? { pageId } : {}),
    extra: { invalidKey: failure.invalidToken },
    hint: L(
      "请使用合法键名（如 Enter / Escape / Tab / Space / ArrowDown / F5）或修饰组合（Control+a / Shift+Tab），多键可用空格分隔。",
      "Use a valid key name (e.g. Enter, Escape, Tab, Space, ArrowDown, F5), modifier chord (Control+a, Shift+Tab), or space-separated sequence.",
    ),
  });
}
