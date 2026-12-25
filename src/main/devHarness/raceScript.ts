export type HarnessRaceRole =
  | 'racerA'
  | 'racerB'
  | 'racerC'
  | 'judge'
  | 'builder'
  | 'auditor'
  | 'auditor2'
  | 'auditor3'
  | 'preJudge';

export type HarnessRaceScriptStep =
  | { kind: 'text'; text: string }
  | { kind: 'plan'; text: string }
  | { kind: 'delay'; ms: number; text: string }
  | { kind: 'write'; path: string; content: string; text?: string }
  | { kind: 'error'; message?: string }
  | { kind: 'hang' };

export interface HarnessRaceScriptRule {
  sessionId?: string;
  raceId?: string;
  role?: HarnessRaceRole | '*';
  steps: HarnessRaceScriptStep[];
}

export interface HarnessRaceScriptSummary {
  totalRules: number;
  totalSteps: number;
  rules: Array<{
    key: string;
    sessionId?: string;
    raceId?: string;
    role?: HarnessRaceRole | '*';
    remaining: number;
    kinds: HarnessRaceScriptStep['kind'][];
  }>;
}

const VALID_ROLES = new Set<string>([
  'racerA',
  'racerB',
  'racerC',
  'judge',
  'builder',
  'auditor',
  'auditor2',
  'auditor3',
  'preJudge',
  '*',
]);

const MAX_RULES = 128;
const MAX_STEPS_PER_RULE = 64;
const MAX_TEXT_CHARS = 200_000;
const MAX_PATH_CHARS = 1024;
const MAX_DELAY_MS = 60_000;

interface StoredRule {
  key: string;
  sessionId?: string;
  raceId?: string;
  role?: HarnessRaceRole | '*';
  steps: HarnessRaceScriptStep[];
}

const rules = new Map<string, StoredRule>();

export function inferHarnessRaceRole(title: string | undefined): HarnessRaceRole | undefined {
  if (!title) return undefined;
  const trimmed = title.trimStart();
  if (trimmed.startsWith('🏇A ·')) return 'racerA';
  if (trimmed.startsWith('🏇B ·')) return 'racerB';
  if (trimmed.startsWith('🏇C ·')) return 'racerC';
  if (trimmed.startsWith('⚖裁判 ·') || trimmed.startsWith('⚖Judge ·')) return 'judge';
  if (trimmed.startsWith('🔨执行 ·') || trimmed.startsWith('🔨Build ·')) return 'builder';
  if (trimmed.startsWith('🛡审计2 ·') || trimmed.startsWith('🛡Audit 2 ·')) return 'auditor2';
  if (trimmed.startsWith('🛡审计3 ·') || trimmed.startsWith('🛡Audit 3 ·')) return 'auditor3';
  if (trimmed.startsWith('🛡审计 ·') || trimmed.startsWith('🛡Audit ·')) return 'auditor';
  if (trimmed.startsWith('🔍初审 ·') || trimmed.startsWith('🔍PreJudge ·')) return 'preJudge';
  return undefined;
}

function ruleKeyOf(target: { sessionId?: string; raceId?: string; role?: HarnessRaceRole | '*' }): string {
  if (target.sessionId) return `session:${target.sessionId}`;
  if (target.raceId && target.role) return `race:${target.raceId}:${target.role}`;
  if (target.raceId) return `race:${target.raceId}:*`;
  return `role:${target.role ?? '*'}`;
}

function parseStep(raw: unknown): HarnessRaceScriptStep {
  if (typeof raw === 'string') {
    if (raw.length > MAX_TEXT_CHARS) throw new Error('race script text exceeds max length');
    return { kind: 'text', text: raw };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('race script step must be a string or object');
  }
  const step = raw as Record<string, unknown>;
  switch (step.kind) {
    case 'text':
      if (typeof step.text !== 'string' || step.text.length > MAX_TEXT_CHARS) {
        throw new Error('race script text step requires text within length limit');
      }
      return { kind: 'text', text: step.text };
    case 'plan':
      if (typeof step.text !== 'string' || !step.text.trim() || step.text.length > MAX_TEXT_CHARS) {
        throw new Error('race script plan step requires non-empty text within length limit');
      }
      return { kind: 'plan', text: step.text.trim() };
    case 'delay': {
      if (typeof step.text !== 'string' || step.text.length > MAX_TEXT_CHARS) {
        throw new Error('race script delay step requires text within length limit');
      }
      const ms = Number(step.ms);
      if (!Number.isFinite(ms) || ms < 0) throw new Error('race script delay step requires non-negative ms');
      return { kind: 'delay', ms: Math.min(MAX_DELAY_MS, Math.round(ms)), text: step.text };
    }
    case 'write':
      if (typeof step.path !== 'string' || !step.path.trim() || step.path.length > MAX_PATH_CHARS) {
        throw new Error('race script write step requires a valid relative path');
      }
      if (typeof step.content !== 'string' || step.content.length > MAX_TEXT_CHARS) {
        throw new Error('race script write step requires content within length limit');
      }
      if (step.text !== undefined && (typeof step.text !== 'string' || step.text.length > MAX_TEXT_CHARS)) {
        throw new Error('race script write step text exceeds length limit');
      }
      return {
        kind: 'write',
        path: step.path.trim(),
        content: step.content,
        ...(typeof step.text === 'string' ? { text: step.text } : {}),
      };
    case 'error':
      if (step.message !== undefined && (typeof step.message !== 'string' || step.message.length > MAX_PATH_CHARS)) {
        throw new Error('race script error message exceeds length limit');
      }
      return {
        kind: 'error',
        ...(typeof step.message === 'string' ? { message: step.message } : {}),
      };
    case 'hang':
      return { kind: 'hang' };
    default:
      throw new Error(`unsupported race script step kind: ${String(step.kind)}`);
  }
}

function parseRule(raw: unknown): StoredRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('race script rule must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : undefined;
  if (obj.sessionId !== undefined && !sessionId) throw new Error('race script sessionId must be a non-empty string');
  const raceId = typeof obj.raceId === 'string' && obj.raceId.trim() ? obj.raceId.trim() : undefined;
  if (obj.raceId !== undefined && !raceId) throw new Error('race script raceId must be a non-empty string');
  let role: HarnessRaceRole | '*' | undefined;
  if (obj.role !== undefined) {
    if (typeof obj.role !== 'string' || !VALID_ROLES.has(obj.role)) {
      throw new Error(`invalid race script role: ${String(obj.role)}`);
    }
    role = obj.role as HarnessRaceRole | '*';
  }
  if (!sessionId && !raceId && !role) {
    throw new Error('race script rule requires at least one of sessionId, raceId, or role');
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0 || obj.steps.length > MAX_STEPS_PER_RULE) {
    throw new Error('race script rule requires a non-empty steps array within limit');
  }
  const steps = obj.steps.map(parseStep);
  const key = ruleKeyOf({ sessionId, raceId, role });
  return { key, sessionId, raceId, role, steps };
}

export function registerRaceScriptPayload(payload: Record<string, unknown>): HarnessRaceScriptSummary {
  const replace = payload.replace === true;
  const rawRules = Array.isArray(payload.rules) ? payload.rules : [payload];
  if (rawRules.length === 0 || rawRules.length > MAX_RULES) {
    throw new Error('race script payload requires 1..128 rules');
  }
  const parsed = rawRules.map(parseRule);
  if (replace) rules.clear();
  for (const rule of parsed) {
    const existing = rules.get(rule.key);
    if (existing) {
      if (existing.steps.length + rule.steps.length > MAX_STEPS_PER_RULE) {
        throw new Error(`race script queue overflow for ${rule.key}`);
      }
      existing.steps.push(...rule.steps);
    } else {
      if (rules.size >= MAX_RULES) throw new Error('race script rule limit exceeded');
      rules.set(rule.key, rule);
    }
  }
  return summarizeRaceScripts();
}

export function consumeRaceScriptStep(meta: {
  sessionId: string;
  raceId?: string;
  title?: string;
}): HarnessRaceScriptStep | undefined {
  if (!meta.raceId) return undefined;
  const role = inferHarnessRaceRole(meta.title);
  const candidates = [
    `session:${meta.sessionId}`,
    ...(role ? [`race:${meta.raceId}:${role}`] : []),
    `race:${meta.raceId}:*`,
    ...(role ? [`role:${role}`] : []),
    'role:*',
  ];
  for (const key of candidates) {
    const rule = rules.get(key);
    if (!rule || rule.steps.length === 0) continue;
    const step = rule.steps.shift()!;
    if (rule.steps.length === 0) rules.delete(key);
    return step;
  }
  return undefined;
}

export function clearRaceScripts(filter?: { sessionId?: string; raceId?: string; role?: string }): number {
  if (!filter || (!filter.sessionId && !filter.raceId && !filter.role)) {
    const count = rules.size;
    rules.clear();
    return count;
  }
  let removed = 0;
  for (const [key, rule] of rules) {
    if (filter.sessionId && rule.sessionId !== filter.sessionId) continue;
    if (filter.raceId && rule.raceId !== filter.raceId) continue;
    if (filter.role && rule.role !== filter.role) continue;
    rules.delete(key);
    removed += 1;
  }
  return removed;
}

export function summarizeRaceScripts(): HarnessRaceScriptSummary {
  const list = [...rules.values()].map((rule) => ({
    key: rule.key,
    ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
    ...(rule.raceId ? { raceId: rule.raceId } : {}),
    ...(rule.role ? { role: rule.role } : {}),
    remaining: rule.steps.length,
    kinds: rule.steps.map((step) => step.kind),
  }));
  return {
    totalRules: list.length,
    totalSteps: list.reduce((sum, item) => sum + item.remaining, 0),
    rules: list,
  };
}
