/**
 * secretContextRegistry —— 跨层唯一 `SecretContextId` 与污点（taint）单一真源（Wave 4 Step 4.1，D17 纯叶子）。
 *
 * 架构红线（严守 check-deps D17 & D8）：
 * - 零 `electron` 导入、零领域目录导入（browser / webbrowser / computer / remote / engine）；
 * - 由组合根（`src/main/index.ts`）创建唯一实例并注入 `WebBrowserService`、`BrowserService`、
 *   `BuiltinCdpBridge` / `BuiltinBridgeModel`、`ScreencastHub`、`ComputerService` 与 `externalCapture`；
 * - 所有上下文 ID 均采用冒号分隔 + `encodeURIComponent` 编码（`:` 会被编码为 `%3A`），
 *   数学单射零跨会话碰撞；
 * - `taintedGen` 单调递增，用于异步抓取/审批/外部截屏跨 `taint → releaseContext` 防重放复核；
 * - 绝不因租约 TTL 到期自动解除 taint，仅允许在上下文实际销毁并清空存储后调用 `releaseContext()`。
 */

export type SecretContextId = string;

export interface SecretTaintMeta {
  readonly sessionId: string;
  readonly origin?: string;
  readonly reason: string;
  readonly taintedAt: number;
}

export type SecretTaintListener = (ctxId: SecretContextId, meta: SecretTaintMeta) => void;
export type SecretReleaseListener = (ctxId: SecretContextId) => void;

/**
 * 构造 managed/everyday 隔离上下文唯一 ID（单射无碰撞）。
 * `sessionId` 与 `.trim()` 后的 `key` 经 `encodeURIComponent` 编码，`:` 不出现在编码结果中。
 */
export function formatManagedSecretContextId(sessionId: string, key: string): SecretContextId {
  return `managed:${encodeURIComponent(sessionId)}:${encodeURIComponent(key.trim())}`;
}

/**
 * 构造 builtin 隔离分区名（不以 `persist:` 开头，使用 `:` 分隔保证跨会话与具名/一次性双轴数学单射零碰撞）。
 */
export function formatBuiltinIsolatedPartition(
  sessionId: string,
  opt: { kind: 'named'; name: string } | { kind: 'ephemeral'; seq: number },
): string {
  const encSid = encodeURIComponent(sessionId);
  if (opt.kind === 'named') {
    return `iso-agent-n:${encSid}:${encodeURIComponent(opt.name.trim())}`;
  }
  return `iso-agent-e:${encSid}:${opt.seq}`;
}

/** 由 builtin 隔离分区名派生跨层唯一 `SecretContextId`。 */
export function formatBuiltinSecretContextId(partitionOverride: string): SecretContextId {
  return `builtin:${partitionOverride}`;
}

/** 判定 partition 名是否为 agent 隔离临时分区（非 `persist:` 持久分区）。 */
export function isIsolatedAgentPartition(partition: string | undefined): boolean {
  if (!partition) return false;
  return partition.startsWith('iso-agent-n:') || partition.startsWith('iso-agent-e:') || partition.startsWith('iso-agent-');
}

export class SecretContextRegistry {
  private readonly tainted = new Map<SecretContextId, SecretTaintMeta>();
  private readonly preloadErrors = new Set<SecretContextId>();
  private readonly taintListeners = new Set<SecretTaintListener>();
  private readonly releaseListeners = new Set<SecretReleaseListener>();
  private gen = 0;

  /**
   * 同步标记上下文为 tainted：单调递增 `taintedGen` 并同步通知全部监听器（清帧/停流/撤审批卡/卸载视图）。
   * 即使重复标记同一上下文也会更新元数据并递增 `taintedGen`，绝不丢失同步通知。
   */
  markTainted(
    ctxId: SecretContextId,
    meta: Omit<SecretTaintMeta, 'taintedAt'> & { taintedAt?: number },
  ): number {
    if (!ctxId) return this.gen;
    const record: SecretTaintMeta = {
      sessionId: meta.sessionId,
      ...(meta.origin ? { origin: meta.origin } : {}),
      reason: meta.reason,
      taintedAt: meta.taintedAt ?? Date.now(),
    };
    this.tainted.set(ctxId, record);
    this.gen++;
    for (const listener of [...this.taintListeners]) {
      try {
        listener(ctxId, record);
      } catch {
        /* 单个监听异常绝不阻断其余安全通道的同步封口 */
      }
    }
    return this.gen;
  }

  /** 记录隔离页签/客窗 `preload-error` 失活事件，供解密前 fail-closed 拦截。 */
  markPreloadError(ctxId: SecretContextId | undefined): void {
    if (!ctxId) return;
    this.preloadErrors.add(ctxId);
  }

  /** 查询该上下文是否发生过 `preload-error`。 */
  hasPreloadError(ctxId: SecretContextId | undefined): boolean {
    return Boolean(ctxId && this.preloadErrors.has(ctxId));
  }

  /** 判定指定上下文是否已 tainted（未传 ctxId 返回 false）。 */
  isContextTainted(ctxId: SecretContextId | undefined): boolean {
    return Boolean(ctxId && this.tainted.has(ctxId));
  }

  /** 判定全进程是否存在任意存活 tainted 上下文（供桌面全局黑屏与外部截屏闸门消费）。 */
  hasAnyTaintedContext(): boolean {
    return this.tainted.size > 0;
  }

  /** 返回单调递增污点代次（每次 `markTainted` 与 `releaseContext` 均递增，封死跨 release 重放竞态）。 */
  taintedGeneration(): number {
    return this.gen;
  }

  /** 读取指定上下文的污点元数据（只读副本）。 */
  taintMetaOf(ctxId: SecretContextId | undefined): SecretTaintMeta | undefined {
    return ctxId ? this.tainted.get(ctxId) : undefined;
  }

  /** 列出全部存活 tainted 上下文 ID（快照副本）。 */
  taintedContextIds(): SecretContextId[] {
    return [...this.tainted.keys()];
  }

  /** 订阅污点切换事件（同步回调），返回取消订阅函数。 */
  onTainted(listener: SecretTaintListener): () => void {
    this.taintListeners.add(listener);
    return () => {
      this.taintListeners.delete(listener);
    };
  }

  /** 订阅上下文释放事件，返回取消订阅函数。 */
  onReleased(listener: SecretReleaseListener): () => void {
    this.releaseListeners.add(listener);
    return () => {
      this.releaseListeners.delete(listener);
    };
  }

  /**
   * 仅允许在隔离上下文全部页签/客窗销毁且分区数据清理 resolve 后调用，
   * 释放 taint 状态与 preload-error 失活记录并递增 `taintedGen`。
   */
  releaseContext(ctxId: SecretContextId | undefined): boolean {
    if (!ctxId) return false;
    const hadTaint = this.tainted.delete(ctxId);
    const hadPreloadErr = this.preloadErrors.delete(ctxId);
    if (!hadTaint && !hadPreloadErr) return false;
    this.gen++;
    if (hadTaint) {
      for (const listener of [...this.releaseListeners]) {
        try {
          listener(ctxId);
        } catch {
          /* ignore */
        }
      }
    }
    return hadTaint;
  }
}
