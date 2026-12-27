import {
  AcpTurnSuppression,
  type AcpSuppressionHost,
  type AcpSuppressionTiming,
} from '../acp/acpTurnSuppression';
import { parseAntigravityTaskCompletion, type AntigravityTaskCompletion } from './antigravityBackgroundTask';
import {
  parseAntigravitySubagentFailure,
  parseAntigravitySubagentMessage,
  parseAntigravitySubagentQuotaFailure,
  type AntigravitySubagentFailure,
  type AntigravitySubagentMessage,
} from './antigravityContinuation';

export type AntigravitySuppressionHost = AcpSuppressionHost;
export type AntigravitySuppressionTiming = AcpSuppressionTiming;
export { AcpTurnSuppression as AntigravityTurnSuppression };

export function isAntigravityToolUpdateKind(kind: string | undefined): boolean {
  return kind === 'tool_call' || kind === 'tool_call_update';
}

interface AntigravityCompletionFrame {
  text: string;
  task?: AntigravityTaskCompletion;
  subagent?: AntigravitySubagentMessage;
  subagentFailure?: AntigravitySubagentFailure;
}

export function readAntigravityCompletionForSuppression(text: string | undefined): AntigravityCompletionFrame | undefined {
  if (!text) return undefined;
  const subagentFailure = parseAntigravitySubagentFailure(text) ?? parseAntigravitySubagentQuotaFailure(text);
  const task = subagentFailure ? undefined : parseAntigravityTaskCompletion(text);
  const subagent = subagentFailure || task ? undefined : parseAntigravitySubagentMessage(text);
  if (!task && !subagent && !subagentFailure) return undefined;
  return {
    text,
    ...(task ? { task } : {}),
    ...(subagent ? { subagent } : {}),
    ...(subagentFailure ? { subagentFailure } : {}),
  };
}

export function hasExistingAntigravityCardFrame(input: {
  kind: string | undefined;
  toolCallId: string | undefined;
  seenToolCallIds: ReadonlySet<string>;
  completion: AntigravityCompletionFrame | undefined;
  backgroundCommandsByTask: ReadonlyMap<string, unknown>;
  unlinkedBackgroundCommands: readonly unknown[];
  hasChild: (childId: string) => boolean;
}): boolean {
  if (isAntigravityToolUpdateKind(input.kind) && input.seenToolCallIds.has(input.toolCallId ?? '')) return true;
  const task = input.completion?.task;
  if (task && (input.backgroundCommandsByTask.has(task.taskId) || input.unlinkedBackgroundCommands.length > 0)) return true;
  const subagentFailure = input.completion?.subagentFailure;
  if (subagentFailure !== undefined && input.hasChild(subagentFailure.childId)) return true;
  const subagent = input.completion?.subagent;
  return subagent !== undefined && input.hasChild(subagent.childId);
}
