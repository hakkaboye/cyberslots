/**
 * payloadSpill —— 大载荷落盘薄适配出口（实际安全写盘与 LRU 淘汰已全部收口至 `artifactBroker.ts`）。
 *
 * 保持 `createPayloadSpiller` / `payloadDirOf` / `writePayloadFile` / `writeBinaryPayloadFile` /
 * `prunePayloadDir` / `ensureSafePayloadDir` 测试兼容出口，本文件零 `node:fs` 写盘实现（B5 守卫）。
 */

import {
  PAYLOAD_KEEP_PER_SESSION,
  ensureSafePayloadDir,
  payloadDirOf,
  prunePayloadDir,
  spillBinary,
  spillOrInline,
  writeBinaryPayloadFile,
  writePayloadFile,
  type BinaryPayloadSpill,
  type BinaryPayloadWriteOptions,
  type BinaryPayloadWriter,
  type MaybePromise,
  type PayloadBinaryExtension,
  type PayloadWriteOptions,
  type PayloadWriter,
} from "./artifactBroker";

export {
  PAYLOAD_KEEP_PER_SESSION,
  ensureSafePayloadDir,
  payloadDirOf,
  prunePayloadDir,
  writeBinaryPayloadFile,
  writePayloadFile,
  type BinaryPayloadSpill,
  type BinaryPayloadWriteOptions,
  type BinaryPayloadWriter,
  type MaybePromise,
  type PayloadBinaryExtension,
  type PayloadWriteOptions,
  type PayloadWriter,
};

export interface PayloadSpillerDeps {
  /** 完整载荷写盘；缺省 = `ArtifactBroker.writePayloadFile`。 */
  write?: PayloadWriter;
  /** 原生二进制写盘；独立于文本 writer。 */
  writeBinary?: BinaryPayloadWriter;
}

export interface PayloadSpiller {
  /** 大载荷落盘判定（委托 `ArtifactBroker.spillOrInline`；兼容同步测试桩与异步生产实现）。 */
  spillPayloadResult(
    sessionId: string,
    tool: string,
    text: string,
    headMaxChars: number,
    opts?: PayloadWriteOptions,
  ): MaybePromise<string | undefined>;
}

export interface BinaryPayloadSpiller extends PayloadSpiller {
  /** 已由调用方判定超 inline 预算的原生二进制落盘（委托 `ArtifactBroker.spillBinary`）。 */
  spillBinaryPayload(
    sessionId: string,
    tool: string,
    data: Buffer,
    opts: BinaryPayloadWriteOptions,
  ): MaybePromise<BinaryPayloadSpill | undefined>;
}

export function createPayloadSpiller(
  deps: PayloadSpillerDeps = {},
): BinaryPayloadSpiller {
  const write = deps.write ?? writePayloadFile;
  const writeBinary = deps.writeBinary ?? writeBinaryPayloadFile;
  return {
    spillPayloadResult(sessionId, tool, text, headMaxChars, opts) {
      return spillOrInline(sessionId, tool, text, {
        headMaxChars,
        writer: write,
        ...(opts?.ext !== undefined ? { ext: opts.ext } : {}),
        ...(opts?.pageId ? { pageId: opts.pageId } : {}),
      });
    },
    spillBinaryPayload(sessionId, tool, data, opts) {
      return spillBinary(sessionId, tool, data, opts, writeBinary);
    },
  };
}
