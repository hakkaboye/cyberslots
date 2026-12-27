import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { log } from '../log/logger';

/** Stale threshold for shadow-git `index.lock`. Long enough to avoid clobbering
 *  a live `git add -A` on a large workspace, short enough to auto-recover promptly
 *  after an unclean exit or killed child. */
export const STALE_INDEX_LOCK_MS = 60_000;

export interface LockPrepResult {
  hadLock: boolean;
  removedStale: boolean;
  blocked: boolean;
  lockPath: string;
}

export interface LockRecoveryResult {
  retryable: boolean;
  blocked: boolean;
}

async function statLockQuiet(
  lockPath: string,
): Promise<{ missing?: boolean; mtimeMs?: number; error?: unknown }> {
  try {
    const st = await lstat(lockPath);
    return { mtimeMs: st.mtimeMs };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { missing: true };
    return { error: err };
  }
}

async function unlinkLockQuiet(
  lockPath: string,
  message: string,
  meta: Record<string, unknown>,
): Promise<boolean> {
  try {
    await unlink(lockPath);
    log.warn('changes', message, meta);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    log.warn('changes', `${message} failed`, meta, err);
    return false;
  }
}

/** Inspect `<gitdir>/index.lock` before running a locking git command inside `ShadowGit.lock(root)`.
 *  Removes stale locks older than `staleMs`, while preserving fresh locks that another process may hold. */
export async function prepareShadowIndexLock(
  gitdir: string,
  root: string,
  staleMs = STALE_INDEX_LOCK_MS,
  now = Date.now(),
): Promise<LockPrepResult> {
  const lockPath = join(gitdir, 'index.lock');
  const probed = await statLockQuiet(lockPath);
  if (probed.missing) return { hadLock: false, removedStale: false, blocked: false, lockPath };
  if (probed.error) {
    log.warn('changes', 'failed to stat shadow git index.lock', { root }, probed.error);
    return { hadLock: true, removedStale: false, blocked: true, lockPath };
  }
  const ageMs = Math.max(0, now - (probed.mtimeMs ?? now));
  if (ageMs < staleMs) {
    return { hadLock: true, removedStale: false, blocked: false, lockPath };
  }
  const removed = await unlinkLockQuiet(lockPath, 'removed stale shadow git index.lock', {
    root,
    ageMs: Math.round(ageMs),
  });
  return removed
    ? { hadLock: false, removedStale: true, blocked: false, lockPath }
    : { hadLock: true, removedStale: false, blocked: true, lockPath };
}

/** Recover after a serialized git command exited non-zero and left `index.lock` on disk.
 *  Removes the lock if it was orphaned by our own child (`!hadLockBefore`) or has aged past `staleMs`. */
export async function recoverFailedShadowIndexLock(
  gitdir: string,
  root: string,
  hadLockBefore: boolean,
  staleMs = STALE_INDEX_LOCK_MS,
  now = Date.now(),
): Promise<LockRecoveryResult> {
  const lockPath = join(gitdir, 'index.lock');
  const probed = await statLockQuiet(lockPath);
  if (probed.missing) return { retryable: false, blocked: false };
  if (probed.error) return { retryable: false, blocked: true };
  const ageMs = Math.max(0, now - (probed.mtimeMs ?? now));
  const ownOrphan = !hadLockBefore;
  if (!ownOrphan && ageMs < staleMs) {
    return { retryable: false, blocked: true };
  }
  const removed = await unlinkLockQuiet(lockPath, 'removed orphaned shadow git index.lock after git failure', {
    root,
    ownOrphan,
    ageMs: Math.round(ageMs),
  });
  return removed ? { retryable: true, blocked: false } : { retryable: false, blocked: true };
}
