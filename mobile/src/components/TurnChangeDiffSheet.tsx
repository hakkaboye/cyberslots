/**
 * TurnChangeDiffSheet — 移动端「本轮文件变更」只读快照 diff 半屏抽屉。
 *
 * 独立 `<Sheet dock portal>` + `useBackIntercept` 返回栈（与 `TurnOutlineSheet` 同范式），
 * 提升至 `SessionPage` 挂载，彻底避开 `WorkspaceFilesSheet` 对累计变更清单的自动关闭逻辑。
 */

import { useRef } from 'react';
import { X } from 'lucide-react';

import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { Sheet } from './Sheet';
import { ChangeDiffView } from './workspace/ChangeDiffView';

export function TurnChangeDiffSheet({
  sessionId,
  target,
  onClose,
}: {
  sessionId: string;
  target: { messageId: string; path: string } | null;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const open = target !== null;
  const retainedRef = useRef<{ sessionId: string; target: { messageId: string; path: string } } | null>(null);
  if (target) {
    retainedRef.current = { sessionId, target };
  } else if (retainedRef.current && retainedRef.current.sessionId !== sessionId) {
    retainedRef.current = null;
  }
  const displayTarget =
    target ?? (retainedRef.current?.sessionId === sessionId ? retainedRef.current.target : null);
  useBackIntercept(open, onClose, { modal: 'turn-diff' });

  return (
    <Sheet
      open={open}
      onClose={onClose}
      dock
      portal
      cardClassName="bg-bg text-ink flex h-[82vh] flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-1 pt-3">
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-tight text-ink">
          {t('turnChangesTitle')}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-active"
        >
          <X size={16} />
        </button>
      </div>
      {displayTarget && (
        <div className="min-h-0 flex-1">
          <ChangeDiffView
            sessionId={sessionId}
            path={displayTarget.path}
            turnMessageId={displayTarget.messageId}
            refreshKey={displayTarget.messageId}
          />
        </div>
      )}
    </Sheet>
  );
}
