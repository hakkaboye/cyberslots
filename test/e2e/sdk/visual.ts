import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from 'playwright-core';

import { recordArtifact } from '../../../scripts/harness/recorder.mjs';
import { comparePngBuffers } from '../../../scripts/harness/visual-diff.mjs';
import type { Harness } from './harness';

export interface VisualMask {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualCheckResult {
  file: string;
  baselineStatus: 'matched' | 'mismatch' | 'no-baseline';
  diffRatio?: number;
  changedPixels?: number;
  diffFile?: string;
}

/**
 * 截取视觉证据 PNG 并登记进 manifest（相对路径 + size + sha256）；
 * 若显式传入 baselineDir 且存在同名基线 PNG，则自动做像素差异比对（并可在 mismatch 时产出 diff PNG）。
 * 不强绑跨 OS 字体差异敏感的提交态黄金图；仅在显式提供同平台基线目录时触发像素阻断。
 */
export async function captureVisualEvidence(
  harness: Harness,
  run: Parameters<typeof recordArtifact>[0],
  name: string,
  options: {
    action?: string;
    baselineDir?: string;
    maxDiffRatio?: number;
    channelTolerance?: number;
    masks?: VisualMask[];
  } = {},
): Promise<VisualCheckResult> {
  const rawSlug = name.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 72) || 'visual';
  const slug = rawSlug === name ? rawSlug : `${rawSlug}-${createHash('sha1').update(name).digest('hex').slice(0, 8)}`;
  const captured = await harness.withPage(async (page: Page) => {
    const file = (await recordArtifact(run, page, slug, { action: options.action ?? slug })) as string;
    const pageUrl = typeof page.url === 'function' ? page.url() : 'unknown';
    return { file, pageUrl };
  });
  const { file, pageUrl } = captured;
  if (!options.baselineDir) {
    return { file, baselineStatus: 'no-baseline' };
  }
  const baselineFile = join(options.baselineDir, `${slug}.png`);
  if (!existsSync(baselineFile)) {
    return { file, baselineStatus: 'no-baseline' };
  }
  const [expectedBuf, actualBuf] = await Promise.all([readFile(baselineFile), readFile(file)]);
  const diff = comparePngBuffers(expectedBuf, actualBuf, {
    maxDiffRatio: options.maxDiffRatio ?? 0.005,
    channelTolerance: options.channelTolerance ?? 4,
    masks: options.masks ?? [],
    includeDiffPng: true,
  });
  let diffFile: string | undefined;
  if (!diff.ok && diff.diffPng) {
    const diffName = `${slug}-diff-${Date.now()}`;
    diffFile = join(run.dir, 'artifacts', `${diffName}.png`);
    await writeFile(diffFile, diff.diffPng);
    // 复用先前取得的 pageUrl 伪页面对象登记 diff PNG，避免二次 withPage 因并发 pageerror 阻断取证入账。
    await recordArtifact(run, { url: () => pageUrl } as Page, diffName, { file: diffFile, action: options.action ?? slug });
  }
  return {
    file,
    baselineStatus: diff.ok ? 'matched' : 'mismatch',
    diffRatio: diff.diffRatio,
    changedPixels: diff.changedPixels,
    diffFile,
  };
}
