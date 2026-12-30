/**
 * inlineUpload（B-18）—— `upload_file` 内联 base64 暂存薄适配出口。
 *
 * 全部写盘、目录权限与 TTL 回收已收口至 `artifactBroker.ts`；本文件零 `node:fs` 写盘实现（B5 守卫）。
 */

import {
  INLINE_UPLOAD_TTL_MS,
  cleanupSessionUploads,
  cleanupStagedUpload,
  clearAllStagedUploadTimers,
  stageUploadFile,
  type StageUploadResult,
} from "./artifactBroker";
import {
  decodeInlineUploadBase64,
  INLINE_UPLOAD_MAX_BYTES,
  prevalidateInlineUpload,
  validateInlineFileName,
} from "./inlineUploadArgs";

export {
  INLINE_UPLOAD_MAX_BYTES,
  INLINE_UPLOAD_TTL_MS,
  cleanupSessionUploads,
  cleanupStagedUpload,
  decodeInlineUploadBase64,
  prevalidateInlineUpload,
  validateInlineFileName,
  type StageUploadResult,
};

/** 停止服务或测试收尾时取消所有未触发的暂存清理定时器。 */
export function clearAllInlineUploadTimers(): void {
  clearAllStagedUploadTimers();
}

/** 将 base64 内联上传文件安全暂存至 `<payloadDirOf(sessionId)>/uploads/<randomHex>/<safeName>`。 */
export function stageInlineUpload(
  sessionId: string,
  contentBase64: string,
  fileName: string,
): Promise<StageUploadResult> {
  return stageUploadFile(sessionId, contentBase64, fileName);
}
