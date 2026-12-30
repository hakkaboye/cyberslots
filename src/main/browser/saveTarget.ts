/**
 * saveTarget —— 构造与锁内重验落盘目标安全快照（纯只读 stat，不执行任何写盘）。
 */

import { lstat } from "node:fs/promises";
import { dirname } from "node:path";

import type { SaveTargetLike } from "../infra/approvalGate";
import { realpathResolved } from "../fs/guard";
import { isPathWithin } from "../util/pathFlavor";

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
}

async function parentDevInoOf(targetPath: string): Promise<string | undefined> {
  try {
    const st = await lstat(dirname(targetPath));
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

/** 基于已准入的规范化路径与会话隔离载荷目录构造 `SaveTargetLike` 快照。 */
export async function buildSaveTarget(
  canonicalRealPath: string,
  isolatedRoot: string,
): Promise<SaveTargetLike> {
  let isolated = false;
  if (isolatedRoot && isolatedRoot.trim()) {
    try {
      const realIso = realpathResolved(isolatedRoot);
      isolated = isPathWithin(canonicalRealPath, realIso);
    } catch {
      isolated = false;
    }
  }
  const [exists, parentDevIno] = await Promise.all([
    pathExistsAsync(canonicalRealPath),
    parentDevInoOf(canonicalRealPath),
  ]);
  return {
    canonicalRealPath,
    isolated,
    exists,
    parentDevIno,
  };
}

/** 锁内二次复核：重验目标文件当前是否存在与父目录身份，防止审批至执行间隙出现覆写漂移。 */
export async function refreshSaveTarget(prev: SaveTargetLike): Promise<SaveTargetLike> {
  const [exists, parentDevIno] = await Promise.all([
    pathExistsAsync(prev.canonicalRealPath),
    parentDevInoOf(prev.canonicalRealPath),
  ]);
  return {
    ...prev,
    exists,
    parentDevIno,
  };
}
