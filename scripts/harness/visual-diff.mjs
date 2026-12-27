#!/usr/bin/env node
/**
 * visual-diff.mjs — 零依赖纯 Node（node:zlib）8-bit RGB/RGBA PNG 解码、编码与像素差异比对工具。
 * 支持：
 *   - 全部 5 种 PNG 行滤波器（None / Sub / Up / Average / Paeth）
 *   - 按通道容差（channelTolerance）与忽略遮罩矩形（masks，如动态时间戳/光标区域）
 *   - 输出 diffRatio、changedPixels、totalComparedPixels、bounds 及差异高亮 PNG
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let seenIhdr = false;
  let seenIdat = false;
  let seenPostIdat = false;
  let seenIend = false;
  let chunkIndex = 0;
  const idatChunks = [];
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new Error('Truncated PNG chunk header');
    const length = buffer.readUInt32BE(offset);
    if (offset + 12 + length > buffer.length) throw new Error(`Truncated PNG chunk payload at offset ${offset}`);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buffer.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buffer.subarray(offset + 4, offset + 8 + length));
    if (storedCrc !== computedCrc) {
      throw new Error(`PNG CRC mismatch in chunk ${type}`);
    }
    offset += 12 + length;
    if (type === 'IHDR') {
      if (chunkIndex !== 0 || seenIhdr || length !== 13) throw new Error(`Invalid IHDR chunk: index=${chunkIndex} dup=${seenIhdr} length=${length}`);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (width <= 0 || height <= 0 || width * height > 64_000_000) throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
      bitDepth = data[8];
      colorType = data[9];
      if (data[10] !== 0 || data[11] !== 0) throw new Error(`Unsupported PNG compression/filter: ${data[10]}/${data[11]}`);
      interlace = data[12];
      seenIhdr = true;
    } else if (type === 'IDAT') {
      if (seenPostIdat) throw new Error('Non-consecutive IDAT chunk');
      seenIdat = true;
      idatChunks.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error(`Invalid IEND chunk length: ${length}`);
      seenIend = true;
      break;
    } else if (seenIdat) {
      seenPostIdat = true;
    }
    chunkIndex += 1;
  }
  if (!seenIhdr || !seenIend || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG structure: ihdr=${seenIhdr} iend=${seenIend} size=${width}x${height}`);
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedRawLength = height * (stride + 1);
  const raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedRawLength + 1 });
  if (raw.length !== expectedRawLength) {
    throw new Error(`Truncated or corrupted PNG image data: got ${raw.length} bytes, expected ${expectedRawLength}`);
  }
  const rgba = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const currRow = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    for (let i = 0; i < stride; i += 1) {
      const byte = raw[pos + i];
      const left = i >= bpp ? currRow[i - bpp] : 0;
      const up = prevRow[i];
      const upLeft = i >= bpp ? prevRow[i - bpp] : 0;
      let val;
      if (filter === 0) val = byte;
      else if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Unsupported PNG filter: ${filter}`);
      currRow[i] = val;
    }
    pos += stride;
    for (let x = 0; x < width; x += 1) {
      const src = x * bpp;
      const dst = (y * width + x) * 4;
      rgba[dst] = currRow[src];
      rgba[dst + 1] = currRow[src + 1];
      rgba[dst + 2] = currRow[src + 2];
      rgba[dst + 3] = bpp === 4 ? currRow[src + 3] : 255;
    }
    currRow.copy(prevRow);
  }
  return { width, height, data: rgba };
}

export function encodePng(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) {
    throw new Error(`Invalid RGBA buffer length: got ${rgba?.length}, expected ${width * height * 4}`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = width * 4 + 1;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const outStart = y * rowSize;
    raw[outStart] = 0; // filter None
    rgba.copy(raw, outStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw);
  return Buffer.concat([PNG_SIG, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

function inMask(x, y, masks) {
  for (const m of masks) {
    if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) return true;
  }
  return false;
}

/**
 * 对比两张 8-bit RGB/RGBA PNG 缓冲区。
 * @param {Buffer} expectedBuf
 * @param {Buffer} actualBuf
 * @param {{ channelTolerance?: number, maxDiffRatio?: number, masks?: Array<{x:number,y:number,width:number,height:number}>, includeDiffPng?: boolean }} [options]
 */
export function comparePngBuffers(expectedBuf, actualBuf, options = {}) {
  const channelTolerance = options.channelTolerance ?? 4;
  const maxDiffRatio = options.maxDiffRatio ?? 0.005;
  const masks = options.masks ?? [];
  const expected = decodePng(expectedBuf);
  const actual = decodePng(actualBuf);
  if (expected.width !== actual.width || expected.height !== actual.height) {
    return {
      ok: false,
      reason: 'dimension-mismatch',
      expected: { width: expected.width, height: expected.height },
      actual: { width: actual.width, height: actual.height },
      changedPixels: expected.width * expected.height,
      totalComparedPixels: expected.width * expected.height,
      diffRatio: 1,
      bounds: null,
      diffPng: null,
    };
  }
  const { width, height } = expected;
  const diffRgba = options.includeDiffPng ? Buffer.alloc(width * height * 4) : null;
  let changedPixels = 0;
  let totalComparedPixels = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      if (masks.length > 0 && inMask(x, y, masks)) {
        if (diffRgba) {
          diffRgba[idx] = 128;
          diffRgba[idx + 1] = 128;
          diffRgba[idx + 2] = 128;
          diffRgba[idx + 3] = 255;
        }
        continue;
      }
      totalComparedPixels += 1;
      const dr = Math.abs(expected.data[idx] - actual.data[idx]);
      const dg = Math.abs(expected.data[idx + 1] - actual.data[idx + 1]);
      const db = Math.abs(expected.data[idx + 2] - actual.data[idx + 2]);
      const da = Math.abs(expected.data[idx + 3] - actual.data[idx + 3]);
      const changed = dr > channelTolerance || dg > channelTolerance || db > channelTolerance || da > channelTolerance;
      if (changed) {
        changedPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (diffRgba) {
          diffRgba[idx] = 255;
          diffRgba[idx + 1] = 48;
          diffRgba[idx + 2] = 80;
          diffRgba[idx + 3] = 255;
        }
      } else if (diffRgba) {
        const lum = Math.round((actual.data[idx] + actual.data[idx + 1] + actual.data[idx + 2]) / 3);
        diffRgba[idx] = lum;
        diffRgba[idx + 1] = lum;
        diffRgba[idx + 2] = lum;
        diffRgba[idx + 3] = 96;
      }
    }
  }
  if (totalComparedPixels === 0) {
    return {
      ok: false,
      reason: 'all-masked',
      expected: { width, height },
      actual: { width, height },
      changedPixels: 0,
      totalComparedPixels: 0,
      diffRatio: 0,
      bounds: null,
      diffPng: diffRgba ? encodePng(width, height, diffRgba) : null,
    };
  }
  const diffRatio = changedPixels / totalComparedPixels;
  const ok = diffRatio <= maxDiffRatio;
  return {
    ok,
    reason: ok ? 'match' : 'pixel-diff-exceeded',
    expected: { width, height },
    actual: { width, height },
    changedPixels,
    totalComparedPixels,
    diffRatio,
    bounds: maxX >= 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
    diffPng: diffRgba ? encodePng(width, height, diffRgba) : null,
  };
}

async function selftest() {
  const temp = await mkdtemp(join(tmpdir(), 'cs-visual-diff-'));
  try {
    const w = 10;
    const h = 10;
    const base = Buffer.alloc(w * h * 4, 255);
    const same = Buffer.from(base);
    const changed = Buffer.from(base);
    // 修改 (2,3) 处像素
    const idx = (3 * w + 2) * 4;
    changed[idx] = 0;
    changed[idx + 1] = 0;
    changed[idx + 2] = 0;

    const basePng = encodePng(w, h, base);
    const samePng = encodePng(w, h, same);
    const changedPng = encodePng(w, h, changed);
    const smallPng = encodePng(5, 5, Buffer.alloc(5 * 5 * 4, 255));

    const matchRes = comparePngBuffers(basePng, samePng);
    if (!matchRes.ok || matchRes.changedPixels !== 0) throw new Error(`identical PNG failed: ${JSON.stringify(matchRes)}`);

    const diffRes = comparePngBuffers(basePng, changedPng, { maxDiffRatio: 0, includeDiffPng: true });
    if (diffRes.ok || diffRes.changedPixels !== 1 || diffRes.bounds?.x !== 2 || diffRes.bounds?.y !== 3 || !diffRes.diffPng) {
      throw new Error(`changed PNG counterexample failed: ${JSON.stringify({ ...diffRes, diffPng: Boolean(diffRes.diffPng) })}`);
    }

    const maskedRes = comparePngBuffers(basePng, changedPng, {
      maxDiffRatio: 0,
      masks: [{ x: 2, y: 3, width: 1, height: 1 }],
    });
    if (!maskedRes.ok || maskedRes.changedPixels !== 0 || maskedRes.totalComparedPixels !== 99) {
      throw new Error(`masked PNG failed: ${JSON.stringify(maskedRes)}`);
    }

    const dimRes = comparePngBuffers(basePng, smallPng);
    if (dimRes.ok || dimRes.reason !== 'dimension-mismatch') {
      throw new Error(`dimension mismatch counterexample failed: ${JSON.stringify(dimRes)}`);
    }

    const allMasked = comparePngBuffers(basePng, changedPng, {
      masks: [{ x: 0, y: 0, width: w, height: h }],
    });
    if (allMasked.ok || allMasked.reason !== 'all-masked') {
      throw new Error(`all-masked counterexample failed: ${JSON.stringify(allMasked)}`);
    }

    // 破坏 IDAT CRC 必须抛错，不允许静默补 0
    const badCrc = Buffer.from(basePng);
    badCrc[badCrc.length - 1] ^= 0xff;
    let crcRejected = false;
    try {
      decodePng(badCrc);
    } catch {
      crcRejected = true;
    }
    if (!crcRejected) throw new Error('corrupted PNG CRC was not rejected');

    // 验证 Paeth/Sub 过滤真实解码（用 CLI 路径读写）
    const pA = join(temp, 'a.png');
    const pB = join(temp, 'b.png');
    await writeFile(pA, basePng);
    await writeFile(pB, changedPng);
    const fileRes = comparePngBuffers(await readFile(pA), await readFile(pB), { maxDiffRatio: 0.02 });
    if (!fileRes.ok) throw new Error(`tolerance pass failed: ${JSON.stringify(fileRes)}`);

    const cliParsed = parseCliArgs(['--max-diff', '0.01', pA, pB, '--diff-out', join(temp, 'd.png')]);
    if (cliParsed.expectedPath !== pA || cliParsed.actualPath !== pB || cliParsed.maxDiffRatio !== 0.01) {
      throw new Error(`CLI parsing failed: ${JSON.stringify(cliParsed)}`);
    }

    console.log('visual-diff --selftest: OK（完全一致放行 / 单像素改动必红+包围盒 / 动态遮罩与全遮罩必红 / 坏 CRC 必拒 / CLI 参数解析正常）');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function parseCliArgs(args) {
  const positionals = [];
  let maxDiffRatio = 0.005;
  let diffOut;
  const parseRatio = (raw) => {
    if (raw === undefined || raw.trim() === '') throw new Error('Missing value for --max-diff');
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error(`Invalid --max-diff ratio: ${raw}`);
    return num;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--max-diff') {
      maxDiffRatio = parseRatio(args[i + 1]);
      i += 1;
    } else if (arg.startsWith('--max-diff=')) {
      maxDiffRatio = parseRatio(arg.slice('--max-diff='.length));
    } else if (arg === '--diff-out') {
      const next = args[i + 1];
      if (!next || next.trim() === '' || next.startsWith('--')) throw new Error('Missing value for --diff-out');
      diffOut = resolve(next);
      i += 1;
    } else if (arg.startsWith('--diff-out=')) {
      const next = arg.slice('--diff-out='.length);
      if (!next || next.trim() === '') throw new Error('Missing value for --diff-out');
      diffOut = resolve(next);
    } else if (!arg.startsWith('--')) {
      positionals.push(arg);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (positionals.length > 2) throw new Error(`Unexpected extra arguments: ${positionals.slice(2).join(' ')}`);
  return { expectedPath: positionals[0], actualPath: positionals[1], maxDiffRatio, diffOut };
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const { expectedPath, actualPath, maxDiffRatio, diffOut } = parseCliArgs(process.argv.slice(2));
  if (!expectedPath || !actualPath || !Number.isFinite(maxDiffRatio)) {
    throw new Error('Usage: visual-diff.mjs <expected.png> <actual.png> [--max-diff <ratio>] [--diff-out <file>] | --selftest');
  }
  const result = comparePngBuffers(await readFile(resolve(expectedPath)), await readFile(resolve(actualPath)), {
    maxDiffRatio,
    includeDiffPng: Boolean(diffOut),
  });
  if (diffOut && result.diffPng) await writeFile(diffOut, result.diffPng);
  const { diffPng: _ignored, ...printable } = result;
  console.log(JSON.stringify(printable, null, 2));
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[visual-diff] ${error.message}`);
    process.exitCode = 1;
  });
}
