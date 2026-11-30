import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaults, loadConfig, validateConfig } from '../src/config.ts';
import { defineChannelPlugin } from '../src/core/channel-contract.ts';
import { ContextPullManager } from '../src/core/context-pull.ts';
import {
  compressImageFile,
  computeResizePlan,
  executeStagedImagePipeline,
  formatImageNotesBlock,
  isImageAttachment,
  probeImageDimensions,
  type CompressImageFn,
  type StagedImageItem,
} from '../src/core/image-guard.ts';
import { Kernel } from '../src/core/kernel.ts';
import { extensionsPlugin } from '../src/plugins/extensions.ts';
import { imContextPlugin } from '../src/plugins/im-context.ts';
import { inspectorPlugin } from '../src/plugins/inspector.ts';
import { openmausbotPlugin } from '../src/plugins/openmausbot.ts';
import { webPlugin } from '../src/plugins/web.ts';
import type { InboundEvent, TelemetryEvent } from '../src/types.ts';
import { startMockOmb } from './helpers/mock-omb.ts';

function makePng(width: number, height: number, extraBytes = 128): Buffer {
  const buf = Buffer.alloc(32 + extraBytes, 0x41);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  Buffer.from('IHDR').copy(buf, 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16, 0);
  Buffer.from('GIF89a').copy(buf, 0);
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(20, 0);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf.writeUInt16BE(4, 4);
  buf[8] = 0xff;
  buf[9] = 0xc0;
  buf.writeUInt16BE(9, 10);
  buf[12] = 8;
  buf.writeUInt16BE(height, 13);
  buf.writeUInt16BE(width, 15);
  return buf;
}

function makeWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32, 0);
  Buffer.from('RIFF').copy(buf, 0);
  buf.writeUInt32LE(24, 4);
  Buffer.from('WEBP').copy(buf, 8);
  Buffer.from('VP8X').copy(buf, 12);
  buf.writeUInt32LE(width - 1, 24);
  buf.writeUInt32LE(height - 1, 27);
  return buf;
}

function createRealNoisyPngWin32(outPath: string, width: number, height: number): void {
  const script = `
Add-Type -AssemblyName System.Drawing
$w = [int]$env:COBOT_TEST_W
$h = [int]$env:COBOT_TEST_H
$out = $env:COBOT_TEST_OUT
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
$grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(18, 28, 48), [System.Drawing.Color]::FromArgb(220, 235, 250), 45)
$g.FillRectangle($grad, $rect)
$grad.Dispose()
$rng = New-Object System.Random(42)
$font = New-Object System.Drawing.Font('Arial', 14)
for ($i = 0; $i -lt 500; $i++) {
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(180, $rng.Next(256), $rng.Next(256), $rng.Next(256)), 2)
  $g.DrawLine($pen, $rng.Next($w), $rng.Next($h), $rng.Next($w), $rng.Next($h))
  $pen.Dispose()
  if ($i % 10 -eq 0) {
    $br = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($rng.Next(256), $rng.Next(256), $rng.Next(256)))
    $g.DrawString("Metric-$i P99=42.3s", $font, $br, $rng.Next($w - 200), $rng.Next($h - 30))
    $br.Dispose()
  }
}
$font.Dispose()
$g.Dispose()
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, COBOT_TEST_W: String(width), COBOT_TEST_H: String(height), COBOT_TEST_OUT: outPath },
    windowsHide: true,
    timeout: 15_000,
  });
}

const until = async (fn: () => boolean, ms = 8000): Promise<void> => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail('timeout waiting for condition');
};

function buildTestChannelHarness(imagesByAttId: Map<string, Buffer>, sent: Array<{ chatId: string; text: string }>) {
  let emit: ((raw: unknown) => void) | null = null;
  const plugin = defineChannelPlugin({
    name: 'mock-im-img',
    capabilities: { markdown: true, files: true, images: true, replyTo: true, actions: false, history: false, notify: false, maxChars: 0 },
    create() {
      return {
        start(onEvent) { emit = onEvent; },
        async send(chatId, text) {
          sent.push({ chatId, text });
          return `im_${sent.length}`;
        },
        async sendFile(chatId, file) {
          sent.push({ chatId, text: `[file:${file.name}]` });
          return `file_${sent.length}`;
        },
        async download(att, savePath) {
          const buf = imagesByAttId.get(att.id);
          if (!buf) throw new Error(`missing blob ${att.id}`);
          fs.mkdirSync(path.dirname(savePath), { recursive: true });
          fs.writeFileSync(savePath, buf);
        },
        stop() {},
      };
    },
  });
  return {
    plugin,
    emit: async (ev: Partial<InboundEvent>) => {
      await emit?.(ev);
    },
  };
}

test('images 配置默认值与 validateConfig 校验生效', () => {
  assert.deepEqual(defaults.images, {
    compress: true,
    maxDimension: 1600,
    maxInline: 2,
    maxPerTurn: 8,
    maxInlineBytes: 1_500_000,
    maxInlinePixels: 2_500_000,
  });
  const okRes = validateConfig({
    images: { compress: false, maxDimension: 0, maxInline: 3, maxPerTurn: 6, maxInlineBytes: 500_000, maxInlinePixels: 2_000_000 },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.warnings.length, 0);

  const badRes = validateConfig({
    images: { compress: 'yes', maxDimension: 120, maxInline: -1, extraKey: 1 },
  });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.includes('images.compress')));
  assert.ok(badRes.errors.some((e) => e.includes('images.maxDimension')));
  assert.ok(badRes.errors.some((e) => e.includes('images.maxInline')));
  assert.ok(badRes.warnings.some((w) => w.includes('images.extraKey')));

  const cfg = loadConfig([], null);
  assert.deepEqual(cfg.images, defaults.images);
});

test('probeImageDimensions 与 computeResizePlan 正确识别尺寸并保护超长图', () => {
  assert.deepEqual(probeImageDimensions(makePng(1280, 720)), { width: 1280, height: 720 });
  assert.deepEqual(probeImageDimensions(makeGif(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(probeImageDimensions(makeJpeg(1920, 1080)), { width: 1920, height: 1080 });
  assert.deepEqual(probeImageDimensions(makeWebpVp8x(1440, 900)), { width: 1440, height: 900 });
  assert.equal(probeImageDimensions(Buffer.from('not an image')), null);
  assert.equal(isImageAttachment({ name: 'shot.PNG' }), true);
  assert.equal(isImageAttachment({ name: 'err.log', mime: 'text/plain' }), false);

  assert.equal(computeResizePlan({ width: 1280, height: 720, size: 120_000, config: defaults.images }).shouldCompress, false);
  const bigDash = computeResizePlan({ width: 2188, height: 1992, size: 2_752_986, config: defaults.images });
  assert.equal(bigDash.shouldCompress, true);
  assert.equal(bigDash.targetMaxDim, 1600);

  const square3k = computeResizePlan({ width: 3000, height: 3000, size: 1_800_000, config: defaults.images });
  assert.equal(square3k.shouldCompress, true);
  assert.ok(square3k.targetMaxDim <= 1565 && square3k.targetMaxDim >= 1560);

  const tall = computeResizePlan({ width: 1080, height: 6000, size: 200_000, config: defaults.images });
  assert.equal(tall.tooNarrowIfScaled, true);
  assert.equal(tall.shouldCompress, false);
  assert.equal(tall.oversizePixels, true);

  assert.equal(computeResizePlan({ width: 2188, height: 1992, size: 2_752_986, config: { ...defaults.images, compress: false } }).shouldCompress, false);
});

test('executeStagedImagePipeline 按优先级、SHA-256 去重、压缩直传与超长图拦截执行', async () => {
  const mkItem = (partial: Partial<StagedImageItem> & { attId: string; name: string }): StagedImageItem => ({
    msgId: `m_${partial.attId}`,
    chatId: 'self',
    mime: 'image/png',
    size: 80_000,
    sha256: crypto.createHash('sha256').update(partial.attId).digest('hex'),
    width: 1280,
    height: 720,
    priority: 0,
    dest: `C:/fake/data/in/self/${partial.name}`,
    buf: Buffer.from('x'),
    ...partial,
  });

  const sharedHash = 'b'.repeat(64);
  const staged: StagedImageItem[] = [
    mkItem({ attId: 'tall', name: 'tall-chat.png', priority: 0, size: 200_000, width: 1080, height: 6000 }),
    mkItem({ attId: 'big', name: 'complex.png', priority: 0, size: 2_750_000, width: 2188, height: 1992 }),
    mkItem({ attId: 'dup_low', name: 'dup.png', priority: 2, sha256: sharedHash }),
    mkItem({ attId: 'norm_q', name: 'q.png', priority: 1, sha256: sharedHash }),
    mkItem({ attId: 'extra', name: 'extra.png', priority: 2 }),
  ];

  const uploaded: Array<{ name: string; mime: string; size: number }> = [];
  const compressCalls: Array<{ inputPath: string; maxDim: number }> = [];
  const mockCompress: CompressImageFn = async (inputPath, opts) => {
    compressCalls.push({ inputPath, maxDim: opts.maxDim });
    const buf = makeJpeg(1600, 1457);
    return { outputPath: opts.outputPath || `${inputPath}.opt.jpg`, buf, mime: 'image/jpeg', size: buf.length, width: 1600, height: 1457, cached: false };
  };

  const res = await executeStagedImagePipeline(staged, {
    config: defaults.images,
    compressImage: mockCompress,
    uploadInline: async (item) => {
      uploaded.push({ name: item.name, mime: item.mime, size: item.size });
      return `/omb/${item.name}`;
    },
  });

  assert.deepEqual(res.stats, { total: 4, deduped: 1, inline: 2, compressed: 1, omitted: 2 });
  assert.equal(compressCalls.length, 1);
  assert.equal(uploaded.map((u) => u.name).join(','), 'complex.png,q.png');
  assert.equal(uploaded[0].mime, 'image/jpeg');

  const block = formatImageNotesBlock(res.notes, { hasPullApi: true });
  assert.match(block, /\[未直传图\] tall-chat\.png \(1080x6000/);
  assert.match(block, /\[未直传图\] extra\.png \(1280x720/);
  assert.doesNotMatch(block, /C:\/fake|msgId=|attId=/);
  assert.match(block, /\/api\/context\/attachment&file=/);

  // Compressor returning null safely omits oversize image instead of uploading raw 2.75MB image
  const failRes = await executeStagedImagePipeline(
    [mkItem({ attId: 'big2', name: 'fail-big.png', size: 2_750_000, width: 2188, height: 1992 })],
    {
      config: defaults.images,
      compressImage: async () => null,
      uploadInline: async () => '/omb/should-not-upload',
    },
  );
  assert.deepEqual(failRes.stats, { total: 1, deduped: 0, inline: 0, compressed: 0, omitted: 1 });
  assert.equal(failRes.notes[0].reason, 'oversize_pixels');
});

test('compressImageFile 真实压缩大尺寸 PNG 并命中 .opt.jpg 缓存', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('real System.Drawing test targets win32');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-imgguard-real-'));
  try {
    const srcPng = path.join(tmpDir, 'dash.png');
    createRealNoisyPngWin32(srcPng, 2000, 1500);
    const origSize = fs.statSync(srcPng).size;

    const first = await compressImageFile(srcPng, { maxDim: 1600, quality: 82 });
    assert.ok(first, 'expected real win32 compression output');
    assert.equal(first.cached, false);
    assert.equal(first.mime, 'image/jpeg');
    assert.equal(first.width, 1600);
    assert.equal(first.height, 1200);
    assert.ok(first.size < origSize, `expected ${first.size} < ${origSize}`);
    assert.ok(fs.existsSync(first.outputPath));

    const second = await compressImageFile(srcPng, { maxDim: 1600, quality: 82 });
    assert.ok(second);
    assert.equal(second.cached, true);
    assert.equal(second.size, first.size);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ContextPullManager 按需拉取时返回本地压缩图并保留 ?raw=1 原图与超长图警告', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-pull-opt1-'));
  try {
    const bigOrig = path.join(tmpDir, 'big.png');
    const bigBuf = makePng(2188, 1992, 2_000_000);
    fs.writeFileSync(bigOrig, bigBuf);
    const tallOrig = path.join(tmpDir, 'tall.png');
    fs.writeFileSync(tallOrig, makePng(1080, 6000, 200_000));

    const mgr = new ContextPullManager({
      resolveMessage: async (chatId, id) => ({
        id,
        chatId,
        chatType: 'group',
        ts: Date.now(),
        senderId: 'alice',
        isSelf: false,
        isBotReply: false,
        mentionsMe: false,
        text: '',
        attachments: id === 'm_big'
          ? [{ id: 'a_big', name: 'big.png', mime: 'image/png', size: bigBuf.length }]
          : [{ id: 'a_tall', name: 'tall.png', mime: 'image/png', size: 200_032 }],
      }),
      getHistory: async () => [
        {
          id: 'm_big',
          chatId: 'grp_ops',
          chatType: 'group',
          ts: Date.now() - 100,
          senderId: 'alice',
          isSelf: false,
          isBotReply: false,
          mentionsMe: false,
          text: '',
          attachments: [{ id: 'a_big', name: 'big.png', mime: 'image/png', size: bigBuf.length }],
        },
      ],
      downloadAttachment: async (_cid, msg) => (msg.id === 'm_big'
        ? { localPath: bigOrig, size: bigBuf.length, mime: 'image/png' }
        : { localPath: tallOrig, size: 200_032, mime: 'image/png' }),
      compressImage: async (inputPath, opts) => {
        const optPath = opts.outputPath || `${inputPath}.opt.jpg`;
        const jpgBuf = makeJpeg(1600, 1457);
        fs.writeFileSync(optPath, jpgBuf);
        return { outputPath: optPath, buf: jpgBuf, mime: 'image/jpeg', size: jpgBuf.length, width: 1600, height: 1457, cached: false };
      },
    });
    const grant = mgr.getGrant('grp_ops', 'bot1');

    const compRes = await mgr.handleAttachmentRequest(new URL(`http://127.0.0.1:8787/api/context/attachment?grant=${grant}&file=big.png`), '127.0.0.1') as Record<string, unknown>;
    assert.equal(compRes.compressed, true);
    assert.equal(compRes.localPath, `${bigOrig}.opt.jpg`);
    assert.equal(compRes.originalLocalPath, bigOrig);
    assert.equal(compRes.width, 1600);
    assert.equal(compRes.originalWidth, 2188);

    // Raw download bypasses compression and returns untouched original bytes
    const rawChunks: Buffer[] = [];
    let rawCt = '';
    const fakeRes = {
      writeHead(_code: number, hdrs: Record<string, unknown>) { rawCt = String(hdrs['content-type'] || ''); },
      end(chunk: Buffer) { rawChunks.push(chunk); },
    };
    await mgr.handleAttachmentRequest(new URL(`http://127.0.0.1:8787/api/context/attachment?grant=${grant}&msgId=m_big&attId=a_big&raw=1`), '127.0.0.1', fakeRes as never);
    assert.equal(rawCt, 'image/png');
    assert.equal(Buffer.concat(rawChunks).length, bigBuf.length);

    // Ultra-tall image emits sizeWarning cleanly
    const tallRes = await mgr.handleAttachmentRequest(new URL(`http://127.0.0.1:8787/api/context/attachment?grant=${grant}&msgId=m_tall&attId=a_tall`), '127.0.0.1') as Record<string, unknown>;
    assert.equal(tallRes.compressed, undefined);
    assert.match(String(tallRes.sizeWarning), /超高分辨率或超长图片/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('E2E: 群聊 L3 按需拉取不直传批量图 + 自聊多图去重与超长图门禁全链路贯通', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-e2e-opt1-'));
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't_b1', chiefOfStaff: true }]);
  omb.setScenario(({ reqMsg, threadId, messages, broadcast, nextId }) => {
    const text = String(reqMsg.text || '');
    const reply = {
      id: nextId(),
      role: 'bot' as const,
      kind: 'text' as const,
      threadId,
      requestMessageId: reqMsg.id,
      text: text.includes('看看这批图') ? '已按预算完成多图核查' : '已按需查阅历史截图',
      turnTerminal: true,
    };
    messages.push(reply);
    broadcast({ kind: 'message', threadId, message: reply });
  });

  const sent: Array<{ chatId: string; text: string }> = [];
  const blobs = new Map<string, Buffer>();
  const n1 = makePng(1280, 720, 128);
  const tall = makePng(1080, 6000, 200_000);
  const n2 = makePng(1280, 720, 256);
  blobs.set('g1', n1);
  blobs.set('s1', n1);
  blobs.set('s2', n1); // duplicate SHA-256 of s1
  blobs.set('s3', tall); // ultra-tall omitted
  blobs.set('s4', n2);

  const ch = buildTestChannelHarness(blobs, sent);
  const cfg = loadConfig([], null);
  cfg.dataDir = tmpDir;
  cfg.openmausbot.url = omb.baseUrl;
  cfg.web = { host: '127.0.0.1', port: 0 };
  cfg.pluginsDir = '';

  const kernel = new Kernel({ config: cfg, logger: { warn: () => {}, error: () => {} } });
  const events: TelemetryEvent[] = [];
  kernel.on('bridge:event', (e) => events.push(e as TelemetryEvent));
  kernel.use(extensionsPlugin);
  kernel.use(webPlugin);
  kernel.use(ch.plugin);
  kernel.use(imContextPlugin);
  kernel.use(openmausbotPlugin);
  kernel.use(inspectorPlugin);
  await kernel.start();

  try {
    const t0 = Date.now() - 5000;
    await ch.emit({ id: 'self0', ts: t0, chat: { id: 'self_1', type: 'self' }, sender: { id: 'me', isSelf: true }, text: 'hi' });

    // 1. L3 group flow: zero batch inline images on first prompt
    await ch.emit({
      id: 'gm1',
      ts: t0 + 1000,
      chat: { id: 'grp_ops', type: 'group', name: '运维群' },
      sender: { id: 'alice', name: 'Alice', isSelf: false },
      text: '线上异常，发了截图',
      attachments: [{ id: 'g1', name: 'grp-shot.png', mime: 'image/png', size: n1.length }],
    });
    await ch.emit({
      id: 'gm2',
      ts: t0 + 1200,
      chat: { id: 'grp_ops', type: 'group', name: '运维群' },
      sender: { id: 'me', isSelf: true },
      text: '@bot 分析一下问题',
    });
    await until(() => omb.sentToOmb.length >= 1);
    const l3Prompt = String(omb.sentToOmb[0].text || '');
    assert.equal((l3Prompt.match(/<attached-image/g) || []).length, 0);
    const grantM = l3Prompt.match(/http:\/\/127\.0\.0\.1:\d+\/api\/context\/history\?grant=(g_[a-f0-9]+)/);
    assert.ok(grantM);
    const webBase = grantM[0].split('/api/context/')[0];
    const attPull = await fetch(`${webBase}/api/context/attachment?grant=${grantM[1]}&file=grp-shot.png`).then((r) => r.json()) as {
      ok: boolean;
      width: number;
      height: number;
    };
    assert.equal(attPull.ok, true);
    assert.equal(attPull.width, 1280);
    assert.equal(attPull.height, 720);

    // 2. Self chat direct staged pipeline: dedupes s2, omits tall s3, inlines s1 & s4
    await ch.emit({
      id: 'sm1',
      ts: t0 + 2000,
      chat: { id: 'self_1', type: 'self' },
      sender: { id: 'me', isSelf: true },
      text: '@bot 看看这批图',
      attachments: [
        { id: 's1', name: 'a.png', mime: 'image/png', size: n1.length },
        { id: 's2', name: 'a-dup.png', mime: 'image/png', size: n1.length },
        { id: 's3', name: 'tall.png', mime: 'image/png', size: tall.length },
        { id: 's4', name: 'b.png', mime: 'image/png', size: n2.length },
      ],
    });
    await until(() => sent.some((s) => s.chatId === 'self_1' && s.text.includes('完成多图核查')));
    const selfPrompt = String(omb.sentToOmb.at(-1)?.text || '');
    assert.equal((selfPrompt.match(/<attached-image/g) || []).length, 2);
    assert.match(selfPrompt, /\[未直传图\] tall\.png \(1080x6000/);
    assert.match(selfPrompt, /\/api\/context\/attachment\?grant=g_[a-f0-9]+&file=tall\.png/);
    assert.doesNotMatch(selfPrompt, /msgId=|attId=/);
    assert.doesNotMatch(selfPrompt, new RegExp(tmpDir.replace(/\\/g, '\\\\')));

    const pipeEvt = events.find((e) => e.type === 'image_pipeline' && e.chatId === 'self_1');
    assert.ok(pipeEvt);
    assert.equal(pipeEvt.summary, 'total=3 deduped=1 inline=2 compressed=0 omitted=1');
  } finally {
    await kernel.stop();
    await omb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
