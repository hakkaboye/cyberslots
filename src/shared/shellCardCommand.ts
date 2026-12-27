/**
 * shellCardCommand — 双端命令卡（桌面 / 手机 ShellCard）的纯视图模型。
 *
 * 独立薄模块（单向依赖 `ompTool` 与 `shellCommand`，避免在叶模块 `shellCommand.ts`
 * 中反向 import `ompTool.ts` 形成 D7 循环依赖）。
 */

import { resolveDirectToolLabel, type ToolTargetSource } from './ompTool';
import { stripExactLeadingCd } from './shellCommand';

export interface ShellCardCommandView {
  /** 完整原始命令行（含回执描述命令兜底）；剪贴板复制必须始终使用此值。 */
  rawCommand: string | undefined;
  /** 严格隐藏等价 `cd <cwd>` 前缀后的命令；`rawCommand === undefined` 时保持 `undefined`。 */
  hiddenCommand: string | undefined;
  /** 是否存在可隐藏的冗余 `cd <cwd>` 前缀（恒反映 stripped 语义，不受 `showRaw` 影响）。 */
  canHideCd: boolean;
  /** 展开区当前实际展示的命令。 */
  displayedCommand: string | undefined;
  /** 卡面标题（与 `ToolRow` 同用 `strict` 路径判定，`singleLine: false` 保留多行语义）。 */
  displayTitle: string;
}

export function resolveShellCardCommand(
  msg: ToolTargetSource,
  cmd: string | undefined,
  cwd: string | undefined,
  showRaw = false,
): ShellCardCommandView {
  const titleSource: ToolTargetSource =
    cmd !== undefined && msg.command === undefined && msg.content?.command === undefined
      ? { ...msg, command: cmd }
      : msg;
  const displayTitle =
    resolveDirectToolLabel(titleSource, 'Ran', 'execute', (msg.toolName ?? '').toLowerCase(), {
      cwd,
      singleLine: false,
      pathMode: 'strict',
    }).object ?? msg.title;

  if (cmd === undefined) {
    return {
      rawCommand: undefined,
      hiddenCommand: undefined,
      canHideCd: false,
      displayedCommand: undefined,
      displayTitle,
    };
  }

  const cleaned = cwd ? stripExactLeadingCd(cmd, cwd) : { command: cmd, stripped: false };
  return {
    rawCommand: cmd,
    hiddenCommand: cleaned.command,
    canHideCd: cleaned.stripped,
    displayedCommand: showRaw || !cleaned.stripped ? cmd : cleaned.command,
    displayTitle,
  };
}
