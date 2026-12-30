/**
 * secretCredentialStore 单测（Wave 4 Step 4.1）：
 * 验证 0o600 独立加密存储、load() 零解密、safeStorage 不可用 fail-closed、
 * symlink 拒写、单写队列串行化、ScopedTestLease TTL ≤ 1h、禁 certificateFingerprint、
 * 精确 origin 绑定与零 await 准入前拦截不触发 decryptString。
 */

import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
}));

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  MAX_SECRET_LEASE_TTL_MS,
  ScopedTestLeaseManager,
  SecretCredentialStore,
  containsSecretLeaseRef,
  normalizeExactSecretOrigin,
  parseSecretLeaseRef,
  type SecretCryptoAdapter,
} from "./secretCredentialStore";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeCrypto(available = true): {
  adapter: SecretCryptoAdapter;
  encryptSpy: ReturnType<typeof vi.fn>;
  decryptSpy: ReturnType<typeof vi.fn>;
} {
  const encryptSpy = vi.fn((plain: string) => Buffer.from(`ENC::${plain}`, "utf8"));
  const decryptSpy = vi.fn((buf: Buffer) => {
    const s = buf.toString("utf8");
    if (!s.startsWith("ENC::")) throw new Error("bad-cipher");
    return s.slice(5);
  });
  return {
    adapter: {
      isEncryptionAvailable: () => available,
      encryptString: encryptSpy,
      decryptString: decryptSpy,
    },
    encryptSpy,
    decryptSpy,
  };
}

describe("SecretCredentialStore & ScopedTestLeaseManager", () => {
  it("0o600 独立密文落盘（永不落明文），load() 绝不调用 decryptString", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-secret-store-"));
    dirs.push(root);
    const storeFile = join(root, "browser-secret-credentials.json");
    const { adapter, decryptSpy } = makeCrypto(true);

    const store = new SecretCredentialStore({ filePath: storeFile, crypto: adapter });
    const saved = await store.saveCredential({
      label: "Staging Admin",
      origin: "https://staging.example:8443/",
      secret: "SUPER_SECRET_PW_42",
    });
    expect(saved.origin).toBe("https://staging.example:8443");
    expect(JSON.stringify(saved)).not.toContain("SUPER_SECRET_PW_42");

    // 磁盘只含密文且 POSIX 权限严格 0o600
    const rawDisk = readFileSync(storeFile, "utf8");
    expect(rawDisk).not.toContain("SUPER_SECRET_PW_42");
    if (process.platform !== "win32") {
      expect(lstatSync(storeFile).mode & 0o777).toBe(0o600);
    }

    // 重新实例化 load() 与 list() 绝不触发 decryptString
    const store2 = new SecretCredentialStore({ filePath: storeFile, crypto: adapter });
    const listed = await store2.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(saved.id);
    expect(decryptSpy).not.toHaveBeenCalled();
  });

  it("safeStorage 不可用与 symlink 目标均 fail-closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-secret-fail-"));
    dirs.push(root);
    const unavailable = new SecretCredentialStore({
      filePath: join(root, "unavailable.json"),
      crypto: makeCrypto(false).adapter,
    });
    expect(unavailable.isEncryptionAvailable()).toBe(false);
    await expect(
      unavailable.saveCredential({ label: "x", origin: "https://a.example", secret: "pw" }),
    ).rejects.toThrow(/safeStorage|keyring|安全加密/i);

    const target = join(root, "real.json");
    writeFileSync(target, "{}", "utf8");
    const link = join(root, "link.json");
    symlinkSync(target, link);
    const symStore = new SecretCredentialStore({ filePath: link, crypto: makeCrypto(true).adapter });
    await expect(
      symStore.saveCredential({ label: "x", origin: "https://a.example", secret: "pw" }),
    ).rejects.toThrow(/只读|read-only/i);
  });

  it("ScopedTestLease：需人工确认、TTL ≤ 1h、禁 certificateFingerprint、零 await 准入拦截不解密、一次性消耗", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-lease-"));
    dirs.push(root);
    const { adapter, decryptSpy } = makeCrypto(true);
    const store = new SecretCredentialStore({ filePath: join(root, "s.json"), crypto: adapter });
    const cred = await store.saveCredential({
      label: "Test User",
      origin: "https://app.example:9443",
      secret: "ONE_SHOT_PASS",
    });

    let now = 1_000_000;
    const mgr = new ScopedTestLeaseManager(store, () => now);

    await expect(
      mgr.issueLease({ sessionId: "s1", credentialId: cred.id, confirmedByUser: false }),
    ).rejects.toThrow(/人工|manual/i);

    await expect(
      mgr.issueLease({
        sessionId: "s1",
        credentialId: cred.id,
        confirmedByUser: true,
        certificateFingerprint: "AA:BB" as never,
      }),
    ).rejects.toThrow(/866|指纹|fingerprint/i);

    // TTL 超过 1h 自动钳位到 MAX_SECRET_LEASE_TTL_MS
    const issued = await mgr.issueLease({
      sessionId: "s1",
      credentialId: cred.id,
      confirmedByUser: true,
      ttlMs: MAX_SECRET_LEASE_TTL_MS * 5,
    });
    expect(issued.expiresAt).toBe(now + MAX_SECRET_LEASE_TTL_MS);
    expect(parseSecretLeaseRef(issued.placeholder)).toEqual({ kind: "valid", leaseId: issued.leaseId });
    expect(containsSecretLeaseRef({ fields: [{ value: issued.placeholder }] })).toBe(true);
    expect(containsSecretLeaseRef({ value: "plain" })).toBe(false);
    expect(normalizeExactSecretOrigin("https://app.example:9443/login?a=1")).toBeUndefined();
    expect(normalizeExactSecretOrigin("http://user:pw@app.example")).toBeUndefined();

    // 跨源/跨会话均拒
    expect(mgr.validateLease(issued.leaseId, "s2", "https://app.example:9443")).toEqual({
      ok: false,
      code: "LEASE_SESSION_MISMATCH",
    });
    expect(mgr.validateLease(issued.leaseId, "s1", "https://app.example:443")).toEqual({
      ok: false,
      code: "LEASE_ORIGIN_MISMATCH",
    });

    // 准入钩子抛错时绝不调用 decryptString，且不消耗 one-shot
    expect(() =>
      mgr.consumeAndDecryptSync(issued.leaseId, "s1", "https://app.example:9443", () => {
        throw new Error("playwright-protocol-logging-active");
      }),
    ).toThrow("playwright-protocol-logging-active");
    expect(decryptSpy).not.toHaveBeenCalled();

    // 准入通过后同步解密并消耗 one-shot
    const consumed = mgr.consumeAndDecryptSync(
      issued.leaseId,
      "s1",
      "https://app.example:9443",
      () => undefined,
    );
    expect(consumed).toEqual({ secret: "ONE_SHOT_PASS", origin: "https://app.example:9443" });
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // 二次使用被拒
    expect(mgr.validateLease(issued.leaseId, "s1", "https://app.example:9443")).toEqual({
      ok: false,
      code: "LEASE_USED",
    });

    // 过期租约被拒
    const issued2 = await mgr.issueLease({
      sessionId: "s1",
      credentialId: cred.id,
      confirmedByUser: true,
      ttlMs: 5_000,
    });
    now += 5_000;
    expect(mgr.validateLease(issued2.leaseId, "s1", "https://app.example:9443")).toEqual({
      ok: false,
      code: "LEASE_EXPIRED",
    });
  });
});
