import { describe, expect, it } from 'vitest';

import { planAcpPermission, type AcpPermissionInput } from './acpPermission';

const options = [
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
];

function input(overrides: Partial<AcpPermissionInput> = {}): AcpPermissionInput {
  return {
    requestId: 'req-1',
    options,
    title: '需要授权',
    turnActive: true,
    autoApprove: false,
    ...overrides,
  };
}

describe('acpPermission：审批决策骨架', () => {
  it('回合外：先取消（不弹卡、不自动放行）', () => {
    expect(planAcpPermission(input({ turnActive: false, autoApprove: true }))).toEqual({
      action: 'cancel',
      reason: 'outside-turn',
    });
  });

  it('自动放行：优先 allow*；无 allow 时退到第一个选项', () => {
    expect(planAcpPermission(input({ autoApprove: true }))).toEqual({
      action: 'auto',
      optionId: 'allow',
      picked: 'allow',
    });
    expect(
      planAcpPermission(input({ autoApprove: true, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }] })),
    ).toEqual({ action: 'auto', optionId: 'deny', picked: 'first' });
  });

  it('自动放行但没有任何选项：auto-no-allow（不返回 ask）', () => {
    expect(planAcpPermission(input({ autoApprove: true, options: [] }))).toEqual({
      action: 'cancel',
      reason: 'auto-no-allow',
    });
  });

  it('非自动放行且无选项：no-options（调用方负责 notice + cancelled）', () => {
    expect(planAcpPermission(input({ options: [] }))).toEqual({ action: 'cancel', reason: 'no-options' });
  });

  it('ask：原样带回 requestId/options/title，body 与 planText 可选', () => {
    expect(planAcpPermission(input({ body: '命令', planText: '计划', toolCallId: 't1' }))).toEqual({
      action: 'ask',
      requestId: 'req-1',
      options,
      title: '需要授权',
      body: '命令',
      planText: '计划',
      toolCallId: 't1',
    });
    expect(planAcpPermission(input())).toEqual({
      action: 'ask',
      requestId: 'req-1',
      options,
      title: '需要授权',
    });
  });

  it('H3 strictAllowOnceOnly：仅唯一 allow_once 自动放行；多 allow_once 或缺失在 unattended 取消、交互转 ask', () => {
    // 1 个 allow_once + 2 个 allow_always → 唯一 allow_once，自动放行
    expect(
      planAcpPermission(
        input({
          autoApprove: true,
          strictAllowOnceOnly: true,
          options: [
            { optionId: 'always-sess', name: 'Always Session', kind: 'allow_always', rawKind: 'allow_always' },
            { optionId: 'once-1', name: 'Allow Once', kind: 'allow_once', rawKind: 'allow_once' },
            { optionId: 'always-perm', name: 'Always', kind: 'allow_always', rawKind: 'allow_always' },
          ],
        }),
      ),
    ).toEqual({ action: 'auto', optionId: 'once-1', picked: 'allow' });

    // 多个 allow_once：交互 yolo 转 ask，无人值守取消（auto-no-allow）
    const multiAllowOnce = [
      { optionId: 'once-a', name: 'Allow A', kind: 'allow_once', rawKind: 'allow_once' },
      { optionId: 'once-b', name: 'Allow B', kind: 'allow_once', rawKind: 'allow_once' },
    ];
    expect(
      planAcpPermission(input({ autoApprove: true, strictAllowOnceOnly: true, options: multiAllowOnce })),
    ).toMatchObject({ action: 'ask', requestId: 'req-1' });
    expect(
      planAcpPermission(input({ autoApprove: true, strictAllowOnceOnly: true, unattended: true, options: multiAllowOnce })),
    ).toEqual({ action: 'cancel', reason: 'auto-no-allow' });

    // 零 allow_once：交互 yolo 转 ask，无人值守取消，空选项返回 no-options
    const onlyAlways = [{ optionId: 'always', name: 'Always', kind: 'allow_always', rawKind: 'allow_always' }];
    expect(
      planAcpPermission(input({ autoApprove: true, strictAllowOnceOnly: true, unattended: true, options: onlyAlways })),
    ).toEqual({ action: 'cancel', reason: 'auto-no-allow' });
    expect(
      planAcpPermission(input({ autoApprove: true, strictAllowOnceOnly: true, unattended: true, options: [] })),
    ).toEqual({ action: 'cancel', reason: 'no-options' });
  });
});
