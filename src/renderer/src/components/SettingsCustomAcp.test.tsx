// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminCustomAcpStoreSnapshot,
  CustomAcpDiscoveryResult,
  CustomAcpProbeResult,
} from '@shared/customAcp';
import { useCustomAcpStore } from '../store/customAcpStore';
import { SettingsCustomAcp } from './SettingsCustomAcp';

describe('SettingsCustomAcp 自动发现、一键添加与文件浏览', () => {
  let container: HTMLDivElement;
  let root: Root;

  const emptySnap: AdminCustomAcpStoreSnapshot = {
    profiles: [],
    groupAnchor: {},
    encryptionAvailable: true,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useCustomAcpStore.setState({
      snapshot: emptySnap,
      loaded: true,
      loading: false,
      discovered: [],
      discovering: false,
      discoverScannedAt: null,
      probingId: null,
      lastProbeById: {},
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as { cyberslots?: unknown }).cyberslots;
    vi.restoreAllMocks();
  });

  it('挂载自动调用 discover，展示已发现 CLI，一键添加带默认 env 并自动握手测试', async () => {
    const discoveryResult: CustomAcpDiscoveryResult = {
      scannedAt: Date.now(),
      items: [
        {
          id: 'cline',
          label: 'Cline',
          kind: 'popular',
          commandName: 'cline',
          commandPath: '/usr/local/bin/cline',
          resolvedPath: '/usr/local/bin/cline',
          args: ['--acp'],
          defaultEnv: { CLINE_SESSION_BACKEND_MODE: 'local' },
          colorToken: 'cyan',
          runnable: true,
          alreadyAdded: false,
        },
        {
          id: 'codebuddy',
          label: 'CodeBuddy Code',
          kind: 'popular',
          commandName: 'codebuddy',
          commandPath: 'C:\\npm\\codebuddy.cmd',
          args: ['--acp'],
          colorToken: 'blue',
          runnable: false,
          issue: 'shim-unwrapped-rejected',
          alreadyAdded: false,
        },
      ],
    };
    const addedSnap: AdminCustomAcpStoreSnapshot = {
      ...emptySnap,
      profiles: [
        {
          id: 'cline',
          label: 'Cline',
          enabled: true,
          command: '/usr/local/bin/cline',
          args: ['--acp'],
          envMeta: [{ key: 'CLINE_SESSION_BACKEND_MODE', isSet: true }],
          icon: { kind: 'monogram', text: 'CL', colorToken: 'cyan' },
          configRevision: 1,
          status: 'unverified',
        },
      ],
    };
    const probeRes: CustomAcpProbeResult = {
      profileId: 'cline',
      mode: 'handshake',
      status: 'initialized',
      protocolVersion: 1,
      agentName: 'Cline ACP',
      checkedAt: Date.now(),
    };

    const customAcpDiscover = vi.fn().mockResolvedValue(discoveryResult);
    const customAcpUpsert = vi.fn().mockResolvedValue(addedSnap);
    const customAcpProbe = vi.fn().mockResolvedValue(probeRes);
    const customAcpPickExecutable = vi.fn().mockResolvedValue('/opt/bin/codebuddy');

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpDiscover,
        customAcpUpsert,
        customAcpProbe,
        customAcpPickExecutable,
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(customAcpDiscover).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cline');
    expect(container.textContent).toContain('CodeBuddy Code');

    const buttons = [...container.querySelectorAll('button')];
    const quickAddBtn = buttons.find((b) => b.textContent?.trim() === '一键添加');
    expect(quickAddBtn).toBeDefined();

    await act(async () => {
      quickAddBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'cline',
        command: '/usr/local/bin/cline',
        args: ['--acp'],
        envPatch: { set: { CLINE_SESSION_BACKEND_MODE: 'local' } },
      }),
    );
    expect(customAcpProbe).toHaveBeenCalledWith('cline', 'handshake');

    // shim 被拒的候选点「选择真实文件」打开预填表单，点「浏览…」回填路径
    const pickBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '选择真实文件');
    expect(pickBtn).toBeDefined();
    await act(async () => {
      pickBtn!.click();
    });
    const browseBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '浏览…');
    expect(browseBtn).toBeDefined();
    await act(async () => {
      browseBtn!.click();
    });
    expect(customAcpPickExecutable).toHaveBeenCalledTimes(1);
    const inputs = [...container.querySelectorAll('input')];
    expect(inputs.some((i) => i.value === '/opt/bin/codebuddy')).toBe(true);
  });

  it('已配置卡片展示 session 探针返回的模型数与思考深度档数徽章', async () => {
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [
          {
            id: 'qoder-cli',
            label: 'Qoder CLI',
            enabled: true,
            command: 'qoderclicn',
            args: ['--acp'],
            envMeta: [],
            icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
            configRevision: 1,
            status: 'session-ready',
          },
        ],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
      lastProbeById: {
        'qoder-cli': {
          profileId: 'qoder-cli',
          mode: 'session',
          status: 'session-ready',
          modelCount: 3,
          currentModel: 'model-a',
          effortOptions: ['low', 'medium', 'high'],
          currentEffort: 'medium',
          checkedAt: Date.now(),
        },
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });

    expect(container.textContent).toContain('3 个模型');
    expect(container.textContent).toContain('3 档思考深度');
  });

  it('编辑表单支持自定义默认模型与默认思考深度并渲染徽章', async () => {
    const updatedSnap: AdminCustomAcpStoreSnapshot = {
      ...emptySnap,
      profiles: [
        {
          id: 'qoder-cli',
          label: 'Qoder CLI',
          enabled: true,
          command: 'qoderclicn',
          args: ['--acp'],
          defaultModel: 'custom-m1',
          defaultEffort: 'high',
          envMeta: [],
          icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
          configRevision: 1,
          status: 'session-ready',
        },
      ],
    };
    const customAcpUpsert = vi.fn().mockResolvedValue(updatedSnap);
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpUpsert,
      },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [
          {
            id: 'qoder-cli',
            label: 'Qoder CLI',
            enabled: true,
            command: 'qoderclicn',
            args: ['--acp'],
            envMeta: [],
            icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
            configRevision: 1,
            status: 'session-ready',
          },
        ],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
      lastProbeById: {
        'qoder-cli': {
          profileId: 'qoder-cli',
          mode: 'session',
          status: 'session-ready',
          availableModels: [{ id: 'custom-m1', name: 'Custom M1' }],
          effortOptions: ['low', 'high'],
          checkedAt: Date.now(),
        },
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑');
    await act(async () => {
      editBtn!.click();
    });
    const modelInput = container.querySelector('input[placeholder*="留空跟随 CLI 默认；验证会话后可选"]') as HTMLInputElement;
    const effortInput = container.querySelector('input[placeholder="留空跟随 CLI 默认"]') as HTMLInputElement;
    expect(modelInput).toBeTruthy();
    expect(effortInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(modelInput, 'custom-m1');
      modelInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(effortInput, 'high');
      effortInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'qoder-cli',
        defaultModel: 'custom-m1',
        defaultEffort: 'high',
      }),
    );
    expect(container.textContent).toContain('默认：custom-m1');
    expect(container.textContent).toContain('默认档：high');
  });

  it('可清空附加系统提示，safeStorage 不可用时仍可删除既有环境变量', async () => {
    const customAcpUpsert = vi.fn().mockResolvedValue(emptySnap);
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList: vi.fn().mockResolvedValue(emptySnap), customAcpUpsert },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        encryptionAvailable: false,
        profiles: [{
          id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
          systemPrompt: 'OLD-SYSTEM-PROMPT', envMeta: [{ key: 'OLD_SECRET', isSet: true }],
          icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' }, configRevision: 1, status: 'session-ready',
        }],
      },
      loaded: true,
      lastProbeById: {},
    });
    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')!;
    await act(async () => {
      editBtn.click();
    });
    expect(container.textContent).toContain('OLD_SECRET');
    const deleteEnvBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '删除')!;
    await act(async () => {
      deleteEnvBtn.click();
    });
    const promptArea = [...container.querySelectorAll('textarea')].find((el) => el.value === 'OLD-SYSTEM-PROMPT')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(promptArea, '');
      promptArea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存')!;
    await act(async () => {
      saveBtn.click();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: '',
      envPatch: { remove: ['OLD_SECRET'] },
    }));
  });

  it('编辑或同 ID 重建后，迟到的旧探针不会重新写回模型缓存', async () => {
    const deferred = Promise.withResolvers<CustomAcpProbeResult>();
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpProbe: vi.fn().mockReturnValue(deferred.promise) },
    });
    const baseProfile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'session-ready' as const,
    };
    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, profiles: [baseProfile] },
      loaded: true,
      lastProbeById: {},
    });
    const probing = useCustomAcpStore.getState().probe('qoder-cli', 'session');
    useCustomAcpStore.setState((state) => ({
      snapshot: {
        ...state.snapshot,
        profiles: [{ ...baseProfile, generation: 'generation-new', command: 'other-cli' }],
      },
    }));
    deferred.resolve({ profileId: 'qoder-cli', mode: 'session', status: 'session-ready', currentModel: 'stale-model', checkedAt: Date.now() });
    await probing;
    expect(useCustomAcpStore.getState().lastProbeById['qoder-cli']).toBeUndefined();
  });

  it('慢 load 不会倒灌已删除 Profile，同 revision 不同 generation 的探针也会失效', async () => {
    const profile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'session-ready' as const,
    };
    const deferred = Promise.withResolvers<AdminCustomAcpStoreSnapshot>();
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockReturnValue(deferred.promise),
        customAcpDelete: vi.fn().mockResolvedValue({ ...emptySnap, profiles: [] }),
      },
    });
    const loading = useCustomAcpStore.getState().load();
    await useCustomAcpStore.getState().remove('qoder-cli');
    deferred.resolve({ ...emptySnap, profiles: [profile] });
    await loading;
    expect(useCustomAcpStore.getState().snapshot.profiles).toEqual([]);

    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, profiles: [profile] },
      lastProbeById: {
        'qoder-cli': { profileId: 'qoder-cli', mode: 'session', status: 'session-ready', currentModel: 'stale', checkedAt: 1 },
      },
    });
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList: vi.fn().mockResolvedValue({ ...emptySnap, profiles: [{ ...profile, generation: 'generation-new' }] }) },
    });
    await useCustomAcpStore.getState().load();
    expect(useCustomAcpStore.getState().lastProbeById['qoder-cli']).toBeUndefined();
  });

  it('主进程推送先到时，慢 load 不会覆盖订阅快照', async () => {
    const profile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'unverified' as const,
    };
    const deferred = Promise.withResolvers<AdminCustomAcpStoreSnapshot>();
    let pushed: ((snapshot: AdminCustomAcpStoreSnapshot) => void) | undefined;
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockReturnValue(deferred.promise),
        onCustomAcpUpdated: vi.fn().mockImplementation((cb) => {
          pushed = cb;
          return () => undefined;
        }),
      },
    });
    const loading = useCustomAcpStore.getState().load();
    useCustomAcpStore.getState().subscribe();
    const latest = { ...emptySnap, profiles: [{ ...profile, generation: 'generation-new', status: 'session-ready' as const }] };
    pushed!(latest);
    deferred.resolve({ ...emptySnap, profiles: [profile] });
    await loading;
    expect(useCustomAcpStore.getState().snapshot.profiles[0]?.generation).toBe('generation-new');
    expect(useCustomAcpStore.getState().snapshot.profiles[0]?.status).toBe('session-ready');
  });
});
