/// <reference types="vite/client" />

declare const __BUILD_AT__: string;
/** 手机端版本号（真源 = 仓库根 package.json，`mobile/vite.config.ts` 注入）。 */
declare const __APP_VERSION__: string;
/** 构建来源通道（`local` / `release`；口径真源 = `scripts/lib/buildChannel.mjs`）。 */
declare const __BUILD_CHANNEL__: string;

declare module 'jsqr' {
  export interface QRCode {
    data: string;
  }
  export default function jsQR(data: Uint8ClampedArray, width: number, height: number): QRCode | null;
}
