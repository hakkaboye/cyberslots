/**
 * customAcpInteractions — CustomAcpAdapter 的交互审批与结构化问答（elicitation/create）子模块。
 *
 * 严格约束：
 *  - 零值环（D7）：仅通过窄 Host 接口与 CustomAcpAdapter 协作；
 *  - 零裸 wire 解析（G6 规则 9）：全部解析经 `./dialect/jsonRpc.ts` 与 `./dialect/elicitation.ts`；
 *  - 零裸 EngineEvent 字面量（G6 规则 6）：只构造 `CanonicalFrame`（`kind: ...`）；
 *  - 零私有 QuestionKernelController / 无核 QuestionFlowController（G6 规则 10）。
 */

import { randomUUID } from 'node:crypto';

import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import type { PermissionMode, SessionStatus } from '@shared/types';

import { planAcpPermission } from '../acp/acpPermission';
import type { AcpSessionCore } from '../acp/acpSessionCore';
import type { PermissionAnswerOutcome } from '../EngineAdapter';
import type { CanonicalFrame } from '../ir';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import {
  buildElicitationContent,
  coerceElicitationFieldAnswer,
  parseCustomAcpElicitationParams,
  type CustomAcpElicitationField,
} from './dialect/elicitation';
import {
  parseCustomAcpPermissionParams,
  summarizeRawInput,
  type ParsedCustomAcpConfigOption,
} from './dialect/jsonRpc';

export type ElicitationResponse =
  | { readonly action: 'accept'; readonly content: Record<string, string | string[] | boolean | number> }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' };

export type ElicitationCancelReason = 'user-decline' | 'turn-cancel';

export type ElicitationFieldAnswer =
  | { readonly cancelled: true; readonly reason: ElicitationCancelReason }
  | {
      readonly cancelled: false;
      readonly entries: ReadonlyArray<readonly [string, string | string[] | boolean | number]>;
    };

export type PendingPermission =
  | {
      readonly kind: 'permission';
      readonly toolCallId?: string;
      readonly resolve: (response: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }) => void;
    }
  | {
      readonly kind: 'elicitation';
      readonly field: CustomAcpElicitationField;
      readonly resolveAnswer: (value: ElicitationFieldAnswer) => void;
    };

export interface CustomAcpInteractionsHost {
  readonly readOnly: boolean;
  readonly unattended: boolean;
  readonly core: AcpSessionCore<PendingPermission, ParsedCustomAcpConfigOption>;
  getEngineSessionId(): string;
  getPermissionMode(): PermissionMode;
  isDisposed(): boolean;
  isTurnActive(): boolean;
  getTurnId(): number;
  isTurnCancelledOrWatchdog(turnId: number): boolean;
  pauseWatchdog(): void;
  resumeWatchdog(): void;
  setStatus(status: SessionStatus, detail?: string): void;
  redact(text: string): string;
  emitFrames(frames: CanonicalFrame[]): void;
}

function invalidElicitationError(field: CustomAcpElicitationField): Error {
  if (field.kind === 'integer') return new Error(`"${field.title}" requires a valid integer`);
  if (field.kind === 'number') return new Error(`"${field.title}" requires a valid number`);
  if (field.kind === 'boolean') return new Error(`"${field.title}" requires true or false`);
  if (field.kind === 'single' || field.kind === 'multi') {
    return new Error(`"${field.title}" requires a valid option`);
  }
  return new Error(`"${field.title}" requires a non-empty response`);
}

export class CustomAcpInteractions {
  private activeElicitationFlows = 0;

  constructor(private readonly host: CustomAcpInteractionsHost) {}

  maybeResumeRunning(): void {
    if (this.host.core.pendingPermissions.size > 0 || this.activeElicitationFlows > 0) return;
    if (this.host.isDisposed() || !this.host.isTurnActive()) return;
    const turnId = this.host.getTurnId();
    if (this.host.isTurnCancelledOrWatchdog(turnId)) return;
    this.host.resumeWatchdog();
    this.host.setStatus('running');
  }

  async handlePermissionRequest(
    params: unknown,
  ): Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }> {
    if (
      this.host.isDisposed() ||
      this.host.readOnly ||
      !this.host.isTurnActive() ||
      this.host.isTurnCancelledOrWatchdog(this.host.getTurnId())
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const parsed = parseCustomAcpPermissionParams(params);
    if (!parsed || (parsed.sessionId && this.host.getEngineSessionId() && parsed.sessionId !== this.host.getEngineSessionId())) {
      return { outcome: { outcome: 'cancelled' } };
    }

    // H6 逆序守卫：工具卡已终态后才到达的迟到审批直接拒绝，避免孤儿卡。
    const toolCard = parsed.toolCallId ? this.host.core.toolCards.get(parsed.toolCallId) : undefined;
    if (toolCard && isTerminal(toolCard.status)) {
      return { outcome: { outcome: 'cancelled' } };
    }

    // H6 稀疏审批回填：缺失显式标题/正文时从已开工具卡与缓存参数补齐，并全量 redact。
    let rawTitle = parsed.explicitTitle;
    if (!rawTitle && toolCard) {
      if (toolCard.title && toolCard.title !== parsed.toolCallId) {
        rawTitle = toolCard.title;
      } else if (toolCard.toolName) {
        rawTitle = toolCard.toolName;
      }
    }
    const finalTitle = this.host.redact(rawTitle ?? parsed.title);

    let rawBody = parsed.body;
    if (!rawBody && parsed.toolCallId) {
      const storedArgs = this.host.core.toolArgs.get(parsed.toolCallId);
      if (storedArgs) rawBody = summarizeRawInput(storedArgs);
    }
    const finalBody = rawBody ? this.host.redact(rawBody) : undefined;

    const redactedOptions = parsed.options.map((opt) => ({
      ...opt,
      name: this.host.redact(opt.name),
      ...(opt.description ? { description: this.host.redact(opt.description) } : {}),
    }));

    const requestId = parsed.toolCallId ? `${parsed.toolCallId}:${randomUUID().slice(0, 8)}` : `acp-perm-${randomUUID()}`;
    const decision = planAcpPermission({
      requestId,
      options: redactedOptions,
      title: finalTitle,
      ...(finalBody ? { body: finalBody } : {}),
      ...(parsed.toolCallId ? { toolCallId: parsed.toolCallId } : {}),
      turnActive: this.host.isTurnActive(),
      autoApprove: this.host.unattended || this.host.getPermissionMode() === 'yolo',
      // 诚实两档核心条款：仅当存在唯一原始 wire kind === 'allow_once' 时才自动放行。
      strictAllowOnceOnly: true,
      unattended: this.host.unattended,
    });

    if (decision.action === 'cancel') {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.action === 'auto') {
      return { outcome: { outcome: 'selected', optionId: decision.optionId } };
    }

    return new Promise((resolve) => {
      this.host.core.pendingPermissions.set(decision.requestId, {
        kind: 'permission',
        ...(decision.toolCallId ? { toolCallId: decision.toolCallId } : {}),
        resolve,
      });
      this.host.pauseWatchdog();
      this.host.setStatus('awaiting');
      this.host.emitFrames([
        {
          kind: 'permission.request',
          turnId: this.host.getTurnId(),
          requestId: decision.requestId,
          isQuestion: false,
          title: decision.title,
          ...(decision.body ? { body: decision.body } : {}),
          ...(decision.toolCallId ? { toolCallId: decision.toolCallId } : {}),
          options: decision.options,
        },
      ]);
    });
  }

  async handleElicitationRequest(params: unknown): Promise<ElicitationResponse> {
    if (this.host.isDisposed()) return { action: 'cancel' };
    if (this.host.readOnly || this.host.unattended || !this.host.isTurnActive()) {
      return { action: 'decline' };
    }
    const form = parseCustomAcpElicitationParams(params);
    if (!form || form.isRequestScoped || !form.sessionId) {
      return { action: 'decline' };
    }
    if (this.host.getEngineSessionId() && form.sessionId !== this.host.getEngineSessionId()) {
      return { action: 'decline' };
    }

    const turnId = this.host.getTurnId();
    const collected: Array<readonly [string, string | string[] | boolean | number]> = [];
    this.activeElicitationFlows += 1;
    try {
      for (const field of form.fields) {
        if (
          this.host.isDisposed() ||
          !this.host.isTurnActive() ||
          this.host.getTurnId() !== turnId ||
          this.host.isTurnCancelledOrWatchdog(turnId)
        ) {
          return { action: 'cancel' };
        }
        const requestId = `acp-elicit-${randomUUID()}`;
        const fieldTitle = this.host.redact(field.title);
        const rawBody = field.description ?? form.message;
        const fieldBody = rawBody ? this.host.redact(rawBody) : undefined;
        const fieldOptions = field.options.map((opt) => ({
          ...opt,
          name: this.host.redact(opt.name),
          ...(opt.description ? { description: this.host.redact(opt.description) } : {}),
        }));
        const answer = await new Promise<ElicitationFieldAnswer>((resolveAnswer) => {
          this.host.core.pendingPermissions.set(requestId, {
            kind: 'elicitation',
            field,
            resolveAnswer,
          });
          this.host.pauseWatchdog();
          this.host.setStatus('awaiting');
          this.host.emitFrames([
            {
              kind: 'permission.request',
              turnId,
              requestId,
              isQuestion: true,
              ...(field.kind === 'multi' ? { multiSelect: true } : {}),
              allowFreeText: field.options.length === 0 || Boolean(field.otherCompanionKey),
              title: fieldTitle,
              ...(fieldBody ? { body: fieldBody } : {}),
              options: fieldOptions,
            },
          ]);
        });
        if (answer.cancelled) {
          return answer.reason === 'turn-cancel' ? { action: 'cancel' } : { action: 'decline' };
        }
        for (const item of answer.entries) collected.push(item);
      }
      return { action: 'accept', content: buildElicitationContent(collected) };
    } finally {
      this.activeElicitationFlows = Math.max(0, this.activeElicitationFlows - 1);
      this.maybeResumeRunning();
    }
  }

  answerPermission(
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): PermissionAnswerOutcome {
    const entry = this.host.core.pendingPermissions.get(requestId);
    if (!entry) return { ok: false, ignored: true };

    if (entry.kind === 'elicitation') {
      return this.answerElicitationField(requestId, entry, optionId, note);
    }

    const chosen = Array.isArray(optionId) ? optionId[0] : optionId;
    const cancelled = !chosen || chosen === CANCELLED_INTERACTION_OPTION_ID;
    this.host.core.pendingPermissions.delete(requestId);
    entry.resolve(
      cancelled
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: chosen } },
    );
    this.host.emitFrames([
      {
        kind: 'permission.resolved',
        requestId,
        ...(chosen ? { optionId: chosen } : {}),
      },
    ]);
    this.maybeResumeRunning();
    return { ok: true };
  }

  private answerElicitationField(
    requestId: string,
    entry: Extract<PendingPermission, { kind: 'elicitation' }>,
    optionId?: string | string[],
    note?: string,
  ): PermissionAnswerOutcome {
    const cleanNote = note?.trim();
    const first = Array.isArray(optionId) ? optionId[0] : optionId;
    const noOption = optionId === undefined || (Array.isArray(optionId) && optionId.length === 0);
    // 区分 `optionId === undefined`（关闭/拒答）与显式空数组 `optionId: []`（供非必填 multi 显式提交空集）。
    const dismissed = (optionId === undefined && note === undefined) || first === CANCELLED_INTERACTION_OPTION_ID;

    if (dismissed) {
      this.host.core.pendingPermissions.delete(requestId);
      entry.resolveAnswer({ cancelled: true, reason: 'user-decline' });
      this.host.emitFrames([
        {
          kind: 'permission.resolved',
          requestId,
          ...(optionId ? { optionId } : {}),
        },
      ]);
      this.maybeResumeRunning();
      return { ok: true };
    }

    // 单选伴随自由文本折叠路径：遵循全仓「note 独占答案」语义（只要非空 note 或仅传 note 均走伴随自由文本）。
    if (entry.field.otherCompanionKey && note !== undefined && (Boolean(cleanNote) || noOption)) {
      if (!cleanNote) {
        return { ok: false, error: invalidElicitationError(entry.field) };
      }
      const entries: Array<readonly [string, string]> = entry.field.otherSentinelValue !== undefined
        ? [
            [entry.field.key, entry.field.otherSentinelValue],
            [entry.field.otherCompanionKey, note],
          ]
        : [[entry.field.otherCompanionKey, note]];
      this.host.core.pendingPermissions.delete(requestId);
      entry.resolveAnswer({ cancelled: false, entries });
      this.host.emitFrames([
        {
          kind: 'permission.resolved',
          requestId,
          note,
        },
      ]);
      this.maybeResumeRunning();
      return { ok: true };
    }

    const isFreeTextField = entry.field.options.length === 0;
    if (!isFreeTextField && optionId === undefined) {
      return { ok: false, error: invalidElicitationError(entry.field) };
    }
    const rawAnswer = isFreeTextField
      ? (note ?? (Array.isArray(optionId) ? (optionId[0] ?? '') : (optionId ?? '')))
      : (Array.isArray(optionId) ? optionId : (first ?? ''));
    const value = coerceElicitationFieldAnswer(entry.field, rawAnswer);
    if (value === undefined) {
      return { ok: false, error: invalidElicitationError(entry.field) };
    }

    this.host.core.pendingPermissions.delete(requestId);
    entry.resolveAnswer({ cancelled: false, entries: [[entry.field.key, value]] });
    this.host.emitFrames([
      {
        kind: 'permission.resolved',
        requestId,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(isFreeTextField && note !== undefined ? { note } : {}),
      },
    ]);
    this.maybeResumeRunning();
    return { ok: true };
  }

  cancelPendingPermissions(reason: ElicitationCancelReason): void {
    this.host.core.cancelPermissions((requestId, entry) => {
      if (entry.kind === 'elicitation') {
        entry.resolveAnswer({ cancelled: true, reason });
      } else {
        entry.resolve({ outcome: { outcome: 'cancelled' } });
      }
      this.host.emitFrames([{ kind: 'permission.resolved', requestId }]);
    });
    this.maybeResumeRunning();
  }

  /** 工具卡终态时同步清理全部绑定该 toolCallId 的孤儿审批卡（H6）。 */
  cancelPermissionsForToolCall(toolCallId: string): void {
    const matched: Array<[string, Extract<PendingPermission, { kind: 'permission' }>]> = [];
    for (const [requestId, entry] of this.host.core.pendingPermissions.entries()) {
      if (entry.kind === 'permission' && entry.toolCallId === toolCallId) {
        matched.push([requestId, entry]);
      }
    }
    if (matched.length === 0) return;
    for (const [requestId, entry] of matched) {
      this.host.core.pendingPermissions.delete(requestId);
      entry.resolve({ outcome: { outcome: 'cancelled' } });
      this.host.emitFrames([{ kind: 'permission.resolved', requestId }]);
    }
    this.maybeResumeRunning();
  }
}
