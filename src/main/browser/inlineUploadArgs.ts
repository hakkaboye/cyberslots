/**
 * inlineUploadArgs —— `upload_file` 内联 base64 参数纯校验叶子（L0：零 electron / playwright / fs 依赖）。
 */

import { L } from "../i18n";

/** 内联上传原始解码后最大字节数（5 MiB）。 */
export const INLINE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

const SAFE_FILE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const BASE64_CLEAN_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** 校验内联文件名：严格单段安全字符，禁止路径分隔符、`.`、`..`、控制字符与过长名称。 */
export function validateInlineFileName(
  fileName: unknown,
): { ok: true; safeName: string } | { ok: false; error: string } {
  if (typeof fileName !== "string" || !fileName) {
    return {
      ok: false,
      error: L(
        "upload_file 使用 contentBase64 时需要非空 fileName 参数",
        "upload_file requires non-empty fileName when contentBase64 is provided",
      ),
    };
  }
  if (
    fileName === "." ||
    fileName === ".." ||
    fileName.length > 255 ||
    !SAFE_FILE_NAME_RE.test(fileName)
  ) {
    return {
      ok: false,
      error: L(
        "upload_file 的 fileName 必须是仅含 [A-Za-z0-9._-]（1-255 字符，非 . / ..）的安全文件名",
        "upload_file fileName must be a safe basename matching [A-Za-z0-9._-] (1-255 chars, not . or ..)",
      ),
    };
  }
  return { ok: true, safeName: fileName };
}

/** 校验并解码标准 Base64（拒绝空串、data URI 前缀、非法填充与超过 5 MiB 的载荷）。 */
export function decodeInlineUploadBase64(
  contentBase64: unknown,
): { ok: true; buffer: Buffer } | { ok: false; error: string } {
  if (typeof contentBase64 !== "string") {
    return {
      ok: false,
      error: L(
        "upload_file 使用 fileName 时需要 contentBase64 参数",
        "upload_file requires contentBase64 when fileName is provided",
      ),
    };
  }
  const trimmed = contentBase64.trim();
  if (!trimmed || /^data:/i.test(trimmed)) {
    return {
      ok: false,
      error: L(
        "upload_file 的 contentBase64 需为纯 base64 字符串（不能是空串或 data: URI）",
        "upload_file contentBase64 must be a non-empty raw base64 string (not a data: URI)",
      ),
    };
  }
  const clean = trimmed.replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0 || !BASE64_CLEAN_RE.test(clean)) {
    return {
      ok: false,
      error: L(
        "upload_file 的 contentBase64 格式无效",
        "upload_file contentBase64 is not valid base64",
      ),
    };
  }
  const approxBytes = Math.floor((clean.length * 3) / 4);
  if (approxBytes > INLINE_UPLOAD_MAX_BYTES + 4) {
    return {
      ok: false,
      error: L(
        `upload_file 内联文件超过上限（最大 ${INLINE_UPLOAD_MAX_BYTES} 字节）`,
        `upload_file inline content exceeds ${INLINE_UPLOAD_MAX_BYTES} byte limit`,
      ),
    };
  }
  const buffer = Buffer.from(clean, "base64");
  if (buffer.byteLength > INLINE_UPLOAD_MAX_BYTES) {
    return {
      ok: false,
      error: L(
        `upload_file 内联文件超过上限（${buffer.byteLength} > ${INLINE_UPLOAD_MAX_BYTES} 字节）`,
        `upload_file inline content exceeds limit (${buffer.byteLength} > ${INLINE_UPLOAD_MAX_BYTES} bytes)`,
      ),
    };
  }
  return { ok: true, buffer };
}

/** 审批前内存预校验：检查文件名与 base64 合法性及大小上限，不接触磁盘。 */
export function prevalidateInlineUpload(
  contentBase64: unknown,
  fileName: unknown,
): { ok: true; safeName: string; bytes: number } | { ok: false; error: string } {
  const nameVerdict = validateInlineFileName(fileName);
  if (!nameVerdict.ok) return nameVerdict;
  const dataVerdict = decodeInlineUploadBase64(contentBase64);
  if (!dataVerdict.ok) return dataVerdict;
  return { ok: true, safeName: nameVerdict.safeName, bytes: dataVerdict.buffer.byteLength };
}
