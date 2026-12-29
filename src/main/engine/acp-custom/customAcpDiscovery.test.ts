import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findSensitiveCustomAcpArg,
  isForbiddenCustomAcpEnvKey,
  isValidCustomAcpProfileId,
} from '@shared/customAcp';
import {
  BUILT_IN_ENGINE_EXCLUDED_COMMANDS,
  CUSTOM_ACP_CATALOG_PRESETS,
} from '@shared/customAcpCatalog';
import { BUILT_IN_ENGINE_IDS } from '@shared/engines';
import { discoverLocalCustomAcp } from './discoverCustomAcp';

function makeExe(dir: string, name: string, body = '#!/bin/sh\nexit 0\n'): string {
  const full = join(dir, name);
  writeFileSync(full, body, 'utf8');
  if (process.platform !== 'win32') chmodSync(full, 0o755);
  return full;
}

describe('CUSTOM_ACP_CATALOG_PRESETS 目录卫生', () => {
  it('零内置 8 引擎冲突、零 npx/uvx、零敏感参数或黑名单 env', () => {
    const seenIds = new Set<string>();
    const builtInIds = new Set<string>(BUILT_IN_ENGINE_IDS);
    for (const preset of CUSTOM_ACP_CATALOG_PRESETS) {
      expect(seenIds.has(preset.id), `duplicate id: ${preset.id}`).toBe(false);
      seenIds.add(preset.id);
      expect(builtInIds.has(preset.id), `built-in collision: ${preset.id}`).toBe(false);
      expect(isValidCustomAcpProfileId(preset.id), `invalid id: ${preset.id}`).toBe(true);
      expect(preset.commands.length).toBeGreaterThan(0);
      for (const cmd of preset.commands) {
        expect(cmd).not.toBe('npx');
        expect(cmd).not.toBe('uvx');
        expect(BUILT_IN_ENGINE_EXCLUDED_COMMANDS.has(cmd.toLowerCase()), `excluded cmd: ${cmd}`).toBe(false);
      }
      expect(findSensitiveCustomAcpArg(preset.args), `sensitive arg in ${preset.id}`).toBeUndefined();
      if (preset.defaultEnv) {
        for (const key of Object.keys(preset.defaultEnv)) {
          expect(isForbiddenCustomAcpEnvKey(key), `forbidden env ${key} in ${preset.id}`).toBe(false);
        }
      }
    }
  });
});

describe('discoverLocalCustomAcp 本机只读自动发现', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cyberslots-acp-discover-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('按优先级发现预设 CLI、第二梯队、启发式 *-acp，并排除内置引擎相关命令', async () => {
    const binDir = join(rootDir, 'bin');
    const altDir = join(rootDir, 'alt');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(altDir, { recursive: true });

    // Qoder 双命令同时存在时优先 qoderclicn
    const qoderCn = makeExe(binDir, 'qoderclicn');
    makeExe(altDir, 'qodercli');
    // 第二梯队专用包装器
    makeExe(binDir, 'amp-acp');
    // 启发式匹配
    makeExe(binDir, 'my-custom-acp');
    // 内置引擎 ACP 包装器必须被排除
    makeExe(binDir, 'claude-acp');
    makeExe(binDir, 'codex-acp');
    makeExe(binDir, 'agy_acp_server');
    // 非可执行文件应忽略
    const nonExec = join(binDir, 'fake-acp');
    writeFileSync(nonExec, 'not executable', 'utf8');
    if (process.platform !== 'win32') chmodSync(nonExec, 0o644);

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      extraDirs: [altDir],
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });

    const ids = res.items.map((item) => item.id);
    expect(ids).toContain('qoder-cli');
    expect(ids).toContain('amp-acp');
    expect(ids).toContain('my-custom-acp');

    const qoder = res.items.find((item) => item.id === 'qoder-cli')!;
    expect(qoder.kind).toBe('popular');
    expect(qoder.commandName).toBe('qoderclicn');
    expect(qoder.commandPath).toBe(qoderCn);
    expect(qoder.args).toEqual(['--acp']);
    expect(qoder.runnable).toBe(true);
    expect(qoder.alreadyAdded).toBe(false);

    const amp = res.items.find((item) => item.id === 'amp-acp')!;
    expect(amp.kind).toBe('registry');
    expect(amp.args).toEqual([]);

    const heuristic = res.items.find((item) => item.id === 'my-custom-acp')!;
    expect(heuristic.kind).toBe('heuristic');
    expect(heuristic.args).toEqual([]);

    // 内置 8 引擎绝不误现
    expect(res.items.some((item) => ['claude-acp', 'codex-acp', 'agy_acp_server'].includes(item.commandName))).toBe(false);
    if (process.platform !== 'win32') {
      expect(res.items.some((item) => item.commandName === 'fake-acp')).toBe(false);
    }
  });

  it('按 id / 裸命令 / 绝对路径准确标记 alreadyAdded', async () => {
    const binDir = join(rootDir, 'bin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    makeExe(binDir, 'codebuddy');
    const goosePath = makeExe(binDir, 'goose');
    makeExe(binDir, 'devin');

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir },
      skipFallbackDirs: true,
      existingProfiles: [
        { id: 'my-cb', command: 'codebuddy' },
        { id: 'my-goose', command: goosePath },
      ],
      platform: process.platform === 'win32' ? 'win32' : 'linux',
    });

    const cb = res.items.find((item) => item.id === 'codebuddy')!;
    const goose = res.items.find((item) => item.id === 'goose')!;
    const devin = res.items.find((item) => item.id === 'devin')!;
    expect(cb.alreadyAdded).toBe(true);
    expect(cb.existingProfileId).toBe('my-cb');
    expect(goose.alreadyAdded).toBe(true);
    expect(goose.existingProfileId).toBe('my-goose');
    expect(devin.alreadyAdded).toBe(false);
  });

  it('Windows 复杂 shim 无法安全解包时如实标注 runnable: false 与 shim-unwrapped-rejected', async () => {
    const binDir = join(rootDir, 'winbin');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(binDir, { recursive: true });
    // 包含自定义 SET 环境变量的 .cmd shim 会被 strictShimUnwrap / hasCustomShimEnvironment 拒绝
    writeFileSync(
      join(binDir, 'codebuddy.cmd'),
      '@echo off\r\nSET SECRET_FLAG=1\r\nnode "%~dp0\\cli.js" %*\r\n',
      'utf8',
    );

    const res = await discoverLocalCustomAcp({
      env: { PATH: binDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });

    const cb = res.items.find((item) => item.id === 'codebuddy');
    expect(cb).toBeDefined();
    expect(cb!.runnable).toBe(false);
    expect(cb!.issue).toBe('shim-unwrapped-rejected');
  });

  it('Grok Build 排除同名不兼容包 @vibe-kit/grok-cli，命中官方 @xai-official/grok 或官方原生 grok 二进制', async () => {
    const { mkdirSync } = await import('node:fs');
    const npmDir = join(rootDir, 'npm');
    const vibePkgDir = join(npmDir, 'node_modules', '@vibe-kit', 'grok-cli');
    mkdirSync(join(vibePkgDir, 'dist'), { recursive: true });
    writeFileSync(join(vibePkgDir, 'package.json'), JSON.stringify({ name: '@vibe-kit/grok-cli', version: '0.0.34' }), 'utf8');
    writeFileSync(join(vibePkgDir, 'dist', 'index.js'), '// no acp\n', 'utf8');
    writeFileSync(
      join(npmDir, 'grok.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@vibe-kit\\grok-cli\\dist\\index.js" %*\r\n',
      'utf8',
    );

    // 仅有 @vibe-kit/grok-cli 时不得误识别为 Grok Build
    const onlyVibe = await discoverLocalCustomAcp({
      env: { PATH: npmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(onlyVibe.items.find((item) => item.id === 'grok')).toBeUndefined();

    // 后续 PATH 中存在官方原生 grok.exe 时应跳过 @vibe-kit/grok-cli 并命中官方二进制
    const officialBin = join(rootDir, 'official-grok');
    mkdirSync(officialBin, { recursive: true });
    const nativeGrok = makeExe(officialBin, 'grok.exe', 'MZ');
    const withOfficial = await discoverLocalCustomAcp({
      env: { PATH: `${npmDir};${officialBin}`, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const grokNative = withOfficial.items.find((item) => item.id === 'grok');
    expect(grokNative).toBeDefined();
    expect(grokNative!.commandPath).toBe(nativeGrok);

    // 官方 npm 包 @xai-official/grok 应正常匹配
    const xaiNpmDir = join(rootDir, 'xai-npm');
    const xaiPkgDir = join(xaiNpmDir, 'node_modules', '@xai-official', 'grok');
    mkdirSync(join(xaiPkgDir, 'dist'), { recursive: true });
    writeFileSync(join(xaiPkgDir, 'package.json'), JSON.stringify({ name: '@xai-official/grok', version: '1.0.0' }), 'utf8');
    writeFileSync(join(xaiPkgDir, 'dist', 'cli.js'), '// acp\n', 'utf8');
    writeFileSync(
      join(xaiNpmDir, 'grok.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\@xai-official\\grok\\dist\\cli.js" %*\r\n',
      'utf8',
    );
    const withXaiNpm = await discoverLocalCustomAcp({
      env: { PATH: xaiNpmDir, PATHEXT: '.EXE;.CMD' },
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    expect(withXaiNpm.items.find((item) => item.id === 'grok')?.runnable).toBe(true);
  });

  it('MiniMax Code 存在随附 Node 运行时时在发现结果透出 detectedNodeRuntime', async () => {
    const { mkdirSync } = await import('node:fs');
    const minimaxRoot = join(rootDir, '.minimax-code');
    const pkgDir = join(minimaxRoot, 'node_modules', '@minimax-ai', 'code', 'dist');
    const runtimeDir = join(minimaxRoot, 'runtime', 'node-v22.19.0-win-x64');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(pkgDir, 'cli.js'), '// minimax\n', 'utf8');
    const bundledNode = makeExe(runtimeDir, 'node.exe', 'MZ');
    writeFileSync(
      join(minimaxRoot, 'mcode.cmd'),
      '@ECHO off\r\nnode "%~dp0\\node_modules\\@minimax-ai\\code\\dist\\cli.js" %*\r\n',
      'utf8',
    );

    const res = await discoverLocalCustomAcp({
      env: { PATH: minimaxRoot, PATHEXT: '.EXE;.CMD' },
      homeDir: rootDir,
      skipFallbackDirs: true,
      existingProfiles: [],
      platform: 'win32',
    });
    const mcode = res.items.find((item) => item.id === 'mcode');
    expect(mcode).toBeDefined();
    expect(mcode!.runnable).toBe(true);
    expect(mcode!.detectedNodeRuntime).toBe(bundledNode);
  });
});
