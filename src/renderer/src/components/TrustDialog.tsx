/**
 * TrustDialog — workspaceTrust 全局确认框：打开未信任的目录（项目/工作区）或启动自定义 ACP CLI 时
 * 弹出，确认后写信任记录并重试被拦截的动作。挂载在 App 根部，数据来自
 * trustStore.pendingTrust（createSession / sendPromptTo / startRace / forkToEngine 卡口设入）。
 * 引擎特定的后果文案经 trustConsequence<Engine> 文案键选取；自定义 ACP 额外展示实际执行命令与目录披露。
 *
 * 对话框外壳走 DialogFrame 统一契约：常挂载保证离场动画、Esc capture、
 * 焦点入框/归还、Enter 确认。
 */

import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';

import { CUSTOM_ACP_CHAT_ONLY_CWD, type CustomAcpTrustSummary } from '@shared/customAcp';
import { engineManifest, isCustomAcpEngine } from '@shared/engines';
import { useT, type MsgKey } from '../i18n';
import { useTrustStore } from '../store/trustStore';
import DialogFrame from './DialogFrame';
import { ENGINE_LABELS } from './EngineIcon';

export default function TrustDialog(): JSX.Element | null {
  const t = useT();
  const pending = useTrustStore((s) => s.pendingTrust);
  const confirmTrust = useTrustStore((s) => s.confirmTrust);
  const cancelTrust = useTrustStore((s) => s.cancelTrust);
  const consequenceKey = (pending ? engineManifest(pending.engine)?.trustConsequenceKey : undefined) as MsgKey | undefined;
  const isCustomAcp = Boolean(pending && isCustomAcpEngine(pending.engine));
  const [acpSummary, setAcpSummary] = useState<CustomAcpTrustSummary | null>(null);

  useEffect(() => {
    let active = true;
    if (!pending || !isCustomAcpEngine(pending.engine) || !pending.profileId) {
      setAcpSummary(null);
      return () => {
        active = false;
      };
    }
    void window.cyberslots
      .customAcpGetTrustSummary(pending.profileId, pending.cwd)
      .then((summary) => {
        if (active) setAcpSummary(summary);
      })
      .catch(() => {
        if (active) setAcpSummary(null);
      });
    return () => {
      active = false;
    };
  }, [pending?.requestId, pending?.engine, pending?.profileId, pending?.cwd]);

  const cwdText =
    pending && isCustomAcp && (!pending.cwd || pending.cwd === CUSTOM_ACP_CHAT_ONLY_CWD)
      ? t('customAcpTrustChatOnlyLabel')
      : (acpSummary?.cwdDisplay ?? pending?.cwd ?? '');

  return (
    <DialogFrame
      open={!!pending}
      onClose={cancelTrust}
      tier="critical"
      source="trust.confirm"
      seqKey={pending?.requestId}
      focusKey={pending?.requestId}
      closeOnBackdrop
      ariaLabel={t('trustDialogTitle')}
      onEnter={() => void confirmTrust()}
      className="w-[520px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      {pending && consequenceKey && (
        <>
          <div className="mb-3 flex items-center gap-2">
            <ShieldAlert size={17} className="shrink-0 text-warn" />
            <span className="text-sm font-semibold">{t('trustDialogTitle')}</span>
          </div>
          {isCustomAcp && acpSummary && (
            <div className="mb-2.5 space-y-1.5">
              <div className="text-[11.5px] font-medium text-ink-soft">
                {t('customAcpTrustCommandLabel')} · {acpSummary.label}
              </div>
              <div className="rounded-lg bg-bg-input px-3 py-2 font-mono text-[12px] text-ink break-all">
                {acpSummary.commandDisplay}
              </div>
            </div>
          )}
          <div className="rounded-lg bg-bg-input px-3 py-2 font-mono text-ui break-all">{cwdText}</div>
          <div className="mt-3 text-ui text-ink-soft">{t('trustDialogBody')}</div>
          <div className="mt-2 text-[11.5px] text-ink-faint">
            {(isCustomAcp && acpSummary?.label) || ENGINE_LABELS[pending.engine]} · {t(consequenceKey)}
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <button onClick={cancelTrust} className="rounded-full bg-bg-input px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
              {t('cancel')}
            </button>
            <button
              data-autofocus
              onClick={() => void confirmTrust()}
              className="rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
            >
              {t('trustConfirmBtn')}
            </button>
          </div>
        </>
      )}
    </DialogFrame>
  );
}
