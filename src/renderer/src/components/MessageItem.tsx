/**
 * MessageItem — renders each UnifiedMessage kind in the conversation
 * stream, codex-desktop style: right-aligned gray user bubbles, clean
 * left-aligned AI markdown, compact tool rows, collapsible thinking,
 * and a per-answer stats footer (上行/缓存/下行/tts/用时/费用).
 */

import { memo, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';

import { isCompactionNotice } from '@shared/compaction';
import {
  extractFallbackSessionLinkReturn,
  parseSessionLinkReturnEnvelope,
} from '@shared/sessionLinkReturn';
import { assertNever, toolPresentationOf } from '@shared/toolPresentation';
import { isSidecarBlobRef, type SidecarBlobRef, type TurnUsageCost, type UnifiedMessage } from '@shared/types';
import type { MessageBodyPayload } from '@shared/messagePage';
import type { TurnMetrics } from '@shared/usageSummary';
import { useT } from '../i18n';
import { CompactionCard } from './CompactionCard';
import { FileTypeIcon } from './FileTypeIcon';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { ReviewCard } from './ReviewCard';
import { RowIconSlot } from './RowIconSlot';
import { SkillProposalCard } from './SkillProposalCard';
import { SystemMessageItem } from './SystemMessageItem';
import { TaskCard } from './TaskCard';
import { WorkflowCard } from './WorkflowCard';
import { Collapsible } from './stream/leaves/Collapsible';
import { EditCard } from './stream/leaves/EditCard';
import { ErrorCard } from './stream/leaves/ErrorCard';
import { MdCode } from './stream/leaves/MdCode';
import { MonitorCard } from './stream/leaves/MonitorCard';
import { PlanDocCard } from './stream/leaves/PlanDocCard';
import { RaceResultDivider } from './stream/leaves/RaceResultDivider';
import { DecisionRecord, QuestionRecord, TodoCard } from './stream/leaves/RecordCards';
import { ShellCard } from './stream/leaves/ShellCard';
import { SnapshotRun } from './stream/leaves/SnapshotRun';
import { ThinkingBlock } from './stream/leaves/ThinkingBlock';
import { ToolLine } from './stream/leaves/ToolLine';
import { TurnStats } from './stream/leaves/TurnStats';
import { UserBubble, buildQuestionCopyHtml, canUndoMessage } from './stream/leaves/UserBubble';

/** 图标映射已整体外移到叶子模块（契约 448/452，`UserDocumentChips` 共用同一真源）；
 *  这里保留 re-export 维持既有公开面（`race/RaceSetup` 仍从本模块取）。 */
export { FileTypeIcon };

/** 桌面流叶子已搬到 `./stream/leaves/*`（设计 R15：破 `MessageItem ↔ SubagentTranscript`
 *  的 ESM 环）。本模块保留同名 re-export 维持既有公开面 —— `MessageList`、`WorkflowRail`
 *  与既有单测仍从这里取；本地调用点直接用上面的同一批导入。单实现，无第二份定义
 *  （契约 202「禁止半迁移」）。 */
export { Collapsible, ShellCard, SnapshotRun, ThinkingBlock, ToolLine };

/** `MdCode` / `UserBubble` 及其复制、回退纯函数已搬到 `./stream/leaves/*`（R18：
 *  彻底破 `MessageItem ↔ SubagentTranscript` 环）。同名 re-export 维持既有公开面：
 *  `SubagentTranscript` 已直接走叶子；`MessageItem.copyHtml/copyQuestion/canUndo`
 *  单测仍从本模块取。 */
export { MdCode, UserBubble, buildQuestionCopyHtml, canUndoMessage };

export { RowIconSlot };

/** 动态工作流聚合卡已整体搬到 `./WorkflowCard`（设计 R16 / B9*）。本模块保留同名
 *  re-export 维持既有公开面：`WorkflowRail`、`MessageList` 与既有单测仍从这里取
 *  （契约 202「禁止半迁移」—— 单实现，无第二份定义）。 */
export { WorkflowCard };

type SessionMdOverrides = {
  code: NonNullable<ComponentProps<typeof MdRender>['code']>;
  a: NonNullable<ComponentProps<typeof MdRender>['a']>;
};

const SESSION_MD_OVERRIDES_MAX = 128;
const sessionMdOverridesCache = new Map<string, SessionMdOverrides>();

/** 按 sessionId 缓存稳定的 code/a 渲染器引用，杜绝流式 60Hz 更新时行内代码/代码块/链接整批卸载重建。 */
function getSessionMdOverrides(sessionId: string): SessionMdOverrides {
  const hit = sessionMdOverridesCache.get(sessionId);
  if (hit) {
    sessionMdOverridesCache.delete(sessionId);
    sessionMdOverridesCache.set(sessionId, hit);
    return hit;
  }
  const created: SessionMdOverrides = {
    code: (props) => <MdCode {...props} sessionId={sessionId} />,
    a: (props) => <MdLink {...props} sessionId={sessionId} />,
  };
  if (sessionMdOverridesCache.size >= SESSION_MD_OVERRIDES_MAX) {
    const oldest = sessionMdOverridesCache.keys().next().value;
    if (oldest !== undefined) sessionMdOverridesCache.delete(oldest);
  }
  sessionMdOverridesCache.set(sessionId, created);
  return created;
}

function MessageItem({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
  promptMessageId,
  historicalPreSwitch,
}: {
  msg: UnifiedMessage;
  sessionId: string;
  conclusionText?: string;
  /** 该 turn_end 统计行的估算费用（未匹配费率/不可计算时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 该 turn_end 的单回合过程指标（@shared/usageSummary.summarizeTurnMetrics 产出）。 */
  turnMetrics?: TurnMetrics;
  /** 主会话 work 模式下该 turn_end 对应的首个用户提问 ID。 */
  promptMessageId?: string;
  historicalPreSwitch?: boolean;
}): JSX.Element | null {
  switch (msg.kind) {
    case 'user': {
      // 赛马结果汇报：渲染为轻量里程碑分割线，而非普通用户气泡或厚重大卡片。
      if (msg.raceResult) {
        if (isSidecarBlobRef(msg.bodyRef)) {
          return (
            <DeferredMessageBodySlot
              sessionId={sessionId}
              messageId={msg.id}
              msgRef={msg}
              bodyRef={msg.bodyRef}
              preview={<RaceResultDivider msg={msg} />}
            >
              {(body) => (
                <RaceResultDivider
                  msg={{
                    ...msg,
                    text: body.text ?? msg.text,
                    ...(body.raceResult ? { raceResult: body.raceResult } : {}),
                    bodyRef: undefined,
                  }}
                />
              )}
            </DeferredMessageBodySlot>
          );
        }
        return <RaceResultDivider msg={msg} />;
      }
      const strictReturn = parseSessionLinkReturnEnvelope(msg.text);
      const parsedReturn = strictReturn ?? extractFallbackSessionLinkReturn(msg.text);
      if (parsedReturn) {
        const isFallback = !strictReturn;
        return (
          <>
            {parsedReturn.items.map((item, idx) => (
              <SystemMessageItem
                key={`${item.linkId}_${idx}`}
                sessionId={sessionId}
                msg={{
                  kind: 'system',
                  id: `${msg.id}_slr_${idx}`,
                  turnId: msg.turnId,
                  text: item.body,
                  notice: {
                    type: 'sessionLink',
                    linkId: item.linkId,
                    action: 'returned',
                    targetSessionId: item.fromSessionId,
                    targetTitle: item.fromTitle,
                    ...(item.body && item.body !== '(empty)' ? { summary: item.body } : {}),
                    ...(isFallback ? { summaryTruncated: true } : {}),
                  },
                  createdAt: msg.createdAt,
                }}
              />
            ))}
          </>
        );
      }
      return <UserBubble msg={msg} sessionId={sessionId} />;
    }

    case 'text': {
      if (isSidecarBlobRef(msg.bodyRef)) {
        const livePreview = msg.text ? (
          <MdRender
            text={msg.text}
            streaming={msg.streaming === true}
            className="md-body max-w-none"
            sessionId={sessionId}
            messageId={msg.id}
            code={getSessionMdOverrides(sessionId).code}
            a={getSessionMdOverrides(sessionId).a}
          />
        ) : undefined;
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={livePreview}
          >
            {(body) => {
              const fullText = body.text ?? msg.text;
              const hydratedMsg = { ...msg, text: fullText, bodyRef: undefined };
              if (hydratedMsg.planDoc) return <PlanDocCard msg={hydratedMsg} sessionId={sessionId} />;
              if (isCompactionNotice(fullText)) return <CompactionCard text={fullText} />;
              const mdOverrides = getSessionMdOverrides(sessionId);
              return (
                <MdRender
                  text={fullText}
                  streaming={false}
                  className="md-body max-w-none"
                  sessionId={sessionId}
                  messageId={msg.id}
                  code={mdOverrides.code}
                  a={mdOverrides.a}
                />
              );
            }}
          </DeferredMessageBodySlot>
        );
      }
      if (msg.planDoc) return <PlanDocCard msg={msg} sessionId={sessionId} />;
      // 严格判定（isCompactionNotice）：只有**整条消息本身就是**压缩提示才收成卡片；
      // 正文里提到「压缩上下文」四个字（说明文档、示意图）必须走正文 markdown 渲染。
      if (isCompactionNotice(msg.text)) return <CompactionCard text={msg.text} />;
      // 正文 markdown 一律走唯一渲染壳 MdRender：归一走 @shared/mdFence 真源
      // （模型漏写开栏 / 开栏粘正文导致「正文被误渲染成代码块」的根治），
      // 折叠闸门与 `pre` 覆写由壳固定。调用方**不要**再自行 repairStrayFence。
      const mdOverrides = getSessionMdOverrides(sessionId);
      return (
        <MdRender
          text={msg.text}
          streaming={msg.streaming === true}
          className="md-body max-w-none"
          sessionId={sessionId}
          messageId={msg.id}
          code={mdOverrides.code}
          a={mdOverrides.a}
        />
      );
    }

    case 'thinking':
      if (isSidecarBlobRef(msg.bodyRef)) {
        const liveThinkingPreview = msg.text ? (
          <ThinkingBlock
            scopeKey={sessionId}
            msgId={msg.id}
            text={msg.text}
            streaming={msg.streaming}
            createdAt={msg.createdAt}
            durationMs={msg.durationMs}
          />
        ) : undefined;
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={liveThinkingPreview}
          >
            {(body) => (
              <ThinkingBlock
                scopeKey={sessionId}
                msgId={msg.id}
                text={body.text ?? msg.text}
                streaming={msg.streaming}
                createdAt={msg.createdAt}
                durationMs={msg.durationMs}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return (
        <ThinkingBlock
          scopeKey={sessionId}
          msgId={msg.id}
          text={msg.text}
          streaming={msg.streaming}
          createdAt={msg.createdAt}
          durationMs={msg.durationMs}
        />
      );

    case 'tool_call':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={<ToolCallItem msg={msg} sessionId={sessionId} />}
          >
            {(body) => {
              const hasContentPatch = Boolean(
                body.diff ||
                  body.text !== undefined ||
                  body.command !== undefined ||
                  body.patch !== undefined ||
                  body.input !== undefined ||
                  body.taskPrompt !== undefined ||
                  body.skillProposals ||
                  body.findings ||
                  body.workflow ||
                  body.monitor ||
                  body.images?.length ||
                  body.transcript ||
                  body.events ||
                  body.tail,
              );
              const mergedContent =
                msg.content || hasContentPatch
                  ? {
                      ...msg.content,
                      ...(body.diff ? { diff: body.diff } : {}),
                      ...(body.text !== undefined ? { text: body.text } : {}),
                      ...(body.command !== undefined ? { command: body.command } : {}),
                      ...(body.patch !== undefined ? { patch: body.patch } : {}),
                      ...(body.input !== undefined ? { input: body.input } : {}),
                      ...(body.taskPrompt !== undefined ? { taskPrompt: body.taskPrompt } : {}),
                      ...(body.skillProposals ? { skillProposals: body.skillProposals } : {}),
                      ...(body.findings ? { findings: body.findings } : {}),
                      ...(body.workflow ? { workflow: body.workflow } : {}),
                      ...(body.monitor ? { monitor: body.monitor } : {}),
                      ...(body.images?.length ? { images: body.images } : {}),
                      ...(body.transcript || body.events || body.tail
                        ? {
                            progress: {
                              ...msg.content?.progress,
                              ...(body.transcript ? { transcript: body.transcript } : {}),
                              ...(body.events ? { events: body.events } : {}),
                              ...(body.tail ? { tail: body.tail } : {}),
                            },
                          }
                        : {}),
                    }
                  : msg.content;
              return (
                <ToolCallItem
                  msg={{
                    ...msg,
                    content: mergedContent,
                    ...(body.locations ? { locations: body.locations } : {}),
                    bodyRef: undefined,
                  }}
                  sessionId={sessionId}
                />
              );
            }}
          </DeferredMessageBodySlot>
        );
      }
      return <ToolCallItem msg={msg} sessionId={sessionId} />;

    case 'plan':
      // 内联 To-dos 卡片（同一条消息随 plan.update 就地刷新状态）；
      // Composer 上方的 PlanWidget 仍作为常驻进度条。
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={msg.entries.length > 0 ? <TodoCard entries={msg.entries} /> : undefined}
          >
            {(body) => <TodoCard entries={body.planEntries ?? msg.entries} />}
          </DeferredMessageBodySlot>
        );
      }
      return <TodoCard entries={msg.entries} />;

    case 'permission':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={<DecisionRecord msg={msg} />}
          >
            {(body) => (
              <DecisionRecord
                msg={{
                  ...msg,
                  ...(body.text !== undefined ? { body: body.text } : {}),
                  ...(body.previewImage && msg.browserAction
                    ? { browserAction: { ...msg.browserAction, previewImage: body.previewImage } }
                    : {}),
                  ...(body.previewImage && msg.computerAction
                    ? { computerAction: { ...msg.computerAction, previewImage: body.previewImage } }
                    : {}),
                  bodyRef: undefined,
                }}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return <DecisionRecord msg={msg} />;

    case 'ask_user':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={<QuestionRecord msg={msg} />}
          >
            {(body) => (
              <QuestionRecord
                msg={{
                  ...msg,
                  ...(body.text !== undefined ? { body: body.text } : {}),
                  ...(body.question !== undefined ? { question: body.question } : {}),
                  ...(body.options ? { options: body.options } : {}),
                  bodyRef: undefined,
                }}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return <QuestionRecord msg={msg} />;

    case 'error':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={<ErrorCard msg={msg} sessionId={sessionId} historicalPreSwitch={historicalPreSwitch} />}
          >
            {(body) => (
              <ErrorCard
                msg={{
                  ...msg,
                  message: body.text ?? msg.message,
                  ...(body.errorDetail ? { detail: body.errorDetail } : {}),
                  bodyRef: undefined,
                }}
                sessionId={sessionId}
                historicalPreSwitch={historicalPreSwitch}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return <ErrorCard msg={msg} sessionId={sessionId} historicalPreSwitch={historicalPreSwitch} />;

    case 'turn_end':
      return (
        <TurnStats
          msg={msg}
          sessionId={sessionId}
          conclusionText={conclusionText ?? ''}
          turnCost={turnCost}
          turnMetrics={turnMetrics}
          promptMessageId={promptMessageId}
        />
      );

    case 'race_result':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={msg.text ? <RaceResultDivider msg={msg} /> : undefined}
          >
            {(body) => (
              <RaceResultDivider
                msg={{
                  ...msg,
                  text: body.text ?? msg.text,
                  ...(body.raceResult ? { raceResult: body.raceResult } : {}),
                  bodyRef: undefined,
                }}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return <RaceResultDivider msg={msg} />;

    case 'system':
      if (isSidecarBlobRef(msg.bodyRef)) {
        return (
          <DeferredMessageBodySlot
            sessionId={sessionId}
            messageId={msg.id}
            msgRef={msg}
            bodyRef={msg.bodyRef}
            preview={<SystemMessageItem msg={msg} sessionId={sessionId} />}
          >
            {(body) => (
              <SystemMessageItem
                msg={{
                  ...msg,
                  text: body.text ?? msg.text,
                  ...(body.systemDetail !== undefined ? { detail: body.systemDetail } : {}),
                  bodyRef: undefined,
                }}
                sessionId={sessionId}
              />
            )}
          </DeferredMessageBodySlot>
        );
      }
      return <SystemMessageItem msg={msg} sessionId={sessionId} />;

    default:
      return assertNever(msg);
  }
}

/** 工具调用分派：呈现分类的唯一真源在 @shared/toolPresentation（双端共用）。
 *  本地不再写 workflow / task / 花名册 等第二套判定 — 新增一类产物卡只改真源
 *  与本 switch（见契约 202）。 */
export function ToolCallItem({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const presentation = toolPresentationOf(msg);
  switch (presentation) {
    case 'monitor':
      return <MonitorCard msg={msg} sessionId={sessionId} />;
    case 'workflow':
      return <WorkflowCard msg={msg} sessionId={sessionId} />;
    case 'review':
      return <ReviewCard msg={msg} sessionId={sessionId} />;
    case 'skillProposal':
      return <SkillProposalCard msg={msg} sessionId={sessionId} />;
    case 'compact':
      return <CompactionCard title={msg.title} status={msg.status} fallbackSettled={msg.content?.bgFallbackSettled} />;
    case 'task':
      return <TaskCard msg={msg} sessionId={sessionId} />;
    case 'edit':
      return <EditCard msg={msg} sessionId={sessionId} />;
    case 'shell':
      return <ShellCard msg={msg} sessionId={sessionId} />;
    case 'line':
      // line / agent 类（ListAgents、SendMessage、MCP…）：一次性查询只成行。
      return <ToolLine msg={msg} sessionId={sessionId} />;
  }
  // 穷尽性守卫：新增 presentation 而这里漏接线 → typecheck 报错（不静默降级）。
  return assertNever(presentation);
}

/** 单条超大消息在分页传输中由 `bodyRef` 延迟占位时的按需无损水合壳（点击经 `session:message-body-get` 回读全文）。 */
function DeferredMessageBodySlot({
  sessionId,
  messageId,
  msgRef,
  bodyRef,
  preview,
  children,
}: {
  sessionId: string;
  messageId: string;
  msgRef: UnifiedMessage;
  bodyRef: SidecarBlobRef;
  preview?: ReactNode;
  children: (body: MessageBodyPayload) => ReactNode;
}): JSX.Element {
  const t = useT();
  const scopeKey = `${sessionId}\0${messageId}\0${bodyRef.ref}`;
  // 绑定具体消息对象引用（msgRef）：同 id 的新修订页即使复用哨兵 `__inline__` 也会产生新引用，自动失效旧水合缓存与在途状态。
  const [loaded, setLoaded] = useState<{ scopeKey: string; msgRef: UnifiedMessage; body: MessageBodyPayload } | null>(null);
  const [statusState, setStatusState] = useState<{
    scopeKey: string;
    msgRef: UnifiedMessage;
    state: 'loading' | 'error';
  } | null>(null);
  const status: 'idle' | 'loading' | 'error' =
    statusState && statusState.scopeKey === scopeKey && statusState.msgRef === msgRef
      ? statusState.state
      : 'idle';
  const activeRef = useRef<{ scopeKey: string; msgRef: UnifiedMessage } | null>({ scopeKey, msgRef });
  activeRef.current = { scopeKey, msgRef };
  useEffect(() => {
    return () => {
      activeRef.current = null;
    };
  }, []);

  if (loaded && loaded.scopeKey === scopeKey && loaded.msgRef === msgRef) {
    return <>{children(loaded.body)}</>;
  }

  const kb = Math.max(1, Math.ceil(bodyRef.bytes / 1024));
  const load = (): void => {
    const fetchFn = window.cyberslots?.sessionMessageBodyGet;
    const targetScope = scopeKey;
    const targetMsg = msgRef;
    if (typeof fetchFn !== 'function') {
      setStatusState({ scopeKey: targetScope, msgRef: targetMsg, state: 'error' });
      return;
    }
    setStatusState({ scopeKey: targetScope, msgRef: targetMsg, state: 'loading' });
    void fetchFn(sessionId, messageId)
      .then((res) => {
        if (activeRef.current?.scopeKey !== targetScope || activeRef.current?.msgRef !== targetMsg) return;
        if (!res?.body || typeof res.body !== 'object') {
          setStatusState({ scopeKey: targetScope, msgRef: targetMsg, state: 'error' });
          return;
        }
        setLoaded({ scopeKey: targetScope, msgRef: targetMsg, body: res.body });
        setStatusState((prev) =>
          prev && prev.scopeKey === targetScope && prev.msgRef === targetMsg ? null : prev,
        );
      })
      .catch(() => {
        if (activeRef.current?.scopeKey !== targetScope || activeRef.current?.msgRef !== targetMsg) return;
        setStatusState({ scopeKey: targetScope, msgRef: targetMsg, state: 'error' });
      });
  };

  return (
    <div data-deferred-message-body="" className="space-y-1.5">
      {preview}
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-deferred-body-expand=""
          disabled={status === 'loading'}
          onClick={load}
          className="rounded-md bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-60"
        >
          {status === 'loading' ? t('loading') : `${t('expand')} (${kb} KB)`}
        </button>
        {status === 'error' && <span className="text-[11px] text-err">{t('readFailed')}</span>}
      </div>
    </div>
  );
}

/** React.memo + 引用比较：流式更新时只有尾部消息对象引用变化，其余
 *  MessageItem 直接跳过重渲染（热路径 P1，配合 foldMessage 尾替换）。 */
const MessageItemMemo = memo(
  MessageItem,
  (prev, next) =>
    prev.msg === next.msg &&
    prev.sessionId === next.sessionId &&
    prev.conclusionText === next.conclusionText &&
    prev.turnCost === next.turnCost &&
    prev.turnMetrics === next.turnMetrics &&
    prev.promptMessageId === next.promptMessageId &&
    prev.historicalPreSwitch === next.historicalPreSwitch,
);
export default MessageItemMemo;
