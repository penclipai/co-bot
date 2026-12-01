import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { defaults, validateConfig } from '../src/config.ts';
import { createApp } from '../src/index.ts';
import { OpenMausBotBridge } from '../src/openmausbot/bridge.ts';
import { OpenMausBotClient, pickChiefBot } from '../src/openmausbot/client.ts';
import type { BridgeTransport, OmbBot, OmbMessage, OmbSseEvent } from '../src/openmausbot/types.ts';
import type { AppConfig, ChannelSendOptions, InboundEvent } from '../src/types.ts';

const until = (fn: () => boolean, ms = 3000): Promise<void> => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const check = () => {
    if (fn()) return resolve();
    if (Date.now() - t0 > ms) return reject(new Error(`timeout: ${fn.toString()}`));
    setTimeout(check, 15);
  };
  check();
});

function makeTransport() {
  const sent: Array<{ id: string; chatId: string; text: string } & ChannelSendOptions> = [];
  let onMsg: ((ev: InboundEvent) => unknown) | null = null;
  let seq = 0;
  const transport: BridgeTransport = {
    selfChatId: 'chat_self',
    canFiles: false,
    capabilities: { markdown: true, files: false, images: false, replyTo: true, actions: true, history: false, maxChars: 0 },
    status() { return { kind: 'mock', connected: true, selfChatId: 'chat_self' }; },
    async start(cb) { onMsg = cb; },
    async stop() {},
    async send(chatId: string, text: string, opts: ChannelSendOptions = {}) {
      const id = `b_${++seq}`;
      sent.push({ id, chatId, text, ...opts });
      return id;
    },
  };
  return {
    sent,
    async emitUser(text: string) {
      await onMsg?.({
        id: `u_${++seq}`,
        ts: Date.now(),
        chat: { id: 'chat_self', type: 'self', name: '自聊' },
        sender: { id: 'me', name: '我', isSelf: true },
        text,
      });
    },
    transport,
  };
}

function makeMultiTeamServer(botsRef: { list: OmbBot[] }) {
  const patches: Array<{ botId: string; patch: Record<string, unknown> }> = [];
  const dispatched: Array<{ botId: string; threadId: string; text: string }> = [];
  const threadMsgs = new Map<string, OmbMessage[]>();
  const sseClients = new Set<http.ServerResponse>();
  let msgSeq = 0;

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const readJson = async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    };

    if (req.method === 'GET' && u.pathname === '/api/health') {
      return json(200, { app: 'openmausbot', version: '0.1.187-test', box: 'off' });
    }
    if (req.method === 'GET' && u.pathname === '/.well-known/openmausbot/environment') {
      return json(200, { capabilities: { selfUpdate: 'operator' } });
    }
    if (req.method === 'GET' && u.pathname === '/api/auth/session') {
      return json(200, { kind: 'loopback', scopes: ['admin', 'client'] });
    }
    if (req.method === 'GET' && u.pathname === '/api/bots') {
      return json(200, { bots: botsRef.list, groups: [] });
    }
    if (req.method === 'GET' && u.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ kind: 'hello', cursor: '1' } satisfies OmbSseEvent)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const patchMatch = /^\/api\/bots\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'PATCH' && patchMatch) {
      const botId = decodeURIComponent(patchMatch[1]);
      const patch = await readJson();
      patches.push({ botId, patch });
      const b = botsRef.list.find((x) => x.id === botId);
      if (b) Object.assign(b, patch);
      return json(200, { ok: true, bot: b });
    }
    const msgMatch = /^\/api\/bots\/([^/]+)\/messages$/.exec(u.pathname);
    if (req.method === 'POST' && msgMatch) {
      const botId = decodeURIComponent(msgMatch[1]);
      const body = await readJson();
      const b = botsRef.list.find((x) => x.id === botId);
      const threadId = String(body.threadId || b?.threadId || '');
      const text = String(body.text || '');
      const sendId = String(body.sendId || '');
      const reqId = `req_${++msgSeq}`;
      dispatched.push({ botId, threadId, text });
      const userMsg: OmbMessage = { id: reqId, role: 'user', kind: 'text', threadId, text, sendId };
      const botMsg: OmbMessage = {
        id: `bot_${reqId}`,
        role: 'bot',
        kind: 'text',
        threadId,
        requestMessageId: reqId,
        text: `[${b?.name || botId}] 收到：${text}`,
        turnTerminal: true,
      };
      threadMsgs.set(threadId, [userMsg, botMsg]);
      setTimeout(() => {
        for (const c of sseClients) {
          c.write(`data: ${JSON.stringify({ kind: 'message', threadId, message: botMsg })}\n\n`);
        }
      }, 10);
      return json(202, { ok: true, threadId, message: userMsg });
    }
    const jobMatch = /^\/api\/threads\/([^/]+)\/job$/.exec(u.pathname);
    if (req.method === 'GET' && jobMatch) {
      return json(200, { state: 'completed', version: 'v1', needsInput: [] });
    }
    const msgsMatch = /^\/api\/threads\/([^/]+)\/messages$/.exec(u.pathname);
    if (req.method === 'GET' && msgsMatch) {
      const tid = decodeURIComponent(msgsMatch[1]);
      return json(200, { messages: threadMsgs.get(tid) ?? [] });
    }
    return json(404, { error: 'not found' });
  });

  return { server, patches, dispatched, sseClients };
}

test('pickChiefBot handles unshifted team chiefs, sectioned chiefs, defaultBot, preferredBotId, and co-bot exact match', async () => {
  // 场景 1：新团队总协调 unshift 在数组最前（index 0），原根级总协调（未叫 co-bot）在 index 1
  const botsUnshifted: OmbBot[] = [
    { id: 'b-rd', name: '研发总管', threadId: 't_rd', chiefOfStaff: true, section: '研发部', createdAt: 2000 },
    { id: 'b-root', name: '总助', threadId: 't_root', chiefOfStaff: true, section: '', createdAt: 1000 },
    { id: 'b-dev', name: '研发专员', threadId: 't_dev', chiefOfStaff: false, section: '研发部', createdAt: 2100 },
  ];
  assert.equal(pickChiefBot(botsUnshifted)?.id, 'b-root');

  const client = new OpenMausBotClient({ baseUrl: 'http://127.0.0.1:8799' });
  client.listBots = async () => ({ bots: botsUnshifted, groups: [] });
  assert.equal((await client.resolveBot(''))?.id, 'b-root');
  assert.equal((await client.resolveBot('bot'))?.id, 'b-root');
  assert.equal((await client.resolveBot('co-bot'))?.id, 'b-root');
  assert.equal((await client.resolveBot('研发总管'))?.id, 'b-rd');

  // 场景 2：所有总协调都有非空 section 且无 defaultBot -> 最早 createdAt 胜出而非 unshift 的 index 0
  const sectioned: OmbBot[] = [
    { id: 'b-sec-new', name: '市场总管', threadId: 't_m', chiefOfStaff: true, section: '市场部', createdAt: 3000 },
    { id: 'b-sec-old', name: '产品总管', threadId: 't_p', chiefOfStaff: true, section: '产品部', createdAt: 1000 },
  ];
  assert.equal(pickChiefBot(sectioned)?.id, 'b-sec-old');

  // 场景 3：defaultBot 优先级高于较早的非 default 总协调
  const withDefault: OmbBot[] = [
    { id: 'b-early', name: '团队A总管', threadId: 't_a', chiefOfStaff: true, section: '', createdAt: 1000 },
    { id: 'b-def', name: '主总管', threadId: 't_def', chiefOfStaff: true, section: '核心组', defaultBot: { person: 'owner' }, createdAt: 2000 },
  ];
  assert.equal(pickChiefBot(withDefault)?.id, 'b-def');

  // 场景 4：preferredBotId 锁定原主协调（即使后续新增了根级 section="" 总协调）
  const withPersistedPin: OmbBot[] = [
    { id: 'b-new-root', name: '新根总管', threadId: 't_nr', chiefOfStaff: true, section: '', createdAt: 500 },
    { id: 'b-root', name: '总助', threadId: 't_root', chiefOfStaff: true, section: '', createdAt: 1000 },
  ];
  assert.equal(pickChiefBot(withPersistedPin, { preferredBotId: 'b-root' })?.id, 'b-root');

  // 场景 5：显式 selfChat.chiefBot 覆盖持久化与默认判定
  assert.equal(pickChiefBot(botsUnshifted, { chiefBot: '研发总管', preferredBotId: 'b-root' })?.id, 'b-rd');
  assert.equal(pickChiefBot(botsUnshifted, { chiefBot: 'b-rd', preferredBotId: 'b-root' })?.id, 'b-rd');

  // 场景 6：当确实存在名为 co-bot 的 Bot 时，@co-bot 优先精确匹配，而 @bot 仍走 pickChiefBot
  const namedCobot: OmbBot[] = [
    { id: 'b-named-cobot', name: 'co-bot', threadId: 't_cb', chiefOfStaff: true, section: '专项组', createdAt: 2000 },
    { id: 'b-root', name: '总助', threadId: 't_root', chiefOfStaff: true, section: '', createdAt: 1000 },
  ];
  client.listBots = async () => ({ bots: namedCobot, groups: [] });
  assert.equal((await client.resolveBot('co-bot'))?.id, 'b-named-cobot');
  assert.equal((await client.resolveBot('bot'))?.id, 'b-root');
});

test('Multi-team bridge routing, syncChiefIdentity isolation, @bot status labels, persistence pin, and chiefBot override', async () => {
  const botsRef = {
    list: [
      { id: 'b-rd', name: '研发总管', threadId: 't_rd', chiefOfStaff: true, section: '研发部', createdAt: 2000, title: '研发总协调', soul: '研发团队 Soul' },
      { id: 'b-root', name: '总助', threadId: 't_root', chiefOfStaff: true, section: '', createdAt: 1000, title: '', soul: '自定义总助 Soul' },
      { id: 'b-dev', name: '研发专员', threadId: 't_dev', chiefOfStaff: false, section: '研发部', createdAt: 2100 },
    ] as OmbBot[],
  };
  const omb = makeMultiTeamServer(botsRef);
  await new Promise<void>((r) => omb.server.listen(0, '127.0.0.1', () => r()));
  const port = (omb.server.address() as { port: number }).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-multi-chief-'));

  try {
    const client = new OpenMausBotClient({ baseUrl: `http://127.0.0.1:${port}` });
    const tr = makeTransport();
    const bridge = new OpenMausBotBridge({
      client,
      transport: tr.transport,
      dataDir: tmpDir,
      syncChiefIdentity: true,
      turnStallMs: 0,
      stateSaveDebounceMs: 0,
    });

    await bridge.start();
    assert.equal(bridge.chiefBotId, 'b-root');
    // syncChiefIdentity 不得覆盖新团队总协调 b-rd 的名称与 soul
    assert.equal(omb.patches.some((p) => p.botId === 'b-rd'), false);
    assert.equal(botsRef.list.find((b) => b.id === 'b-rd')?.name, '研发总管');

    // @bot 路由到 b-root；@研发总管 路由到 b-rd
    await tr.emitUser('@bot 你好');
    await until(() => tr.sent.some((m) => m.text.includes('收到：你好')));
    assert.equal(omb.dispatched.at(-1)?.botId, 'b-root');

    await tr.emitUser('@研发总管 查构建');
    await until(() => tr.sent.some((m) => m.text.includes('收到：查构建')));
    assert.equal(omb.dispatched.at(-1)?.botId, 'b-rd');

    // @bot status 区分（主）与（团队总协调）并展示 section，不遮蔽其他团队总协调名称
    await tr.emitUser('@bot status');
    await until(() => tr.sent.some((m) => m.text.includes('**🤖 团队（3）**')));
    const statusText = tr.sent.find((m) => m.text.includes('**🤖 团队（3）**'))!.text;
    assert.match(statusText, /\*\*co-bot\*\*（主）/);
    assert.match(statusText, /\*\*研发总管\*\*（团队总协调） · 研发部/);

    await bridge.stop();

    // 验证 bridge-state.json 已持久化 chiefBotId，重启后即使出现更早的根级总协调仍稳定锁定 b-root
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'bridge-state.json'), 'utf8')) as { chiefBotId?: string };
    assert.equal(saved.chiefBotId, 'b-root');

    botsRef.list.unshift({
      id: 'b-root-new',
      name: '新团队总协调',
      threadId: 't_root_new',
      chiefOfStaff: true,
      section: '',
      createdAt: 500,
    });
    const tr2 = makeTransport();
    const client2 = new OpenMausBotClient({ baseUrl: `http://127.0.0.1:${port}` });
    const bridge2 = new OpenMausBotBridge({
      client: client2,
      transport: tr2.transport,
      dataDir: tmpDir,
      turnStallMs: 0,
      stateSaveDebounceMs: 0,
    });
    await bridge2.start();
    assert.equal(bridge2.chiefBotId, 'b-root');
    await tr2.emitUser('@bot 重启验证');
    await until(() => tr2.sent.some((m) => m.text.includes('收到：重启验证')));
    assert.equal(omb.dispatched.at(-1)?.botId, 'b-root');
    await bridge2.stop();

    // 验证显式配置 chiefBot 名称或 ID 可覆盖持久化绑定
    const tr3 = makeTransport();
    const client3 = new OpenMausBotClient({ baseUrl: `http://127.0.0.1:${port}`, chiefBot: '研发总管' });
    const bridge3 = new OpenMausBotBridge({
      client: client3,
      transport: tr3.transport,
      dataDir: tmpDir,
      chiefBot: '研发总管',
      turnStallMs: 0,
      stateSaveDebounceMs: 0,
    });
    await bridge3.start();
    assert.equal(bridge3.chiefBotId, 'b-rd');
    await tr3.emitUser('@bot 指定团队总协调');
    await until(() => tr3.sent.some((m) => m.text.includes('收到：指定团队总协调')));
    assert.equal(omb.dispatched.at(-1)?.botId, 'b-rd');
    await bridge3.stop();
  } finally {
    for (const c of omb.sseClients) c.end();
    omb.server.closeAllConnections?.();
    await new Promise<void>((r) => omb.server.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openmausbot probe & /api/status preserve distinct team chief names and selfChat.chiefBot validation works', async () => {
  const botsRef = {
    list: [
      { id: 'b-rd', name: '研发总管', threadId: 't_rd', chiefOfStaff: true, section: '研发部', createdAt: 2000 },
      { id: 'b-root', name: '总助', threadId: 't_root', chiefOfStaff: true, section: '', createdAt: 1000 },
    ] as OmbBot[],
  };
  const omb = makeMultiTeamServer(botsRef);
  await new Promise<void>((r) => omb.server.listen(0, '127.0.0.1', () => r()));
  const ombPort = (omb.server.address() as { port: number }).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-probe-multi-'));

  const okVal = validateConfig({ selfChat: { chiefBot: '研发总管' } });
  assert.equal(okVal.errors.length, 0);
  assert.equal(okVal.warnings.length, 0);
  const badVal = validateConfig({ selfChat: { chiefBot: 123 as unknown as string } });
  assert.ok(badVal.errors.some((e) => e.includes('selfChat.chiefBot')));

  const cfg: AppConfig = {
    ...structuredClone(defaults),
    openmausbot: {
      ...defaults.openmausbot,
      url: `http://127.0.0.1:${ombPort}`,
      autoStart: false,
      cliComputerOff: false,
      syncChiefIdentity: false,
    },
    channel: { use: 'sim', options: {} },
    web: { host: '127.0.0.1', port: 0 },
    dataDir: tmpDir,
  };

  const { kernel } = await createApp(cfg);
  try {
    await kernel.start();
    const webSvc = kernel.get<{ server: http.Server }>('web');
    const webPort = (webSvc.server.address() as { port: number }).port;
    const statusRes = await fetch(`http://127.0.0.1:${webPort}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json() as {
      openmausbot: {
        bots: Array<{ id: string; name: string; displayName: string; chiefOfStaff: boolean; primaryChief: boolean; section?: string }>;
      };
    };
    const rootEntry = status.openmausbot.bots.find((b) => b.id === 'b-root');
    const rdEntry = status.openmausbot.bots.find((b) => b.id === 'b-rd');
    assert.ok(rootEntry && rdEntry);
    assert.equal(rootEntry.primaryChief, true);
    assert.equal(rootEntry.displayName, 'co-bot');
    assert.equal(rdEntry.chiefOfStaff, true);
    assert.equal(rdEntry.primaryChief, false);
    assert.equal(rdEntry.displayName, '研发总管');
    assert.equal(rdEntry.section, '研发部');
  } finally {
    await kernel.stop();
    for (const c of omb.sseClients) c.end();
    omb.server.closeAllConnections?.();
    await new Promise<void>((r) => omb.server.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
