import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../../src/config.ts';
import { writeJsonAtomic } from '../../../../src/format.ts';
import { createApp } from '../../../../src/index.ts';
import type { OmbMessage } from '../../../../src/openmausbot/types.ts';
import type { WebServer } from '../../../../src/web/server.ts';
import { startMockOmb } from '../../../../test/helpers/mock-omb.ts';

interface InstanceInfo {
  pid: number;
  baseUrl: string;
  mockOmbUrl: string;
  dataDir: string;
  outDir: string;
  revision: string;
  isolated: boolean;
  startedAt: string;
}

interface CapturedEvent {
  id?: string;
  from?: string;
  chatId?: string;
  text?: string;
  file?: { id: string; name: string; mime: string; size: number; url: string };
  actions?: Array<{ label: string; text: string }>;
  kind?: string;
}

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const flags: Record<string, string> = {};
  for (let i = (cmd === 'help' && argv[0]?.startsWith('--') ? 0 : 1); i < argv.length; i += 1) {
    const k = argv[i];
    if (!k?.startsWith('--')) continue;
    const eq = k.indexOf('=');
    if (eq >= 0) {
      flags[k.slice(2, eq)] = k.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      flags[k.slice(2)] = argv[++i];
    } else {
      flags[k.slice(2)] = 'true';
    }
  }
  return { cmd, flags };
}

function gitRev(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function readInstance(flagInstance?: string): InstanceInfo | null {
  if (!flagInstance) return null;
  return JSON.parse(fs.readFileSync(flagInstance, 'utf8')) as InstanceInfo;
}

function resolveBaseUrl(flags: Record<string, string>): string {
  if (flags['base-url']) return flags['base-url'].replace(/\/+$/, '');
  const inst = readInstance(flags.instance);
  if (inst?.baseUrl) return inst.baseUrl.replace(/\/+$/, '');
  throw new Error('Missing --base-url or --instance');
}

function buildLongMarkdownReport(): string {
  const body = Array.from({ length: 48 }, (_, i) => (
    `第 ${i + 1} 节说明：长连接保活需要在客户端、负载均衡与上游服务端之间保持超时梯度一致，防止半开连接引发偶发卡顿与重试风暴。`
  )).join('\n\n');
  return [
    '# Node HTTP 服务长连接治理报告',
    '',
    '## 一、背景与超时梯度',
    '',
    '客户端空闲超时应短于反向代理与服务端 Keep-Alive 超时。',
    '',
    '## 二、方案参数对比',
    '',
    '| 方案 | 连接复用 | 超时粒度 | 适用场景 |',
    '| --- | --- | --- | --- |',
    '| `http.Agent` | 显式开启 | socket timeout | 简单内部调用 |',
    '| `undici` | 默认池化 | 分阶段可控 | 高并发出站 |',
    '',
    '```diff',
    '- keepAliveTimeout: 65000',
    '+ keepAliveTimeout: 4000',
    '```',
    '',
    '## 三、上线检查清单',
    '',
    '- [ ] 配置客户端空闲回收小于服务端 Keep-Alive',
    '- [ ] 开启诊断事件与连接池指标采样',
    '',
    body,
  ].join('\n');
}

function buildTableSplitReply(): string {
  const rows = Array.from({ length: 22 }, (_, i) => (
    `| ${i + 1}. 策略_${i + 1} | \`Map/LRU\` | 高并发读缓存与热点隔离场景_${i + 1} | \`ttl=${(i + 1) * 5}s, maxEntries=${(i + 1) * 100}\` |`
  ));
  return [
    '| 缓存策略 | 典型实现 | 适用场景 | 关键参数 |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

async function runServe(outDir: string): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-verify-data-'));
  const omb = await startMockOmb(
    [{ id: 'b1', name: 'co-bot', threadId: 't_self', chiefOfStaff: true }],
    { queueWhenBusy: true, groups: [{ id: 'grp_omb', name: 'OpsRoom', threadId: 't_omb' }] },
  );

  omb.setScenario((ctx) => {
    const raw = String(ctx.reqMsg?.text ?? '');
    const userMsg = raw.split(/\n+/).pop() || raw;
    const reply = (text: string): void => {
      const m: OmbMessage = {
        id: ctx.nextId(),
        role: 'bot',
        kind: 'text',
        threadId: ctx.threadId,
        requestMessageId: ctx.reqMsg.id,
        text,
        turnTerminal: true,
      };
      ctx.messages.push(m);
      ctx.jobs.set(ctx.threadId, { state: 'completed', version: `v_${m.id}`, needsInput: [] });
      ctx.broadcast({ kind: 'message', threadId: ctx.threadId, message: m });
    };

    if (userMsg.includes('[LONG_REPORT]')) {
      reply(buildLongMarkdownReport());
      return;
    }
    if (userMsg.includes('[TABLE_SPLIT]')) {
      reply(buildTableSplitReply());
      return;
    }
    if (userMsg.includes('[CARD_TEST]')) {
      const cardMsg: OmbMessage = {
        id: ctx.nextId(),
        role: 'bot',
        kind: 'card',
        threadId: ctx.threadId,
        requestMessageId: ctx.reqMsg.id,
        card: {
          requestId: `req_${ctx.reqMsg.id}`,
          requestType: 'question',
          title: '选择发布策略',
          questions: [
            { question: '请选择灰度比例', header: '灰度', options: ['10% 灰度', '全量发布'] },
          ],
        },
      };
      ctx.messages.push(cardMsg);
      ctx.jobs.set(ctx.threadId, {
        state: 'needs-input',
        version: `v_${cardMsg.id}`,
        needsInput: [{ requestId: cardMsg.card!.requestId }],
      });
      ctx.broadcast({ kind: 'message', threadId: ctx.threadId, message: cardMsg });
      return;
    }
    if (userMsg.includes('[SLOW_TASK]')) {
      return;
    }
    reply(`已收到并完成：${userMsg}`);
  });

  const cfgPath = path.join(dataDir, 'verify-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    openmausbot: { url: omb.baseUrl, timeoutMs: 5000, token: '', autoStart: false, cliComputerOff: false },
    channel: { use: 'sim', options: {} },
    web: { host: '127.0.0.1', port: 0 },
    dataDir,
    selfChat: { trigger: '@bot', resultChars: 1200, longReplyFormat: 'auto', followUpWindowMs: 120_000 },
    chats: { mode: 'owner_everywhere' },
  }, null, 2));

  const cfg = loadConfig([], cfgPath);
  const { kernel } = await createApp(cfg, { ensureOmb: false, channelOverride: 'sim' });
  await kernel.start();
  const web = kernel.get('web') as WebServer;
  const port = (web.server!.address() as AddressInfo).port;
  const info: InstanceInfo = {
    pid: process.pid,
    baseUrl: `http://127.0.0.1:${port}`,
    mockOmbUrl: omb.baseUrl,
    dataDir,
    outDir: path.resolve(outDir),
    revision: gitRev(),
    isolated: true,
    startedAt: new Date().toISOString(),
  };
  writeJsonAtomic(path.join(outDir, 'instance.json'), info);

  const shutdown = async (): Promise<void> => {
    await kernel.stop().catch(() => {});
    await omb.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

async function runLaunch(outDir: string): Promise<void> {
  const absOut = path.resolve(outDir || path.join(os.tmpdir(), `cobot-verify-${Date.now()}`));
  fs.mkdirSync(absOut, { recursive: true });
  const instPath = path.join(absOut, 'instance.json');
  if (fs.existsSync(instPath)) fs.rmSync(instPath, { force: true });
  const scriptPath = fileURLToPath(import.meta.url);
  const logPath = path.join(absOut, 'server.log');
  const logFd = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, [scriptPath, '__serve', '--out', absOut], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    cwd: process.cwd(),
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 20_000;
  let info: InstanceInfo | null = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(instPath)) {
      try {
        info = JSON.parse(fs.readFileSync(instPath, 'utf8')) as InstanceInfo;
        const st = await fetch(`${info.baseUrl}/api/status`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json()) as {
          ok?: boolean;
          bridge?: { connected?: boolean };
        };
        if (st.ok && st.bridge?.connected) {
          console.log(JSON.stringify(info, null, 2));
          return;
        }
      } catch { /* wait until ready */ }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (info?.pid) {
    try { process.kill(info.pid); } catch { /* ignore */ }
  }
  throw new Error(`Timed out waiting for isolated verify-cobot instance; see ${logPath}`);
}

async function runDoctor(baseUrl: string): Promise<void> {
  const stBefore = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()) as {
    ok?: boolean;
    runtime?: { pid?: number };
    im?: { clients?: number };
    openmausbot?: { ok?: boolean; version?: string };
    bridge?: { connected?: boolean; activeTurns?: number; inbox?: { total?: number }; stateSaveErrors?: number };
  };
  const t0 = Date.now();
  const headRes = await fetch(`${baseUrl}/events`, { method: 'HEAD', signal: AbortSignal.timeout(1500) });
  const headMs = Date.now() - t0;
  const stAfter = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()) as typeof stBefore;
  const dbg = await fetch(`${baseUrl}/api/debug/events?limit=5`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()) as { ok?: boolean };
  const healthy = Boolean(
    stAfter.ok &&
    stAfter.openmausbot?.ok &&
    stAfter.bridge?.connected &&
    headRes.status === 200 &&
    dbg.ok &&
    stBefore.im?.clients === stAfter.im?.clients &&
    (stAfter.bridge?.stateSaveErrors ?? 0) === 0,
  );
  const out = {
    healthy,
    baseUrl,
    revision: gitRev(),
    pid: stAfter.runtime?.pid,
    ombVersion: stAfter.openmausbot?.version,
    headStatus: headRes.status,
    headMs,
    sseClientsBefore: stBefore.im?.clients ?? 0,
    sseClientsAfter: stAfter.im?.clients ?? 0,
    activeTurns: stAfter.bridge?.activeTurns ?? -1,
    inboxTotal: stAfter.bridge?.inbox?.total ?? -1,
  };
  console.log(JSON.stringify(out, null, 2));
  if (!healthy) process.exitCode = 1;
}

class SseRecorder {
  events: CapturedEvent[] = [];
  private ac = new AbortController();
  private done: Promise<void> | null = null;

  start(baseUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      this.done = (async () => {
        try {
          const res = await fetch(`${baseUrl}/events`, { signal: this.ac.signal });
          if (!res.ok || !res.body) throw new Error(`SSE status ${res.status}`);
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
            let cut: number;
            while ((cut = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, cut);
              buf = buf.slice(cut + 2);
              for (const line of block.split('\n')) {
                if (!line.startsWith('data:')) continue;
                const ev = JSON.parse(line.slice(5).trim()) as CapturedEvent;
                if (ev.kind === 'history_end' && !settled) {
                  settled = true;
                  resolve();
                } else if (ev.id && ev.from === 'bot') {
                  this.events.push(ev);
                }
              }
            }
          }
        } catch (e) {
          if (!settled && (e as Error)?.name !== 'AbortError') reject(e);
        }
      })();
    });
  }

  async waitFor(pred: (items: CapturedEvent[]) => boolean, timeoutMs = 8000): Promise<CapturedEvent[]> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred(this.events)) return this.events;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for SSE condition; captured=${JSON.stringify(this.events.map((e) => e.text || e.file?.name))}`);
  }

  async close(): Promise<void> {
    this.ac.abort();
    await this.done?.catch(() => {});
  }
}

async function sendMsg(baseUrl: string, text: string, chatId = 'self', sender = 'me', replyTo?: string): Promise<string> {
  const res = await fetch(`${baseUrl}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chatId, sender, text, ...(replyTo ? { replyTo } : {}) }),
  }).then((r) => r.json()) as { ok?: boolean; id?: string; error?: string };
  if (!res.ok || !res.id) throw new Error(`/send failed: ${res.error || JSON.stringify(res)}`);
  return res.id;
}

async function getStatus(baseUrl: string): Promise<Record<string, unknown>> {
  return await fetch(`${baseUrl}/api/status`).then((r) => r.json()) as Record<string, unknown>;
}

async function driveFeature(baseUrl: string, feature: string, outDir: string): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  const rec = new SseRecorder();
  await rec.start(baseUrl);
  const steps: Array<Record<string, unknown>> = [];

  try {
    if (feature === 'self-chat-and-long-reply') {
      const idxBefore = rec.events.length;
      await sendMsg(baseUrl, '@bot hello quick check');
      await rec.waitFor((arr) => arr.slice(idxBefore).some((e) => String(e.text || '').includes('hello quick check')));
      steps.push({ action: 'basic-chat', reply: rec.events.slice(idxBefore).map((e) => e.text) });

      const idxLong = rec.events.length;
      await sendMsg(baseUrl, '[LONG_REPORT]');
      await rec.waitFor((arr) => arr.slice(idxLong).some((e) => Boolean(e.file?.url?.startsWith('/files/'))));
      const longEvs = rec.events.slice(idxLong);
      const preview = longEvs.find((e) => String(e.text || '').includes('完整回复见下一条附件'));
      const fileEv = longEvs.find((e) => e.file?.url);
      if (!preview || !fileEv?.file?.url) throw new Error('Missing preview or attachment bubble');
      const fileResp = await fetch(`${baseUrl}${fileEv.file.url}`);
      const htmlBody = await fileResp.text();
      const csp = fileResp.headers.get('content-security-policy') || '';
      if (fileResp.status !== 200 || !csp.includes("script-src 'none'") || /<script\b/i.test(htmlBody) || !htmlBody.includes('<details class="raw-md">')) {
        throw new Error(`Invalid HTML attachment response: status=${fileResp.status} csp=${csp}`);
      }
      steps.push({ action: 'long-report-html', previewText: preview.text, file: fileEv.file, csp, htmlLength: htmlBody.length });

      const idxTbl = rec.events.length;
      await sendMsg(baseUrl, '[TABLE_SPLIT]');
      await rec.waitFor((arr) => arr.slice(idxTbl).some((e) => Boolean(e.file?.url?.startsWith('/files/'))));
      const tblEvs = rec.events.slice(idxTbl);
      const tblPreview = tblEvs.find((e) => String(e.text || '').includes('完整回复见下一条附件'));
      const tblFile = tblEvs.find((e) => e.file?.url);
      if (!tblPreview || !tblFile?.file?.url) throw new Error('Missing preview or .html attachment for 22-row table');
      const tblResp = await fetch(`${baseUrl}${tblFile.file.url}`);
      const tblHtml = await tblResp.text();
      if (tblResp.status !== 200 || !tblHtml.includes('缓存策略') || !tblHtml.includes('<table') || /<script\b/i.test(tblHtml)) {
        throw new Error(`Invalid table HTML attachment: status=${tblResp.status}`);
      }
      steps.push({ action: 'table-html', previewText: tblPreview.text, file: tblFile.file, htmlLength: tblHtml.length });

      const idxBye = rec.events.length;
      await sendMsg(baseUrl, 'bye');
      await rec.waitFor((arr) => arr.slice(idxBye).some((e) => String(e.text || '').includes('已结束连续对话')));
      const st = await getStatus(baseUrl) as { bridge?: { stickyActive?: boolean } };
      if (st.bridge?.stickyActive !== false) throw new Error('stickyActive expected false after bye');
      steps.push({ action: 'bye', stickyActive: st.bridge.stickyActive });
    } else if (feature === 'cross-chat-governance') {
      await sendMsg(baseUrl, 'ping in dev group', 'grp_dev', 'alice');
      const idxChats = rec.events.length;
      await sendMsg(baseUrl, '@bot chats');
      await rec.waitFor((arr) => arr.slice(idxChats).some((e) => String(e.text || '').includes('grp_dev')));
      const idxMute = rec.events.length;
      await sendMsg(baseUrl, '@bot mute grp_dev');
      await rec.waitFor((arr) => arr.slice(idxMute).some((e) => String(e.text || '').includes('已静音')));
      const stMuted = await getStatus(baseUrl) as { chatPolicy?: { muted?: string[] } };
      if (!stMuted.chatPolicy?.muted?.includes('grp_dev')) throw new Error('grp_dev missing from chatPolicy.muted');
      const idxUnmute = rec.events.length;
      await sendMsg(baseUrl, '@bot unmute grp_dev');
      await rec.waitFor((arr) => arr.slice(idxUnmute).some((e) => String(e.text || '').includes('已解除')));
      steps.push({ action: 'chats-mute-unmute', mutedThenUnmuted: true });
    } else if (feature === 'cards-and-inbox') {
      const idxCard = rec.events.length;
      await sendMsg(baseUrl, '@bot [CARD_TEST]');
      await rec.waitFor((arr) => arr.slice(idxCard).some((e) => String(e.text || '').includes('选择发布策略')));
      const stPending = await getStatus(baseUrl) as { bridge?: { pendingCards?: number; inbox?: { total?: number } } };
      if ((stPending.bridge?.pendingCards ?? 0) < 1) throw new Error('Expected pendingCards >= 1');
      const idxAns = rec.events.length;
      await sendMsg(baseUrl, '1');
      await rec.waitFor((arr) => arr.slice(idxAns).some((e) => String(e.text || '').includes('已采用方案')));
      const stDone = await getStatus(baseUrl) as { bridge?: { pendingCards?: number; activeTurns?: number } };
      if (stDone.bridge?.pendingCards !== 0) throw new Error('Expected pendingCards === 0 after answering');
      steps.push({ action: 'question-card-roundtrip', pendingBefore: stPending.bridge?.pendingCards, pendingAfter: stDone.bridge?.pendingCards });
    } else if (feature === 'concurrency-steer-cancel') {
      await sendMsg(baseUrl, '@bot [SLOW_TASK]');
      await new Promise((r) => setTimeout(r, 120));
      const idxQ = rec.events.length;
      await sendMsg(baseUrl, '@bot queued second request');
      await rec.waitFor((arr) => arr.slice(idxQ).some((e) => String(e.text || '').includes('已排队')));
      const idxCancel = rec.events.length;
      await sendMsg(baseUrl, '@bot cancel');
      await rec.waitFor((arr) => arr.slice(idxCancel).some((e) => String(e.text || '').includes('取消排队')));
      const idxStop = rec.events.length;
      await sendMsg(baseUrl, '@bot stop');
      await rec.waitFor((arr) => arr.slice(idxStop).some((e) => String(e.text || '').includes('已请求停止')));
      await new Promise((r) => setTimeout(r, 150));
      const stEnd = await getStatus(baseUrl) as { bridge?: { activeTurns?: number; queuedCount?: number } };
      if (stEnd.bridge?.activeTurns !== 0 || stEnd.bridge?.queuedCount !== 0) {
        throw new Error(`Expected activeTurns=0, queuedCount=0; got ${JSON.stringify(stEnd.bridge)}`);
      }
      steps.push({ action: 'queue-cancel-and-stop', activeTurnsAfter: stEnd.bridge.activeTurns, queuedAfter: stEnd.bridge.queuedCount });
    } else if (feature === 'debug-and-health') {
      const simRes = await fetch(`${baseUrl}/sim`);
      const dbgPage = await fetch(`${baseUrl}/debug`);
      const headEv = await fetch(`${baseUrl}/events`, { method: 'HEAD' });
      const dbgEv = await fetch(`${baseUrl}/api/debug/events?limit=20`).then((r) => r.json()) as { ok?: boolean; events?: unknown[] };
      const bundle = await fetch(`${baseUrl}/api/debug/bundle`).then((r) => r.json()) as { status?: unknown; sanitizedConfig?: unknown; events?: unknown[] };
      const u = new URL(baseUrl);
      const rawBadUrl = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: u.hostname, port: Number(u.port) }, () => {
          sock.write(`GET http://[bad HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n\r\n`);
        });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (c) => { buf += c; });
        sock.on('end', () => resolve(buf));
        sock.on('error', reject);
      });
      if (simRes.status !== 200 || dbgPage.status !== 200 || headEv.status !== 200 || !dbgEv.ok || !bundle.status || !bundle.sanitizedConfig || !/^HTTP\/1\.1 400\b/.test(rawBadUrl)) {
        throw new Error(`debug-and-health check failed: sim=${simRes.status} dbg=${dbgPage.status} head=${headEv.status} dbgEv=${dbgEv.ok} bundle=${Boolean(bundle.status)} bad=${rawBadUrl.split('\r\n')[0]}`);
      }
      steps.push({
        action: 'http-endpoints-and-malformed-url',
        simStatus: simRes.status,
        debugStatus: dbgPage.status,
        headEventsStatus: headEv.status,
        debugEventsCount: dbgEv.events?.length ?? 0,
        malformedUrlStatusLine: rawBadUrl.split('\r\n')[0],
      });
    } else {
      throw new Error(`Unknown feature "${feature}". Valid: self-chat-and-long-reply, cross-chat-governance, cards-and-inbox, concurrency-steer-cancel, debug-and-health`);
    }
  } finally {
    await rec.close();
  }

  const finalStatus = await getStatus(baseUrl);
  const proof = {
    verdict: 'VERIFIED',
    feature,
    baseUrl,
    revision: gitRev(),
    capturedAt: new Date().toISOString(),
    steps,
    finalStatus: {
      ok: finalStatus.ok,
      bridge: finalStatus.bridge,
      im: finalStatus.im,
    },
  };
  const proofPath = path.join(outDir, `${feature}.proof.json`);
  writeJsonAtomic(proofPath, proof);
  console.log(JSON.stringify({ verdict: 'VERIFIED', feature, proofPath }, null, 2));
}

function runCleanup(flags: Record<string, string>): void {
  const inst = readInstance(flags.instance);
  if (!inst) throw new Error('Missing --instance <instance.json>');
  if (!inst.isolated || !Number.isInteger(inst.pid) || inst.pid <= 0 || inst.pid === process.pid) {
    throw new Error('Refusing cleanup: instance is not a verified isolated pid');
  }
  let killed: boolean;
  try {
    process.kill(inst.pid);
    killed = true;
  } catch {
    killed = false;
  }
  let dataRemoved = false;
  if (inst.dataDir && path.basename(inst.dataDir).startsWith('cobot-verify-data-') && fs.existsSync(inst.dataDir)) {
    fs.rmSync(inst.dataDir, { recursive: true, force: true });
    dataRemoved = true;
  }
  console.log(JSON.stringify({ cleaned: true, pid: inst.pid, killed, dataRemoved, evidencePreservedIn: inst.outDir }, null, 2));
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (cmd === '__serve') {
  await runServe(flags.out || path.join(os.tmpdir(), 'cobot-verify-serve'));
} else if (cmd === 'launch') {
  await runLaunch(flags.out || path.join(os.tmpdir(), `cobot-verify-${Date.now()}`));
} else if (cmd === 'doctor') {
  await runDoctor(resolveBaseUrl(flags));
} else if (cmd === 'drive') {
  const baseUrl = resolveBaseUrl(flags);
  const feature = flags.feature || '';
  const outDir = flags.out || path.join(os.tmpdir(), `cobot-verify-proof-${Date.now()}`);
  await driveFeature(baseUrl, feature, outDir);
} else if (cmd === 'cleanup') {
  runCleanup(flags);
} else {
  console.log('Usage: node .agents/skills/verify-cobot/scripts/verify-cobot.ts <launch|doctor|drive|cleanup> [--out dir] [--instance file] [--base-url url] [--feature id]');
}
