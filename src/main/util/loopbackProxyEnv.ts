/**
 * loopbackProxyEnv — 统一为子进程环境变量注入本地回环代理绕过（127.0.0.1 / localhost / ::1）。
 *
 * 为什么需要（Slice 1 / Batch 2）：
 *   部分用户机器配置了全局 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，若 NO_PROXY 未覆盖
 *   回环地址，内置 MCP Streamable HTTP 网关（http://127.0.0.1:<port>/mcp/...）请求会被
 *   误转发给外部代理并超时或泄露 Bearer token。
 *
 * 跨平台语义：
 *   - 大小写不敏感合并现有 NO_PROXY / no_proxy / No_Proxy 等变体并去重，补齐 127.0.0.1,localhost,::1；
 *   - Windows 下先删除全部大小写变体，只写单一 `NO_PROXY`（防 Node/Go/Rust spawn 键名碰撞）；
 *   - POSIX 下同时写入 `NO_PROXY` 与 `no_proxy`（兼容仅认小写的 curl/undici 与仅认大写的工具）。
 */

const REQUIRED_LOOPBACK_ENTRIES = ['127.0.0.1', 'localhost', '::1'] as const;

export function withLoopbackNoProxy(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const collected: string[] = [];
  const seen = new Set<string>();

  const pushEntry = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(trimmed);
  };

  for (const k of Object.keys(out)) {
    if (k.toLowerCase() !== 'no_proxy') continue;
    const val = out[k];
    if (typeof val === 'string') {
      for (const part of val.split(',')) pushEntry(part);
    }
    delete out[k];
  }

  for (const required of REQUIRED_LOOPBACK_ENTRIES) {
    pushEntry(required);
  }

  const merged = collected.join(',');
  out.NO_PROXY = merged;
  if (platform !== 'win32') {
    out.no_proxy = merged;
  }
  return out;
}
