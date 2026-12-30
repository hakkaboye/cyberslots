/** 浏览器动作历史（契约 448 叶子）：条目、序号与截断策略唯一持有。 */

import type { BrowserActionRecord, BrowserToolTier } from "@shared/types";

import { truncateMain } from "../i18n";
import type { SecretContextId } from "../infra/secretContextRegistry";
import { log } from "../log/logger";
import { extractSanitizedErrorCode, taintedActionSummary } from "./browserSecretTaintGuard";
import type { BrowserToolDef } from "./toolDefs";
import { effectiveTier } from "./toolSpec";

const ACTION_HISTORY_MAX = 100;

interface StoredActionEntry {
  record: BrowserActionRecord;
  secretContextId?: SecretContextId;
}

export interface RecordActionTaintOptions {
  readonly secretContextId?: SecretContextId;
  readonly tainted?: boolean;
  readonly errorCode?: string;
}

/** 有界动作历史；只记摘要，不接触 DOM、截图或输入正文；支持按 secretContextId 同步清扫。 */
export class BrowserActionHistory {
  private readonly actions: StoredActionEntry[] = [];
  private seq = 0;

  constructor(private readonly pushState: () => void) {}

  /** 面板读取：最新在前，返回副本（绝不暴露私有 secretContextId）。 */
  list(): BrowserActionRecord[] {
    return this.actions.map((e) => e.record).reverse();
  }

  /** 污点切换同步清扫：移除指定上下文在 taint 前后的全部历史条目，防旧摘要残留。 */
  purgeContext(secretContextId: SecretContextId): boolean {
    if (!secretContextId) return false;
    let removed = false;
    for (let i = this.actions.length - 1; i >= 0; i--) {
      if (this.actions[i]?.secretContextId === secretContextId) {
        this.actions.splice(i, 1);
        removed = true;
      }
    }
    if (removed) this.pushState();
    return removed;
  }

  record(
    def: BrowserToolDef,
    summary: string,
    durationMs: number,
    ok: boolean,
    error?: string,
    sessionId?: string,
    args?: Record<string, unknown>,
    taintOpts?: RecordActionTaintOptions,
  ): void {
    const tier = effectiveTier(def, args);
    const isTainted = taintOpts?.tainted === true;
    const safeSummary = isTainted ? taintedActionSummary(def.name) : summary;
    const safeError =
      isTainted && !ok
        ? (taintOpts?.errorCode ?? extractSanitizedErrorCode(error))
        : isTainted
          ? undefined
          : error;
    const record: BrowserActionRecord = {
      sessionId,
      id: `ba-${++this.seq}`,
      tool: def.name,
      tier: tier as BrowserToolTier,
      summary: safeSummary,
      at: Date.now(),
      durationMs,
      ok,
      error: safeError,
    };
    this.actions.push({
      record,
      ...(taintOpts?.secretContextId ? { secretContextId: taintOpts.secretContextId } : {}),
    });
    if (this.actions.length > ACTION_HISTORY_MAX)
      this.actions.splice(0, this.actions.length - ACTION_HISTORY_MAX);
    log.info("browser", "tool executed", {
      tool: def.name,
      tier,
      summary: safeSummary,
      durationMs,
      ok,
      ...(safeError ? { error: isTainted ? safeError : truncateMain(safeError, 200) } : {}),
    });
    this.pushState();
  }
}
