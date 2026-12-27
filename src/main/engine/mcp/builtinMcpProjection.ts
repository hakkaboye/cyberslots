/**
 * builtinMcpProjection — 全引擎内置 MCP 网关直连模式的纯函数投影器集合。
 *
 * 收口 4 个引擎投影入口（契约 202 / 621 / 750）：
 *   1. `projectDirectAcpHttpServers`  → Antigravity / ACP `session/new.mcpServers`
 *   2. `projectDirectPiServers`       → Pi 扩展 API `pi.registerMcpServer`
 *   3. `projectDirectClaudeConfig`    → Claude `--mcp-config` 私有 0o600 JSON + `MCP_TOOL_TIMEOUT`
 *   4. `projectDirectCodexArgs`       → Codex `-c mcp_servers.*`（`bearer_token_env_var` + `tool_timeout_sec`，零 argv 凭据）
 *
 * 安全红线：所有 4 个投影器前置强制调用 `filterReservedExternalEntries`，剔除与内置 server 名撞车的外部条目。
 */

import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { McpEngineId, McpServerEntry } from '@shared/types';
import {
  mergeMcpServerMaps,
  McpProjectionError,
  registryAcpServers,
  registryClaudeServers,
  tomlScalar,
} from '../../extension/mcpProjection';
import { log } from '../../log/logger';
import { writeJsonAtomic } from '../../util/atomicFile';
import { readMcpServersFile, registryCodexArgsSafe } from '../claude/claudeMcpConfig';
import { mergePiMcpServers, piMcpServersFromRegistry } from '../pi/piMcp';
import type { PiMcpServerSpec } from '../pi/resolvePi';
import type { DirectMcpEndpoint, DirectMcpSessionLease } from './directMcpLease';

const RESERVED_BUILTIN_SERVER_NAMES: ReadonlySet<string> = new Set(Object.values(BUILTIN_MCP_SERVER_NAMES));
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/** 剔除名称落入内置保留集（含当前租约端点名）的外部 MCP 条目，防止外部条目伪装/覆盖内置工具面。 */
export function filterReservedExternalEntries(
  entries: readonly McpServerEntry[],
  extraReservedNames: readonly string[] = [],
  context?: string,
): McpServerEntry[] {
  if (entries.length === 0) return [];
  const reserved = extraReservedNames.length
    ? new Set([...RESERVED_BUILTIN_SERVER_NAMES, ...extraReservedNames])
    : RESERVED_BUILTIN_SERVER_NAMES;
  const out: McpServerEntry[] = [];
  for (const entry of entries) {
    if (reserved.has(entry.name)) {
      log.warn('extension.mcp', 'external MCP entry collides with reserved builtin server name, skipped', {
        name: entry.name,
        ...(context ? { context } : {}),
      });
      continue;
    }
    out.push(entry);
  }
  return out;
}

function leaseReservedNames(lease: DirectMcpSessionLease): string[] {
  return lease.endpoints.map((e) => e.serverName);
}

/** 1. ACP（Antigravity 等）：内置 Streamable HTTP + 过滤后的用户外部注册表条目。 */
export function projectDirectAcpHttpServers(
  lease: DirectMcpSessionLease,
  externalEntries: readonly McpServerEntry[],
  engine: McpEngineId = 'antigravity',
): McpServer[] {
  const filtered = filterReservedExternalEntries(externalEntries, leaseReservedNames(lease), engine);
  const builtinHttp: McpServer[] = lease.endpoints.map((ep) => ({
    type: 'http',
    name: ep.serverName,
    url: ep.url,
    headers: [{ name: 'Authorization', value: `Bearer ${ep.token}` }],
  }));
  return [...builtinHttp, ...registryAcpServers(filtered, engine)];
}

/** 2. Pi：内置 Streamable HTTP（`exposure: 'direct'` + 精确秒级超时）+ 过滤后的外部条目。 */
export function projectDirectPiServers(
  lease: DirectMcpSessionLease,
  externalEntries: readonly McpServerEntry[],
): PiMcpServerSpec[] {
  const filtered = filterReservedExternalEntries(externalEntries, leaseReservedNames(lease), 'pi');
  const builtin: PiMcpServerSpec[] = lease.endpoints.map((ep) => ({
    name: ep.serverName,
    config: {
      url: ep.url,
      headers: { Authorization: `Bearer ${ep.token}` },
      exposure: 'direct',
      timeout: Math.ceil(ep.clientTimeoutMs / 1000),
    },
  }));
  return mergePiMcpServers(builtin, piMcpServersFromRegistry(filtered));
}

export interface DirectClaudeConfigResult {
  readonly mcpConfigPath: string | undefined;
  readonly ownedMcpConfigPath: string | undefined;
  readonly serverNames: string[] | undefined;
  readonly mcpToolTimeoutMs: number | undefined;
}

/**
 * 3. Claude：`--mcp-config` 私有 JSON（`0o600`）合并。
 *    源序严格锁定：内置 HTTP（第一源）→ `'user'`（`legacyPath`）→ `'ext'`（过滤后外部注册表）。
 *    文件名：`claude-mcp-${sessionId}.e${adapterEpoch}-${leaseSeq}.json`（无前缀碰撞）。
 */
export async function projectDirectClaudeConfig(input: {
  readonly lease: DirectMcpSessionLease;
  readonly legacyPath?: string;
  readonly mcpEntries: readonly McpServerEntry[];
  readonly userDataDir: string;
  readonly sessionId: string;
  readonly adapterEpoch: number;
  readonly leaseSeq: number;
}): Promise<DirectClaudeConfigResult> {
  const filtered = filterReservedExternalEntries(input.mcpEntries, leaseReservedNames(input.lease), 'claude');
  const registryServers = registryClaudeServers(filtered);
  const haveRegistry = Object.keys(registryServers).length > 0;
  const haveBuiltin = input.lease.endpoints.length > 0;
  const mcpToolTimeoutMs = haveBuiltin
    ? Math.max(...input.lease.endpoints.map((ep) => ep.clientTimeoutMs))
    : undefined;

  if (!haveBuiltin && !haveRegistry) {
    return {
      mcpConfigPath: input.legacyPath,
      ownedMcpConfigPath: undefined,
      serverNames: undefined,
      mcpToolTimeoutMs,
    };
  }

  const sources: Array<{ origin: string; servers: Record<string, unknown> }> = [];
  if (haveBuiltin) {
    const builtinMap: Record<string, unknown> = {};
    for (const ep of input.lease.endpoints) {
      builtinMap[ep.serverName] = {
        type: 'http',
        url: ep.url,
        headers: { Authorization: `Bearer ${ep.token}` },
      };
    }
    sources.push({ origin: 'builtin', servers: builtinMap });
  }
  if (input.legacyPath) {
    const legacy = readMcpServersFile(input.legacyPath, input.sessionId);
    if (legacy) sources.push({ origin: 'user', servers: legacy });
  }
  if (haveRegistry) sources.push({ origin: 'ext', servers: registryServers });

  const { merged, renames } = mergeMcpServerMaps(sources);
  for (const r of renames) {
    log.warn('extension.mcp', 'mcp server name conflict renamed', {
      from: r.from,
      to: r.to,
      origin: r.origin,
      sessionId: input.sessionId,
    });
  }
  const dir = join(input.userDataDir, 'claude-mcp');
  await mkdir(dir, { recursive: true });
  // 仅在包含内置网关端点（含 Bearer token）时拦截撤销；纯外部/legacyPath 无网关凭据不应被误杀。
  if (haveBuiltin && input.lease.isRevoked()) {
    return {
      mcpConfigPath: undefined,
      ownedMcpConfigPath: undefined,
      serverNames: undefined,
      mcpToolTimeoutMs: undefined,
    };
  }
  const file = join(dir, `claude-mcp-${input.sessionId}.e${input.adapterEpoch}-${input.leaseSeq}.json`);
  await writeJsonAtomic(file, { mcpServers: merged }, { mode: 0o600 });
  if (haveBuiltin && input.lease.isRevoked()) {
    await rm(file, { force: true }).catch(() => undefined);
    return {
      mcpConfigPath: undefined,
      ownedMcpConfigPath: undefined,
      serverNames: undefined,
      mcpToolTimeoutMs: undefined,
    };
  }
  return {
    mcpConfigPath: file,
    ownedMcpConfigPath: file,
    serverNames: Object.keys(merged),
    mcpToolTimeoutMs,
  };
}

function codexTokenEnvVarForEndpoint(ep: DirectMcpEndpoint): string {
  const sanitized = ep.id.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  if (!sanitized.replace(/^_+|_+$/g, '')) {
    throw new McpProjectionError(`Invalid codex MCP token env var name derived from endpoint id "${ep.id}"`);
  }
  const envVar = `CYBERSLOTS_MCP_TOKEN_${sanitized}`;
  if (!ENV_VAR_NAME_RE.test(envVar)) {
    throw new McpProjectionError(`Invalid codex MCP token env var name derived from endpoint id "${ep.id}"`);
  }
  return envVar;
}

/**
 * 4. Codex：内置端点走 `url` + `bearer_token_env_var` + `tool_timeout_sec`（零 argv 凭据泄漏，守契约 750）；
 *    外部条目独立预算走 `registryCodexArgsSafe(filtered)`。
 */
export function projectDirectCodexArgs(
  lease: DirectMcpSessionLease,
  externalEntries: readonly McpServerEntry[],
): { args: string[]; env: Record<string, string> } {
  const filtered = filterReservedExternalEntries(externalEntries, leaseReservedNames(lease), 'codex');
  const args: string[] = [];
  const env: Record<string, string> = {};
  const usedEnvVars = new Set<string>();
  for (const ep of lease.endpoints) {
    const envVar = codexTokenEnvVarForEndpoint(ep);
    if (usedEnvVars.has(envVar)) {
      throw new McpProjectionError(`Duplicate codex MCP token env var "${envVar}" in lease`);
    }
    usedEnvVars.add(envVar);
    env[envVar] = ep.token;
    const key = ep.serverName;
    args.push(
      '-c',
      `mcp_servers.${key}.url=${tomlScalar(ep.url)}`,
      '-c',
      `mcp_servers.${key}.bearer_token_env_var=${tomlScalar(envVar)}`,
      '-c',
      `mcp_servers.${key}.tool_timeout_sec=${Math.ceil(ep.clientTimeoutMs / 1000)}`,
    );
  }
  const externalArgs = registryCodexArgsSafe(filtered);
  if (externalArgs.length > 0) {
    args.push(...externalArgs);
  }
  return { args, env };
}
