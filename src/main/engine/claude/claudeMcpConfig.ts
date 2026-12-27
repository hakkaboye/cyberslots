import { readFileSync } from 'node:fs';
import type { McpServerEntry } from '@shared/types';

import { McpProjectionError, registryCodexArgs } from '../../extension/mcpProjection';
import { log } from '../../log/logger';
import { parseClaudePlainJson } from './dialect/wireParse';

export function readMcpServersFile(path: string, sessionId: string): Record<string, unknown> | undefined {
  try {
    const parsed = parseClaudePlainJson<{ mcpServers?: Record<string, unknown> }>(readFileSync(path, 'utf8'));
    return parsed.mcpServers ?? {};
  } catch (err) {
    log.warn('extension.mcp', 'user claudeMcpConfig parse failed, skipped', { path, sessionId }, err);
    return undefined;
  }
}

export function registryCodexArgsSafe(entries: McpServerEntry[]): string[] {
  if (!entries.length) return [];
  try {
    const { args, skipped } = registryCodexArgs(entries);
    for (const s of skipped) log.warn('extension.mcp', 'mcp server skipped for codex', { name: s.name, reason: s.reason });
    return args;
  } catch (err) {
    if (err instanceof McpProjectionError) {
      log.error('extension.mcp', 'registry codex mcp args exceed budget, degraded off', { detail: err.message });
      return [];
    }
    throw err;
  }
}
