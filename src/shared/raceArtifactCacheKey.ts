import type { AuditorRole } from './raceAuditRoles';

export interface RaceArtifactCacheKeyOptions {
  subRole?: AuditorRole;
  round?: number;
  version?: number;
  fingerprint?: string;
}

/**
 * 赛马按需产物缓存键唯一真源（桌面与手机共用）。
 * - 缺省 `version`/`fingerprint` 时保持 `${raceId}:${kind}${sub}${round}` 兼容形态；
 * - 显式传入 `version`/`fingerprint` 时追加版本/指纹后缀，防旧版缓存串台。
 */
export function raceArtifactCacheKey(
  raceId: string,
  kind: string,
  opts?: RaceArtifactCacheKeyOptions,
): string {
  const sub = opts?.subRole ? `:${opts.subRole}` : '';
  const round = opts?.round !== undefined ? `@r${opts.round}` : '';
  const version = opts?.version !== undefined ? `@v${opts.version}` : '';
  const fp = opts?.fingerprint ? `#${opts.fingerprint}` : '';
  return `${raceId}:${kind}${sub}${round}${version}${fp}`;
}
