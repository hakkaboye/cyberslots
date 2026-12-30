/**
 * secretCredentialStore —— Origin 绑定测试凭据独立加密存储与纯内存 `ScopedTestLease`（Wave 4 Step 4.1）。
 *
 * 安全红线：
 * 1. 与 `settings.json` / `SCHEMA_VERSION` / `.v<N>.bak` 完全隔离（独立侧车文件 `userData/browser-secret-credentials.json`）；
 * 2. 经 `artifactBroker.writePrivateSecretFileAtomic` 执行 `0o600` 原子写，拒绝 symlink 与非普通文件，单异步互斥队列串行写盘；
 * 3. `load()` 阶段绝不调用 `safeStorage.decryptString()`，仅在最终填充前同步惰性解密；`safeStorage` 不可用（如 Linux 无 keyring）时 fail-closed；
 * 4. 仅支持精确 `scheme+host+port`（`http:`/`https:`）的一次性测试凭据；明文永不进设置投影、日志、审批卡、工具结果或 artifact；
 * 5. `ScopedTestLeaseManager` 仅存内存、TTL ≤ 1h、需单次人工确认签发，严禁持久化证书指纹（契约 866）。
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { app, safeStorage } from "electron";

import { L } from "../i18n";
import { log } from "../log/logger";
import { readPrivateSecretFileSafe, writePrivateSecretFileAtomic } from "./artifactBroker";

export const BROWSER_SECRET_STORE_FILENAME = "browser-secret-credentials.json";
export const SECRET_LEASE_REF_PREFIX = "cs-secret://";
export const MAX_SECRET_LEASE_TTL_MS = 60 * 60 * 1_000;
export const DEFAULT_SECRET_LEASE_TTL_MS = 15 * 60 * 1_000;

const STORE_VERSION = 1;
const MAX_CREDENTIALS = 64;
const MAX_LABEL_LEN = 80;
const MAX_SECRET_CHARS = 1_024;
const LEASE_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export interface SecretCryptoAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const defaultCryptoAdapter: SecretCryptoAdapter = {
  isEncryptionAvailable: () => {
    try {
      return typeof safeStorage?.isEncryptionAvailable === "function" && safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  },
  encryptString: (plainText: string) => safeStorage.encryptString(plainText),
  decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
};

export interface PersistedSecretCredential {
  id: string;
  label: string;
  /** 精确 origin（`scheme://host[:port]`，仅 http/https）。 */
  origin: string;
  /** `safeStorage.encryptString` 输出的 base64 密文（绝不明文落盘）。 */
  encPasswordBase64: string;
  oneShot: true;
  createdAt: number;
  updatedAt: number;
}

export interface PublicSecretCredentialSummary {
  id: string;
  label: string;
  origin: string;
  oneShot: true;
  createdAt: number;
  updatedAt: number;
}

interface PersistedSecretStoreFile {
  version: 1;
  credentials: PersistedSecretCredential[];
}

/** 严格规范化测试凭据绑定的 origin（仅允许精确 `http:` 或 `https:` `scheme+host+port`，拒绝路径/查询/userinfo）。 */
export function normalizeExactSecretOrigin(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (u.username || u.password) return undefined;
    if (u.search || u.hash) return undefined;
    if (u.pathname && u.pathname !== "/") return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/** 解析 `cs-secret://<leaseId>` 占位符（非占位符返回 undefined；畸形占位符返回 `{ invalid: true }`）。 */
export function parseSecretLeaseRef(
  value: unknown,
): { kind: "none" } | { kind: "valid"; leaseId: string } | { kind: "invalid" } {
  if (typeof value !== "string" || !value.startsWith(SECRET_LEASE_REF_PREFIX)) {
    return { kind: "none" };
  }
  const rest = value.slice(SECRET_LEASE_REF_PREFIX.length);
  if (!LEASE_ID_RE.test(rest)) return { kind: "invalid" };
  return { kind: "valid", leaseId: rest };
}

/** 深度扫描工具参数对象，检测是否夹带任意 `cs-secret://` 占位符（用于 `fill_form` / `evaluate_script` 等非 `fill` 工具硬拒；深层嵌套 fail-closed）。 */
export function containsSecretLeaseRef(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.includes(SECRET_LEASE_REF_PREFIX);
  if (Array.isArray(value)) return value.some((item) => containsSecretLeaseRef(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      containsSecretLeaseRef(v, depth + 1),
    );
  }
  return false;
}

export class SecretCredentialStore {
  private readonly filePath: string;
  private readonly crypto: SecretCryptoAdapter;
  private loaded = false;
  private loadPromise: Promise<void> | undefined;
  private corruptReadOnly = false;
  private records = new Map<string, PersistedSecretCredential>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts?: { filePath?: string; crypto?: SecretCryptoAdapter }) {
    this.filePath = opts?.filePath ?? join(app.getPath("userData"), BROWSER_SECRET_STORE_FILENAME);
    this.crypto = opts?.crypto ?? defaultCryptoAdapter;
  }

  /** 检查当前平台 keyring / `safeStorage` 是否可用（不可用时 fail-closed 并在 `get_capabilities` 显式暴露）。 */
  isEncryptionAvailable(): boolean {
    return this.crypto.isEncryptionAvailable();
  }

  /**
   * 异步单飞加载密文索引（零同步 fs 阻塞主事件循环，绝不调用 `safeStorage.decryptString()`）：
   * 拒绝 symlink / 非普通文件；损坏或来自未来版本的文件进入只读留证态，绝不静默覆写。
   */
  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.doLoad().finally(() => {
        this.loaded = true;
      });
    }
    return this.loadPromise;
  }

  private async doLoad(): Promise<void> {
    const res = await readPrivateSecretFileSafe(this.filePath);
    if (res.status === "missing") return;
    if (res.status === "rejected") {
      this.corruptReadOnly = true;
      log.warn("browser", "secret store rejected: symlink or non-regular file");
      return;
    }
    try {
      const parsed = JSON.parse(res.content) as Partial<PersistedSecretStoreFile>;
      if (!parsed || parsed.version !== STORE_VERSION || !Array.isArray(parsed.credentials)) {
        this.corruptReadOnly = true;
        log.warn("browser", "secret store corrupt or unsupported version; entering read-only mode");
        return;
      }
      for (const item of parsed.credentials) {
        if (
          !item ||
          typeof item.id !== "string" ||
          typeof item.label !== "string" ||
          typeof item.origin !== "string" ||
          typeof item.encPasswordBase64 !== "string" ||
          !normalizeExactSecretOrigin(item.origin)
        ) {
          continue;
        }
        this.records.set(item.id, {
          id: item.id,
          label: item.label.slice(0, MAX_LABEL_LEN),
          origin: normalizeExactSecretOrigin(item.origin)!,
          encPasswordBase64: item.encPasswordBase64,
          oneShot: true,
          createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
          updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
        });
      }
    } catch (err) {
      this.corruptReadOnly = true;
      log.warn("browser", "secret store parse failed; entering read-only mode", undefined, err);
    }
  }

  /** 只读脱敏摘要列表（绝不含密文或明文）。 */
  async list(): Promise<PublicSecretCredentialSummary[]> {
    await this.load();
    return [...this.records.values()].map(({ id, label, origin, oneShot, createdAt, updatedAt }) => ({
      id,
      label,
      origin,
      oneShot,
      createdAt,
      updatedAt,
    }));
  }

  async getSummary(id: string): Promise<PublicSecretCredentialSummary | undefined> {
    await this.load();
    const rec = this.records.get(id);
    if (!rec) return undefined;
    return {
      id: rec.id,
      label: rec.label,
      origin: rec.origin,
      oneShot: rec.oneShot,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  /** 写入/更新一条一次性 Origin 绑定测试凭据（`safeStorage` 不可用或文件损坏只读时 fail-closed）。 */
  async saveCredential(input: {
    id?: string;
    label: string;
    origin: string;
    secret: string;
  }): Promise<PublicSecretCredentialSummary> {
    await this.load();
    if (this.corruptReadOnly) {
      throw new Error(
        L(
          "测试凭据存储文件已损坏或不可信（只读保护态），请手动移除异常文件后再写入",
          "Secret credential store is in read-only protection mode due to corrupt or untrusted file",
        ),
      );
    }
    if (!this.crypto.isEncryptionAvailable()) {
      throw new Error(
        L(
          "系统安全加密存储（safeStorage / keyring）不可用，拒绝明文保存测试凭据",
          "OS secure storage (safeStorage / keyring) is unavailable; refusing to store test credentials",
        ),
      );
    }
    const origin = normalizeExactSecretOrigin(input.origin);
    if (!origin) {
      throw new Error(
        L(
          "测试凭据 origin 必须为精确的 http(s) scheme+host+port（不含路径/查询/userinfo）",
          "Secret credential origin must be an exact http(s) scheme+host+port (no path/query/userinfo)",
        ),
      );
    }
    const label = input.label.trim().slice(0, MAX_LABEL_LEN);
    if (!label) {
      throw new Error(L("测试凭据 label 不能为空", "Secret credential label cannot be empty"));
    }
    if (typeof input.secret !== "string" || input.secret.length === 0 || input.secret.length > MAX_SECRET_CHARS) {
      throw new Error(
        L(
          `测试凭据长度须在 1–${MAX_SECRET_CHARS} 字符之间`,
          `Secret credential length must be between 1 and ${MAX_SECRET_CHARS} characters`,
        ),
      );
    }
    const id = input.id?.trim() || `cred_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (!this.records.has(id) && this.records.size >= MAX_CREDENTIALS) {
      throw new Error(
        L(`测试凭据数量已达上限 ${MAX_CREDENTIALS}`, `Secret credential limit (${MAX_CREDENTIALS}) reached`),
      );
    }
    const encrypted = this.crypto.encryptString(input.secret);
    const now = Date.now();
    const prev = this.records.get(id);
    const rec: PersistedSecretCredential = {
      id,
      label,
      origin,
      encPasswordBase64: encrypted.toString("base64"),
      oneShot: true,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.records.set(id, rec);
    await this.enqueuePersist();
    return {
      id: rec.id,
      label: rec.label,
      origin: rec.origin,
      oneShot: true,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  async deleteCredential(id: string): Promise<boolean> {
    await this.load();
    if (this.corruptReadOnly) return false;
    if (!this.records.delete(id)) return false;
    await this.enqueuePersist();
    return true;
  }

  /**
   * 同步惰性解密（严格限定在 `assertSecretHostEligible` 紧邻之后、零 `await` 间隔调用）：
   * 复核已加载、精确 origin 匹配且 `safeStorage.isEncryptionAvailable()` 为真；失败即 fail-closed 抛错。
   */
  decryptSecretSync(id: string, expectedOrigin: string): string {
    if (!this.loaded) throw new Error("SECRET_STORE_NOT_LOADED");
    if (!this.crypto.isEncryptionAvailable()) {
      throw new Error("SECRET_STORAGE_UNAVAILABLE");
    }
    const normalized = normalizeExactSecretOrigin(expectedOrigin);
    if (!normalized) throw new Error("SECRET_ORIGIN_MISMATCH");
    const rec = this.records.get(id);
    if (!rec) throw new Error("SECRET_CREDENTIAL_NOT_FOUND");
    if (rec.origin !== normalized) throw new Error("SECRET_ORIGIN_MISMATCH");
    return this.crypto.decryptString(Buffer.from(rec.encPasswordBase64, "base64"));
  }

  private enqueuePersist(): Promise<void> {
    const payload: PersistedSecretStoreFile = {
      version: STORE_VERSION,
      credentials: [...this.records.values()],
    };
    const serialized = JSON.stringify(payload, null, 2);
    const next = this.writeQueue.then(() => writePrivateSecretFileAtomic(this.filePath, serialized));
    this.writeQueue = next.catch(() => undefined);
    return next;
  }
}

export interface ScopedTestLease {
  readonly leaseId: string;
  readonly sessionId: string;
  readonly credentialId: string;
  readonly origin: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly oneShot: true;
  used: boolean;
}

export interface IssueLeaseRequest {
  sessionId: string;
  credentialId: string;
  /** 必须经单次人工弹窗确认才允许签发。 */
  confirmedByUser: boolean;
  /** 纯内存租约 TTL（硬上限 1h）。 */
  ttlMs?: number;
  /** 契约 866 硬禁令：严禁随测试租约持久化或携带证书指纹。 */
  certificateFingerprint?: never;
}

/**
 * 纯内存短 TTL `ScopedTestLeaseManager`（绝不写盘、绝不持久化证书指纹、TTL ≤ 1h）。
 * 注意：租约到期仅阻止新填充，绝不解除已标记的上下文 taint。
 */
export class ScopedTestLeaseManager {
  private readonly leases = new Map<string, ScopedTestLease>();

  constructor(
    private readonly store: SecretCredentialStore,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly assertHostEligible?: () => void,
  ) {}

  async issueLease(req: IssueLeaseRequest & Record<string, unknown>): Promise<{
    leaseId: string;
    placeholder: string;
    origin: string;
    expiresAt: number;
  }> {
    this.assertHostEligible?.();
    if (!req.confirmedByUser) {
      throw new Error(
        L(
          "签发测试凭据租约必须经单次人工弹窗确认",
          "Issuing a test credential lease requires explicit manual user confirmation",
        ),
      );
    }
    if ("certificateFingerprint" in req && req.certificateFingerprint !== undefined) {
      throw new Error(
        L(
          "安全红线（契约 866）：测试租约严禁绑定或持久化证书指纹",
          "Security redline (Contract 866): test leases must never bind or persist certificate fingerprints",
        ),
      );
    }
    if (!this.store.isEncryptionAvailable()) {
      throw new Error(
        L(
          "系统安全加密存储不可用，拒绝签发测试凭据租约",
          "OS secure storage is unavailable; refusing to issue test credential lease",
        ),
      );
    }
    const summary = await this.store.getSummary(req.credentialId);
    // await 后二次复核宿主准入，消除签发期极窄 TOCTOU 窗口
    this.assertHostEligible?.();
    if (!summary) {
      throw new Error(L("未找到指定的测试凭据", "Requested test credential not found"));
    }
    const ttlMs = Math.max(
      1_000,
      Math.min(MAX_SECRET_LEASE_TTL_MS, Math.floor(req.ttlMs ?? DEFAULT_SECRET_LEASE_TTL_MS)),
    );
    const issuedAt = this.nowFn();
    const leaseId = `lease_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const lease: ScopedTestLease = {
      leaseId,
      sessionId: req.sessionId,
      credentialId: summary.id,
      origin: summary.origin,
      issuedAt,
      expiresAt: issuedAt + ttlMs,
      oneShot: true,
      used: false,
    };
    this.leases.set(leaseId, lease);
    return {
      leaseId,
      placeholder: `${SECRET_LEASE_REF_PREFIX}${leaseId}`,
      origin: lease.origin,
      expiresAt: lease.expiresAt,
    };
  }

  /** 解析并校验租约归属、有效期与精确 origin（不解密明文、不消耗 one-shot）。 */
  validateLease(
    leaseId: string,
    sessionId: string,
    currentOrigin: string,
  ):
    | { ok: true; lease: Readonly<ScopedTestLease> }
    | { ok: false; code: "LEASE_NOT_FOUND" | "LEASE_EXPIRED" | "LEASE_USED" | "LEASE_SESSION_MISMATCH" | "LEASE_ORIGIN_MISMATCH" } {
    const lease = this.leases.get(leaseId);
    if (!lease) return { ok: false, code: "LEASE_NOT_FOUND" };
    if (lease.sessionId !== sessionId) return { ok: false, code: "LEASE_SESSION_MISMATCH" };
    if (lease.used) return { ok: false, code: "LEASE_USED" };
    if (this.nowFn() >= lease.expiresAt) {
      this.leases.delete(leaseId);
      return { ok: false, code: "LEASE_EXPIRED" };
    }
    const normalized = normalizeExactSecretOrigin(currentOrigin);
    if (!normalized || lease.origin !== normalized) {
      return { ok: false, code: "LEASE_ORIGIN_MISMATCH" };
    }
    return { ok: true, lease };
  }

  /**
   * 同步执行最终准入复核 → 零 `await` 立即解密并标记 one-shot 已消耗。
   * 若 `assertEligibleBeforeDecrypt()` 抛错，绝不调用 `safeStorage.decryptString()`。
   */
  consumeAndDecryptSync(
    leaseId: string,
    sessionId: string,
    currentOrigin: string,
    assertEligibleBeforeDecrypt: () => void,
  ): { secret: string; origin: string } {
    const verdict = this.validateLease(leaseId, sessionId, currentOrigin);
    if (!verdict.ok) throw new Error(verdict.code);
    assertEligibleBeforeDecrypt();
    const secret = this.store.decryptSecretSync(verdict.lease.credentialId, verdict.lease.origin);
    const mutable = this.leases.get(leaseId);
    if (mutable) mutable.used = true;
    return { secret, origin: verdict.lease.origin };
  }

  revokeSession(sessionId: string): number {
    let n = 0;
    for (const [id, lease] of this.leases) {
      if (lease.sessionId === sessionId) {
        this.leases.delete(id);
        n++;
      }
    }
    return n;
  }

  revokeLease(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }
}
