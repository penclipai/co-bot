/**
 * 多图上下文防爆与零三方依赖本地缩放压缩管线：
 * 负责分辨率探测、自适应压缩（保留超长图可读性阈值）、SHA-256 去重与预算门禁。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ImagesConfig, InboundAttachment } from '../types.ts';

const execFileAsync = promisify(execFile);

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};
const HASH_DEDUPE_MIN_BYTES = 64;
const MIN_READABLE_SHORT_SIDE = 480;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WIN_SYSTEM_DRAWING_PS = [
  'Add-Type -AssemblyName System.Drawing',
  '$inPath = $env:COBOT_IMG_IN',
  '$outPath = $env:COBOT_IMG_OUT',
  '$maxDim = [int]$env:COBOT_IMG_MAXDIM',
  '$qual = [long]$env:COBOT_IMG_QUALITY',
  '$img = [System.Drawing.Image]::FromFile($inPath)',
  'try {',
  '  $w = $img.Width; $h = $img.Height',
  '  $scale = [Math]::Min(1.0, $maxDim / [Math]::Max($w, $h))',
  '  $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))',
  '  $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))',
  '  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)',
  '  try {',
  '    $g = [System.Drawing.Graphics]::FromImage($bmp)',
  '    try {',
  '      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
  '      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality',
  '      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
  '      $g.Clear([System.Drawing.Color]::White)',
  '      $g.DrawImage($img, 0, 0, $nw, $nh)',
  '    } finally { $g.Dispose() }',
  "    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
  '    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
  '    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $qual)',
  '    $bmp.Save($outPath, $codec, $ep)',
  '  } finally { $bmp.Dispose() }',
  '} finally { $img.Dispose() }',
].join('\n');

export interface ImageDimensions {
  width: number;
  height: number;
}

export type ImageRouteReason =
  | 'within_budget'
  | 'oversize_pixels'
  | 'oversize_bytes'
  | 'over_inline_cap'
  | 'over_turn_cap';

export interface StagedImageItem {
  attId: string;
  msgId: string;
  chatId: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  width?: number;
  height?: number;
  priority: 0 | 1 | 2;
  dest: string;
  buf: Buffer;
}

export interface ImageNoteItem {
  index: number;
  total: number;
  name: string;
  msgId: string;
  attId: string;
  size: number;
  width?: number;
  height?: number;
  reason: ImageRouteReason;
}

export interface CompressedImageResult {
  outputPath: string;
  buf: Buffer;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  cached: boolean;
}

export type CompressImageFn = (
  inputPath: string,
  opts: { outputPath?: string; maxDim: number; quality?: number; timeoutMs?: number },
) => Promise<CompressedImageResult | null>;

export interface ResizePlan {
  shouldCompress: boolean;
  targetMaxDim: number;
  tooNarrowIfScaled: boolean;
  oversizePixels: boolean;
  oversizeBytes: boolean;
}

/** 判断附件是否为常见位图图片（排除 svg 等文本矢量）。 */
export function isImageAttachment(att: Pick<InboundAttachment, 'name' | 'mime'> | null | undefined): boolean {
  if (!att) return false;
  const mime = String(att.mime || '').toLowerCase();
  if (mime.startsWith('image/') && !mime.includes('svg')) return true;
  return IMAGE_EXT_RE.test(String(att.name || ''));
}

/** 根据扩展名与原始 mime 推断标准化图片 MIME 类型。 */
export function inferImageMime(name?: string, mime?: string): string {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (m.startsWith('image/') && !m.includes('svg')) return m;
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'image/png';
}

/** 计算二进制内容的 SHA-256 十六进制摘要。 */
export function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function validDims(width: number, height: number): ImageDimensions | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0 || width > 100_000 || height > 100_000) return null;
  return { width, height };
}

/** 无依赖解析 PNG / JPEG / GIF / WebP 的像素宽高；无法识别时返回 null。 */
export function probeImageDimensions(buf: Uint8Array | null | undefined): ImageDimensions | null {
  if (!buf || buf.length < 10) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);

  if (b.length >= 24 && b.subarray(0, 8).equals(PNG_MAGIC) && b.toString('ascii', 12, 16) === 'IHDR') {
    return validDims(b.readUInt32BE(16), b.readUInt32BE(20));
  }

  if (b.length >= 10 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a')) {
    return validDims(b.readUInt16LE(6), b.readUInt16LE(8));
  }

  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return validDims(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      return validDims((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return validDims(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    }
  }

  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 1 < b.length) {
      while (i < b.length && b[i] !== 0xff) i += 1;
      while (i < b.length && b[i] === 0xff) i += 1;
      if (i >= b.length) break;
      const marker = b[i++];
      if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (i + 1 >= b.length) break;
      const segLen = b.readUInt16BE(i);
      if (segLen < 2 || i + segLen > b.length) break;
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof) {
        return segLen >= 7 ? validDims(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3)) : null;
      }
      i += segLen;
    }
  }

  return null;
}

/** 计算是否需要本地缩放压缩以及目标最大边长，并保护超长截图不被压糊。 */
export function computeResizePlan({
  width,
  height,
  size,
  config,
}: {
  width?: number;
  height?: number;
  size: number;
  config: ImagesConfig;
}): ResizePlan {
  const maxDim = Math.max(0, Number(config.maxDimension) || 0);
  const maxBytes = Math.max(0, Number(config.maxInlineBytes) || 0);
  const maxPixels = Math.max(0, Number(config.maxInlinePixels) || 0);
  const hasDims = Boolean(width && height && width > 0 && height > 0);
  const w = hasDims ? Number(width) : 0;
  const h = hasDims ? Number(height) : 0;
  const pixels = hasDims ? w * h : 0;

  const overDim = hasDims && maxDim > 0 && Math.max(w, h) > maxDim;
  const oversizePixels = hasDims && maxPixels > 0 && pixels > maxPixels;
  const oversizeBytes = maxBytes > 0 && size > maxBytes;

  if (!config.compress || (!overDim && !oversizePixels && !oversizeBytes)) {
    return { shouldCompress: false, targetMaxDim: 0, tooNarrowIfScaled: false, oversizePixels, oversizeBytes };
  }

  if (hasDims) {
    const longSide = Math.max(w, h);
    const shortSide = Math.min(w, h);
    const dimScale = maxDim > 0 ? Math.min(1, maxDim / longSide) : 1;
    const pixScale = (maxPixels > 0 && pixels > maxPixels) ? Math.sqrt((maxPixels * 0.98) / pixels) : 1;
    const scale = Math.min(1, dimScale, pixScale);
    const tooNarrowIfScaled = shortSide >= MIN_READABLE_SHORT_SIDE && Math.round(shortSide * scale) < MIN_READABLE_SHORT_SIDE;
    if (tooNarrowIfScaled) {
      return { shouldCompress: false, targetMaxDim: 0, tooNarrowIfScaled: true, oversizePixels, oversizeBytes };
    }
    const targetMaxDim = Math.max(1, Math.floor(longSide * scale));
    return { shouldCompress: true, targetMaxDim, tooNarrowIfScaled: false, oversizePixels, oversizeBytes };
  }

  return {
    shouldCompress: true,
    targetMaxDim: maxDim > 0 ? maxDim : 1600,
    tooNarrowIfScaled: false,
    oversizePixels,
    oversizeBytes,
  };
}

async function runOsResize(inputPath: string, tmpOut: string, maxDim: number, quality: number, timeoutMs: number): Promise<boolean> {
  if (process.platform === 'win32') {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_SYSTEM_DRAWING_PS], {
      env: {
        ...process.env,
        COBOT_IMG_IN: inputPath,
        COBOT_IMG_OUT: tmpOut,
        COBOT_IMG_MAXDIM: String(maxDim),
        COBOT_IMG_QUALITY: String(quality),
      },
      timeout: timeoutMs,
      windowsHide: true,
    });
    return true;
  }

  if (process.platform === 'darwin') {
    await execFileAsync('sips', ['-Z', String(maxDim), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), inputPath, '--out', tmpOut], {
      timeout: timeoutMs,
    });
    return true;
  }

  const attempts: Array<[string, string[]]> = [
    ['ffmpeg', ['-loglevel', 'error', '-y', '-i', inputPath, '-vf', `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`, '-q:v', '4', tmpOut]],
    ['magick', [inputPath, '-resize', `${maxDim}x${maxDim}>`, '-quality', String(quality), tmpOut]],
    ['convert', [inputPath, '-resize', `${maxDim}x${maxDim}>`, '-quality', String(quality), tmpOut]],
  ];
  for (const [cmd, args] of attempts) {
    try {
      await execFileAsync(cmd, args, { timeout: timeoutMs });
      if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) return true;
    } catch { /* try next image tool */ }
  }
  return false;
}

/** 调用操作系统内置能力进行缩放压缩并原子落盘 `.opt.jpg` 复用缓存；失败时返回 null。 */
export async function compressImageFile(
  inputPath: string,
  {
    outputPath,
    maxDim,
    quality = 82,
    timeoutMs = 10_000,
  }: {
    outputPath?: string;
    maxDim: number;
    quality?: number;
    timeoutMs?: number;
  },
): Promise<CompressedImageResult | null> {
  if (!inputPath || !fs.existsSync(inputPath)) return null;
  const inStat = fs.statSync(inputPath);
  if (!inStat.isFile() || inStat.size <= 0) return null;

  const targetOut = outputPath || `${inputPath}.opt.jpg`;
  if (fs.existsSync(targetOut)) {
    try {
      const outStat = fs.statSync(targetOut);
      if (outStat.isFile() && outStat.size > 0 && outStat.mtimeMs >= inStat.mtimeMs) {
        const buf = fs.readFileSync(targetOut);
        const dims = probeImageDimensions(buf);
        return {
          outputPath: targetOut,
          buf,
          mime: 'image/jpeg',
          size: buf.length,
          ...(dims ?? {}),
          cached: true,
        };
      }
    } catch { /* re-compress below */ }
  }

  const tmpOut = `${targetOut}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  try {
    fs.mkdirSync(path.dirname(targetOut), { recursive: true });
    const ok = await runOsResize(inputPath, tmpOut, Math.max(16, Math.floor(maxDim)), quality, timeoutMs);
    if (!ok || !fs.existsSync(tmpOut)) return null;
    const outBuf = fs.readFileSync(tmpOut);
    if (!outBuf.length) return null;

    const inDims = probeImageDimensions(fs.readFileSync(inputPath));
    const outDims = probeImageDimensions(outBuf);
    const shrankDims = Boolean(inDims && outDims && (outDims.width < inDims.width || outDims.height < inDims.height));
    if (outBuf.length >= inStat.size && !shrankDims) {
      return null;
    }
    fs.renameSync(tmpOut, targetOut);
    return {
      outputPath: targetOut,
      buf: outBuf,
      mime: 'image/jpeg',
      size: outBuf.length,
      ...(outDims ?? {}),
      cached: false,
    };
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
  }
}

/** 执行多图去重、自适应压缩与直传预算门禁，并返回上传结果、未直传索引与统计。 */
export async function executeStagedImagePipeline<T extends StagedImageItem>(
  staged: T[],
  {
    config,
    uploadInline,
    onUploadError,
    compressImage = compressImageFile,
  }: {
    config: ImagesConfig;
    uploadInline: (item: T) => Promise<string | null>;
    onUploadError?: (item: T, err: unknown) => Promise<void> | void;
    compressImage?: CompressImageFn;
  },
): Promise<{
  uploaded: Array<{ kind: 'image'; name: string; path: string }>;
  notes: ImageNoteItem[];
  stats: { total: number; deduped: number; inline: number; compressed: number; omitted: number };
}> {
  const uploaded: Array<{ kind: 'image'; name: string; path: string }> = [];
  const notes: ImageNoteItem[] = [];
  if (!staged.length) {
    return { uploaded, notes, stats: { total: 0, deduped: 0, inline: 0, compressed: 0, omitted: 0 } };
  }

  const sorted = staged
    .map((item, origIdx) => ({ item, origIdx }))
    .sort((a, b) => (a.item.priority - b.item.priority) || (a.origIdx - b.origIdx))
    .map((x) => x.item);

  const unique: T[] = [];
  const seenHashes = new Set<string>();
  let dedupedCount = 0;
  for (const item of sorted) {
    if (item.size >= HASH_DEDUPE_MIN_BYTES && item.sha256) {
      if (seenHashes.has(item.sha256)) {
        dedupedCount += 1;
        continue;
      }
      seenHashes.add(item.sha256);
    }
    unique.push(item);
  }

  const total = unique.length;
  const maxPerTurn = Math.max(0, Number(config.maxPerTurn) || 0);
  const maxInline = Math.max(0, Number(config.maxInline) || 0);
  const maxBytes = Math.max(0, Number(config.maxInlineBytes) || 0);
  const maxPixels = Math.max(0, Number(config.maxInlinePixels) || 0);

  let inlineCount = 0;
  let compressedCount = 0;
  let omittedCount = 0;

  const pushOmitted = (index: number, item: T, reason: ImageRouteReason): void => {
    omittedCount += 1;
    notes.push({
      index,
      total,
      name: item.name,
      msgId: item.msgId,
      attId: item.attId,
      size: item.size,
      width: item.width,
      height: item.height,
      reason,
    });
  };

  for (let i = 0; i < unique.length; i += 1) {
    const item = unique[i];
    const index = i + 1;
    if (i >= maxPerTurn) {
      pushOmitted(index, item, 'over_turn_cap');
      continue;
    }
    if (inlineCount >= maxInline) {
      pushOmitted(index, item, 'over_inline_cap');
      continue;
    }

    let effItem: T = item;
    let wasCompressed = false;
    const plan = computeResizePlan({ width: item.width, height: item.height, size: item.size, config });
    if (plan.shouldCompress && item.dest) {
      const comp = await compressImage(item.dest, {
        outputPath: `${item.dest}.opt.jpg`,
        maxDim: plan.targetMaxDim,
      }).catch(() => null);
      if (comp) {
        wasCompressed = true;
        effItem = {
          ...item,
          buf: comp.buf,
          mime: comp.mime,
          size: comp.size,
          width: comp.width ?? item.width,
          height: comp.height ?? item.height,
        };
      }
    }

    const effPixels = effItem.width && effItem.height ? effItem.width * effItem.height : 0;
    const overPixels = maxPixels > 0 && effPixels > maxPixels;
    const overBytes = maxBytes > 0 && effItem.size > maxBytes;
    if (overPixels || overBytes) {
      pushOmitted(index, item, overPixels ? 'oversize_pixels' : 'oversize_bytes');
      continue;
    }

    try {
      const upPath = await uploadInline(effItem);
      if (upPath) {
        uploaded.push({ kind: 'image', name: effItem.name, path: upPath });
        inlineCount += 1;
        if (wasCompressed) compressedCount += 1;
      }
    } catch (e) {
      await onUploadError?.(effItem, e);
    }
  }

  return {
    uploaded,
    notes,
    stats: { total, deduped: dedupedCount, inline: inlineCount, compressed: compressedCount, omitted: omittedCount },
  };
}

function formatImageReason(reason: ImageRouteReason): string {
  switch (reason) {
    case 'oversize_pixels': return '超像素上限';
    case 'oversize_bytes': return '超体积上限';
    case 'over_turn_cap': return '超单轮上限';
    case 'over_inline_cap': return '超配额';
    default: return '未直传';
  }
}

/** 格式化极简未直传图片索引，绝不裸露宿主机路径或冗长平台 ID。 */
export function formatImageNotesBlock(
  notes: ImageNoteItem[],
  { hasPullApi = false, attachmentBaseUrl = '' }: { hasPullApi?: boolean; attachmentBaseUrl?: string } = {},
): string {
  if (!notes.length) return '';
  const nameCounts = new Map<string, number>();
  for (const n of notes) {
    nameCounts.set(n.name, (nameCounts.get(n.name) ?? 0) + 1);
  }
  const lines = notes.map((n) => {
    const dupTag = (nameCounts.get(n.name) ?? 0) > 1 ? ` #${n.index}` : '';
    const meta: string[] = [];
    if (n.width && n.height) meta.push(`${n.width}x${n.height}`);
    if (n.size > 0) meta.push(`${Math.max(1, Math.round(n.size / 1024))}KB`);
    meta.push(formatImageReason(n.reason));
    return `[未直传图] ${n.name}${dupTag} (${meta.join(', ')})`;
  });
  if (attachmentBaseUrl) {
    if (notes.length === 1) {
      lines.push(`（取图: ${attachmentBaseUrl}&file=${encodeURIComponent(notes[0].name)} ，加 &raw=1 取原图）`);
    } else {
      lines.push(`（按需取图: ${attachmentBaseUrl}&file=<文件名> ，大图自动压缩，加 &raw=1 取原图）`);
    }
  } else if (hasPullApi) {
    lines.push('（按需取图: 同 grant 调 /api/context/attachment&file=<文件名> ，大图自动压缩，加 &raw=1 取原图）');
  }
  return lines.join('\n');
}
