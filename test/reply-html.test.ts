import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { validateConfig } from '../src/config.ts';
import { mdClip, mdSplit } from '../src/format.ts';
import { OpenMausBotBridge } from '../src/openmausbot/bridge.ts';
import { OpenMausBotClient } from '../src/openmausbot/client.ts';
import { deliverBotReply, forwardBotMedia } from '../src/openmausbot/delivery.ts';
import {
  buildLongReplyFilename,
  buildReplyHtml,
  extractMarkdownTitle,
  extractSingleHtmlFromZip,
  isHtmlAppMessage,
  pickLongReplyFormat,
  renderMarkdownToHtml,
} from '../src/openmausbot/reply-html.ts';
import { makeIm, type SentImFileItem, type SentImItem, startMockOmb } from './helpers/mock-omb.ts';

test('mdSplit preserves table header across splits and mdClip avoids dangling table/heading', () => {
  const tableMd = [
    '说明前置段落。',
    '',
    '| 文件 | 用例数 | 状态 |',
    '| --- | ---: | --- |',
    ...Array.from({ length: 12 }, (_, i) => `| test-${i + 1}.test.ts | ${i + 3} | 通过 |`),
  ].join('\n');

  const parts = mdSplit(tableMd, 260);
  assert.ok(parts.length >= 2, '应触发多段拆分');
  for (let i = 1; i < parts.length; i += 1) {
    assert.match(parts[i], /^\| 文件 \| 用例数 \| 状态 \|\n\| --- \| ---: \| --- \|/, `第 ${i + 1} 段应续开完整表头`);
  }

  // 若断点恰好落在空表头之后，应把表头整块挪到下一段
  const headerBreakMd = `${'前置摘要行\n'.repeat(4)}| 列A | 列B |\n| --- | --- |\n| v1 | v2 |\n| v3 | v4 |`;
  const hbParts = mdSplit(headerBreakMd, 58);
  assert.ok(hbParts.length >= 2);
  assert.equal(hbParts[0].endsWith('| --- | --- |'), false, '前段结尾不应留空表头');
  assert.match(hbParts[1], /^\| 列A \| 列B \|\n\| --- \| --- \|/);

  // 代码块中的竖线不误判为表格
  const codeWithPipes = `\`\`\`txt\n| a | b |\n| --- | --- |\n${'| x | y |\n'.repeat(8)}\`\`\``;
  const codeParts = mdSplit(codeWithPipes, 70);
  assert.ok(codeParts[1].startsWith('```txt\n'));

  // mdClip 清理孤立标题与空表头
  const danglingHead = '第一段完整内容。\n\n## 孤立小标题\n第三行被截断到这里';
  const clippedHead = mdClip(danglingHead, 20);
  assert.equal(clippedHead.cut, true);
  assert.equal(clippedHead.text.includes('## 孤立小标题'), false);

  const danglingTbl = '前置概述内容。\n\n| A | B |\n| --- | --- |\n| r1 | r2 |';
  const clippedTbl = mdClip(danglingTbl, 30);
  assert.equal(clippedTbl.cut, true);
  assert.equal(clippedTbl.text.includes('| A | B |'), false);
});

test('reply-html: extracts titles, picks format by mode, renders rich GFM & XSS-safe zero-JS HTML', () => {
  assert.equal(extractMarkdownTitle('# `co-bot` **系统审计** 报告\n正文'), 'co-bot 系统审计 报告');
  assert.equal(extractMarkdownTitle('```md\n# 代码内忽略\n```\n## 二级标题'), '二级标题');
  assert.equal(extractMarkdownTitle('纯文字没有标题\n只有两段'), '');

  assert.deepEqual(pickLongReplyFormat('纯文本段落。'.repeat(100), 'auto'), ['md']);
  assert.deepEqual(pickLongReplyFormat('# 报告\n\n| A | B |\n| --- | --- |\n| 1 | 2 |', 'auto'), ['html']);
  assert.deepEqual(pickLongReplyFormat('## 章节一\n内容\n## 章节二\n内容', 'auto'), ['html']);
  assert.deepEqual(pickLongReplyFormat('无结构纯文', 'html'), ['html']);
  assert.deepEqual(pickLongReplyFormat('# 有表\n| A |\n| --- |', 'md'), ['md']);
  assert.deepEqual(pickLongReplyFormat('# 有表', 'both'), ['html', 'md']);

  assert.equal(buildLongReplyFilename('# 发布检查清单\n正文', 'co-bot', 'html'), '发布检查清单.html');
  assert.equal(buildLongReplyFilename('无标题正文', 'co-bot', 'md'), 'co-bot.md');

  const md = [
    '# 系统体检报告',
    '## 一、检查项 & XSS 测试 <script>alert(1)</script>',
    '- [x] 已验证 [安全链接](https://example.com/ok)',
    '- [ ] 忽略危险 [点我](javascript:alert(1)) 与 <img src=x onerror=alert(1)>',
    '## 二、对比表',
    '| 模块 | `a\\|b` 状态 | 耗时 |',
    '| :--- | :---: | ---: |',
    '| core | ✅ | 12ms |',
    '```diff',
    '+ fixed line',
    '- old line',
    '```',
  ].join('\n');

  const rendered = renderMarkdownToHtml(md);
  assert.equal(rendered.toc.length, 2);
  assert.equal(rendered.hasStructure, true);
  assert.ok(rendered.html.includes('href="https://example.com/ok"'));
  assert.equal(rendered.html.includes('<script>'), false);
  assert.equal(rendered.html.includes('href="javascript:'), false);
  assert.equal(rendered.html.includes('<img src='), false);
  assert.ok(rendered.html.includes('style="text-align:right"'));
  assert.ok(rendered.html.includes('a|b'));
  assert.ok(rendered.html.includes('<span class="add">+ fixed line</span>'));

  const html = buildReplyHtml({ markdown: md, botName: 'co-bot', originName: '研发群', generatedAt: 1795834000000 });
  assert.equal(/<script\b/i.test(html), false, '必须零 JS 兼容 sandbox CSP');
  assert.ok(html.includes('id="theme-toggle"'));
  assert.ok(html.includes('<details class="raw-md">'));
  assert.ok(html.includes('<summary>查看 Markdown 原文</summary>'));
  assert.ok(html.includes('来自「研发群」'));
  assert.ok(html.includes('#sec-1'));

  assert.equal(validateConfig({ selfChat: { longReplyFormat: 'auto' } }).ok, true);
  assert.equal(validateConfig({ selfChat: { longReplyFormat: 'both' } }).ok, true);
  assert.equal(validateConfig({ selfChat: { longReplyFormat: 'pdf' } }).ok, false);
});

test('deliverBotReply: long structured reply sends concise preview + HTML, untitled sends MD, both sends 2 files, failure alerts', async () => {
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't1', chiefOfStaff: true }]);
  const sent: SentImItem[] = [];
  const filesSent: SentImFileItem[] = [];
  const telemetry: Array<{ type: string; summary?: string }> = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-long-html-'));

  const makeBridge = (longReplyFormat: 'auto' | 'html' | 'md' | 'both' = 'auto') => new OpenMausBotBridge({
    client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
    transport: makeIm(sent, filesSent),
    dataDir,
    resultChars: 1000,
    longReplyFormat,
    onTelemetry: (ev) => telemetry.push({ type: ev.type, summary: ev.summary }),
  });

  const bridge = makeBridge('auto');
  try {
    await bridge.start();
    const structured = [
      '# 架构迁移与风控排查报告',
      '',
      '## 一、结论摘要',
      '整体状态可控，核心需要补齐两条脱敏与重试边界。'.repeat(24),
      '',
      '## 二、模块风险矩阵',
      '| 模块 | 风险 | 优先级 |',
      '| --- | --- | --- |',
      ...Array.from({ length: 28 }, (_, i) => `| mod-${i + 1} | 状态与边界风险说明文案长度验证条目 | P${i % 3} |`),
      '',
      'TOKEN=sk-proj-1234567890abcdefghijklmnopqrstuvwxyz',
    ].join('\n');

    await deliverBotReply(bridge, {
      botId: 'b1',
      botName: 'co-bot',
      threadId: 't1',
      text: structured,
    });

    const preview = sent.at(-1)!.text;
    assert.ok(preview.length <= 1000, `预览气泡应紧凑（<=1000，当前 ${preview.length}）`);
    assert.match(preview, /《架构迁移与风控排查报告》/);
    assert.match(preview, /HTML 排版版/);
    assert.equal(filesSent.length, 1);
    assert.equal(filesSent[0].name, '架构迁移与风控排查报告.html');
    assert.equal(filesSent[0].content.includes('sk-proj-1234567890'), false, 'HTML 附件必须完成脱敏');
    assert.ok(filesSent[0].content.includes('<details class="raw-md">'));

    // 无结构长文本在 auto 下仍生成 .md 附件
    const plainLong = '这是一段没有标题与表格的长篇连续口语总结。'.repeat(120);
    await deliverBotReply(bridge, { botId: 'b1', botName: 'co-bot', threadId: 't1', text: plainLong });
    assert.equal(filesSent.length, 2);
    assert.equal(filesSent[1].name, 'co-bot.md');
    assert.match(sent.at(-1)!.text, /Markdown 版/);

    // both 模式同时发出 .html 与 .md
    bridge.longReplyFormat = 'both';
    await deliverBotReply(bridge, { botId: 'b1', botName: 'co-bot', threadId: 't1', text: structured });
    assert.equal(filesSent.length, 4);
    assert.deepEqual(filesSent.slice(2).map((f) => f.name), ['架构迁移与风控排查报告.html', '架构迁移与风控排查报告.md']);
    assert.match(sent.at(-1)!.text, /HTML \+ Markdown/);

    // 附件上传失败时不再静默吞错：记录 media_failed 并发出明确兜底提示
    bridge.transport.sendFile = async () => { throw new Error('disk full'); };
    bridge.longReplyFormat = 'html';
    await deliverBotReply(bridge, { botId: 'b1', botName: 'co-bot', threadId: 't1', text: structured });
    assert.match(sent.at(-1)!.text, /⚠️ 完整回复附件发送失败/);
    assert.ok(telemetry.some((e) => e.type === 'media_failed' && e.summary?.includes('disk full')));
  } finally {
    await bridge.stop();
    await omb.close();
  }
});

function buildZipBuffer(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = e.deflate ? zlib.deflateRawSync(e.data) : e.data;
    const method = e.deflate ? 8 : 0;
    const crc = zlib.crc32(e.data) >>> 0;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    locals.push(lfh, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);

    offset += lfh.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test('extractSingleHtmlFromZip 仅解包单页 HTML 并拒绝多文件/目录穿越/超大炸弹', () => {
  const htmlBytes = Buffer.from('<!doctype html><html><body><h1>OK</h1></body></html>', 'utf8');
  const storeZip = buildZipBuffer([{ name: 'report.html', data: htmlBytes, deflate: false }]);
  const extractedStore = extractSingleHtmlFromZip(storeZip);
  assert.equal(extractedStore?.name, 'report.html');
  assert.equal(extractedStore?.buf.toString('utf8'), htmlBytes.toString('utf8'));

  const deflateZip = buildZipBuffer([
    { name: 'nested/', data: Buffer.alloc(0) },
    { name: 'nested/demo.htm', data: htmlBytes, deflate: true },
  ]);
  const extractedDeflate = extractSingleHtmlFromZip(deflateZip);
  assert.equal(extractedDeflate?.name, 'demo.htm');
  assert.equal(extractedDeflate?.buf.toString('utf8'), htmlBytes.toString('utf8'));

  const multiZip = buildZipBuffer([
    { name: 'index.html', data: htmlBytes, deflate: true },
    { name: 'app.js', data: Buffer.from('console.log(1)'), deflate: true },
  ]);
  assert.equal(extractSingleHtmlFromZip(multiZip), null);
  assert.equal(extractSingleHtmlFromZip(buildZipBuffer([{ name: 'readme.txt', data: Buffer.from('hi') }])), null);
  assert.equal(extractSingleHtmlFromZip(buildZipBuffer([{ name: '../evil.html', data: htmlBytes }])), null);
  assert.equal(extractSingleHtmlFromZip(deflateZip, { maxUncompressedBytes: 12 }), null);
  assert.equal(extractSingleHtmlFromZip(Buffer.from('not a zip')), null);
  assert.equal(isHtmlAppMessage({ kind: 'app', app: { source: 'html' } }), true);
  assert.equal(isHtmlAppMessage({ kind: 'app', app: { source: 'html', blocked: 'too-large' } }), false);
});

test('forwardBotMedia 与 TurnTracker 支持 show_html 直发 .html 与单 HTML .zip 自动拆包脱敏', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-app-html-'));
  const htmlPayload = '<!doctype html><html><body><h1>日报</h1><p>key=sk-proj-1234567890abcdefghijklmnopqrstuvwxyz</p></body></html>';
  const singleZip = buildZipBuffer([{ name: 'cobot-attachment-test.html', data: Buffer.from(htmlPayload, 'utf8'), deflate: true }]);
  const multiZip = buildZipBuffer([
    { name: 'index.html', data: Buffer.from('<h1>site</h1>', 'utf8'), deflate: true },
    { name: 'data.json', data: Buffer.from('{}', 'utf8'), deflate: true },
  ]);

  let appRev = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/api/threads/t1/messages/m_app_single/app/download') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`日报卡片-v${appRev}.html`)}`,
      });
      res.end(Buffer.from(htmlPayload, 'utf8'));
      return;
    }
    if (u.pathname === '/api/threads/t1/messages/m_app_multi/app/download') {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'downloadHasFiles' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const client = new OpenMausBotClient({ baseUrl: `http://127.0.0.1:${port}` });

  const sent: SentImItem[] = [];
  const filesSent: SentImFileItem[] = [];
  const telemetry: Array<{ type: string; summary?: string }> = [];
  const bridge = new OpenMausBotBridge({
    client,
    transport: makeIm(sent, filesSent),
    dataDir,
    onTelemetry: (ev) => telemetry.push({ type: ev.type, summary: ev.summary }),
  });

  try {
    // 1. client.downloadMessageApp 200 vs 409
    const dlOk = await client.downloadMessageApp('t1', 'm_app_single', { rev: 0 });
    assert.equal(dlOk?.name, '日报卡片-v0.html');
    assert.equal(dlOk?.mime, 'text/html');
    const dl409 = await client.downloadMessageApp('t1', 'm_app_multi', { rev: 0 });
    assert.equal(dl409, null);

    // 2. forwardBotMedia: show_html 直发 + 去重 + rev 更新重发 + 409 静默跳过
    const appMsg = { id: 'm_app_single', role: 'bot', kind: 'app', app: { source: 'html', title: '日报卡片', rev: 0 } };
    assert.equal(await forwardBotMedia(bridge, 't1', [appMsg]), 1);
    assert.equal(filesSent.length, 1);
    assert.equal(filesSent[0].name, '日报卡片-v0.html');
    assert.equal(filesSent[0].content.includes('sk-proj-1234567890'), false, 'show_html .html 必须完成凭证脱敏');

    assert.equal(await forwardBotMedia(bridge, 't1', [appMsg]), 0, '同 rev 不得重复发送');
    appRev = 1;
    assert.equal(await forwardBotMedia(bridge, 't1', [{ ...appMsg, app: { ...appMsg.app, rev: 1 } }]), 1);
    assert.equal(filesSent[1].name, '日报卡片-v1.html');

    const multiAppMsg = { id: 'm_app_multi', role: 'bot', kind: 'app', text: '多文件页请在面板打开', app: { source: 'html', title: '多文件页', rev: 0 } };
    assert.equal(await forwardBotMedia(bridge, 't1', [multiAppMsg]), 0);
    assert.equal(telemetry.some((t) => t.type === 'media_failed'), false, '409 多文件应用不得触发 media_failed');

    // 3. 单 HTML zip 兜底拆包 vs 多文件 zip 保留
    client.downloadMessageFile = async (_tid, _mid, fp) => ({
      buf: String(fp).includes('single') ? singleZip : multiZip,
      mime: 'application/zip',
      name: path.basename(String(fp)),
    });
    const zipSingleMsg = { id: 'm_zip_1', role: 'bot', kind: 'text', attachments: [{ path: '/tmp/single.zip', name: 'single.zip', mime: 'application/zip' }] };
    const zipMultiMsg = { id: 'm_zip_2', role: 'bot', kind: 'text', attachments: [{ path: '/tmp/multi.zip', name: 'multi.zip', mime: 'application/zip' }] };
    assert.equal(await forwardBotMedia(bridge, 't1', [zipSingleMsg, zipMultiMsg]), 2);
    assert.equal(filesSent[2].name, 'cobot-attachment-test.html');
    assert.equal(filesSent[2].content.includes('sk-proj-1234567890'), false, 'zip 解包出的 .html 必须走脱敏');
    assert.equal(filesSent[3].name, 'multi.zip');

    // 4. TurnTracker: 仅有 show_html 消息时（无 text 消息）直接发送 .html 且不误报空回复错误
    client.getMessages = async () => ({
      messages: [
        { id: 'u_req', role: 'user', text: '发网页' },
        { id: 'm_app_single', role: 'bot', requestMessageId: 'u_req', kind: 'app', app: { source: 'html', title: '日报卡片', rev: 2 } },
      ],
    });
    appRev = 2;
    const tracker = bridge.trackTurn({
      key: 't1:u_req',
      botId: 'b1',
      botName: 'co-bot',
      threadId: 't1',
      reqMsgId: 'u_req',
      sendId: null,
    });
    await tracker.complete('idle');
    assert.equal(filesSent.length, 5);
    assert.equal(filesSent[4].name, '日报卡片-v2.html');
    assert.equal(sent.some((s) => s.text.includes('未返回有效回复')), false);
  } finally {
    await bridge.stop().catch(() => {});
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
