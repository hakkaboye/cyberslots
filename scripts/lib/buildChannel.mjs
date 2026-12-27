/**
 * 构建来源通道（local / release）—— 桌面与移动端两套 Vite 配置共用的单一真源。
 *
 * 为什么需要：同一个版本号既有本机构建产物、也有 Release 流水线产物，光看版本号
 * 分不清「我跑的到底是哪一版」。故在构建期把来源打进产物（`__BUILD_CHANNEL__`），
 * 手机端设置页据此显示「本地构建 / Release」。
 *
 * 口径（唯一）：`CS_BUILD_CHANNEL=release` 由 Release 流水线
 * （`.github/workflows/release.yml` 的 `build-win` / `build-linux` / `build-mac` 打包 job 级 env，
 * 不挂在 workflow 顶层以免污染 `verify` 单测）显式注入；缺省 = `local`
 * （本机 `npm run build` / `pack:dir` / `deploy:lan` / `deploy:all` 等一切非流水线构建）。
 * `deploy:all` 也支持 `--channel=release` / `--channel release` 显式把公共 VPS 的 PWA 标成 Release
 * （见 resolveDeployChannel）。取值非法直接抛错：静默回落会把 Release 产物错标成本地构建（或反之），
 * 比构建失败更难发现。
 */

export const BUILD_CHANNELS = ['local', 'release'];

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'local' | 'release'}
 */
export function resolveBuildChannel(env = process.env) {
  const raw = typeof env?.CS_BUILD_CHANNEL === 'string' ? env.CS_BUILD_CHANNEL.trim() : '';
  if (!raw) return 'local';
  if (BUILD_CHANNELS.includes(raw)) return raw;
  throw new Error(`CS_BUILD_CHANNEL 无效：${raw}（只接受 ${BUILD_CHANNELS.join(' / ')}）`);
}

/**
 * 解析 `deploy-all.mjs` 的 `--channel` 参数：同时支持 `--channel=release` 与 `--channel release`。
 * 显式传了 `--channel` 但缺值 / 空值直接抛错（绝不静默回落 local —— 否则会静默错标 Release 部署）。
 * 未传参时回落到环境变量口径（`CS_BUILD_CHANNEL`，缺省 local）。
 *
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'local' | 'release'}
 */
export function resolveDeployChannel(argv = [], env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  let sawFlag = false;
  let raw;
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === '--channel') {
      sawFlag = true;
      raw = list[i + 1];
      i += 1;
    } else if (typeof arg === 'string' && arg.startsWith('--channel=')) {
      sawFlag = true;
      raw = arg.slice('--channel='.length);
    }
  }
  if (!sawFlag) return resolveBuildChannel(env);
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.startsWith('--')) {
    throw new Error('--channel 缺少取值（只接受 --channel=local / --channel=release）');
  }
  return resolveBuildChannel({ CS_BUILD_CHANNEL: trimmed });
}
