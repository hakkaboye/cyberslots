/**
 * buildChannel 单元测试：钉死「缺省 = local、Release 流水线 = release、非法值直接抛错」。
 *
 * 判据被两套 Vite 配置（桌面 / 移动端）消费，错标的后果是设置页把 Release 产物
 * 说成本地构建（或反之）—— 用户正是靠这个徽标分辨自己跑的是哪一版。
 */
import { describe, expect, it } from 'vitest';

import { BUILD_CHANNELS, resolveBuildChannel, resolveDeployChannel } from './buildChannel.mjs';

describe('resolveBuildChannel', () => {
  it('通道枚举只有 local / release 两值', () => {
    expect(BUILD_CHANNELS).toEqual(['local', 'release']);
  });

  it('缺省 = local（本机一切非流水线构建）', () => {
    expect(resolveBuildChannel({})).toBe('local');
    expect(resolveBuildChannel({ CS_BUILD_CHANNEL: '' })).toBe('local');
    expect(resolveBuildChannel({ CS_BUILD_CHANNEL: '   ' })).toBe('local');
  });

  it('Release 流水线显式注入 = release（容忍首尾空白）', () => {
    expect(resolveBuildChannel({ CS_BUILD_CHANNEL: 'release' })).toBe('release');
    expect(resolveBuildChannel({ CS_BUILD_CHANNEL: ' release ' })).toBe('release');
    expect(resolveBuildChannel({ CS_BUILD_CHANNEL: 'local' })).toBe('local');
  });

  it('取值非法直接抛错，绝不静默回落（错标比构建失败更难发现）', () => {
    expect(() => resolveBuildChannel({ CS_BUILD_CHANNEL: 'beta' })).toThrow(/CS_BUILD_CHANNEL 无效/);
    expect(() => resolveBuildChannel({ CS_BUILD_CHANNEL: 'RELEASE' })).toThrow(/CS_BUILD_CHANNEL 无效/);
  });
});

describe('resolveDeployChannel（deploy:all 的 --channel 参数）', () => {
  it('同时支持 --channel=release 与 --channel release 两种写法（文档写的是等号形式）', () => {
    expect(resolveDeployChannel(['--channel=release'], {})).toBe('release');
    expect(resolveDeployChannel(['--channel', 'release'], {})).toBe('release');
    expect(resolveDeployChannel(['--channel=local'], {})).toBe('local');
    expect(resolveDeployChannel(['--ip', '1.2.3.4', '--channel=release'], {})).toBe('release');
  });

  it('未传 --channel 时回落环境变量口径（缺省 local）', () => {
    expect(resolveDeployChannel([], {})).toBe('local');
    expect(resolveDeployChannel([], { CS_BUILD_CHANNEL: 'release' })).toBe('release');
    expect(resolveDeployChannel(['--ip', '1.2.3.4'], { CS_BUILD_CHANNEL: 'release' })).toBe('release');
  });

  it('显式传了 --channel 但缺值/空值必须抛错（绝不静默回落 local 错标部署）', () => {
    expect(() => resolveDeployChannel(['--channel'], {})).toThrow(/缺少取值/);
    expect(() => resolveDeployChannel(['--channel='], {})).toThrow(/缺少取值/);
    expect(() => resolveDeployChannel(['--channel', '--ip', '1.2.3.4'], {})).toThrow(/缺少取值/);
    expect(() => resolveDeployChannel(['--channel=beta'], {})).toThrow(/CS_BUILD_CHANNEL 无效/);
  });
});
