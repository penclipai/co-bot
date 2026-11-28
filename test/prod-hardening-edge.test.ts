import assert from 'node:assert/strict';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { OpenMausBotBridge } from '../src/openmausbot/bridge.ts';
import { OpenMausBotClient } from '../src/openmausbot/client.ts';
import { confirmSendBack } from '../src/openmausbot/chat-manager.ts';
import { resolveExplicitTrigger } from '../src/openmausbot/collaborator-router.ts';
import { resolveChatOrId } from '../src/openmausbot/command-helpers.ts';
import { claimUploads } from '../src/openmausbot/delivery.ts';
import { hasNonBotMention, parseInlineTriggerMention, parseStartMention } from '../src/openmausbot/mentions.ts';
import { reconcileActiveBursts } from '../src/openmausbot/queue-and-sse.ts';
import { extractMarkdownTitle, renderMarkdownToHtml } from '../src/openmausbot/reply-html.ts';
import type { OmbMessage } from '../src/openmausbot/types.ts';
import { WebSimTransport } from '../src/im/sim.ts';
import { WebServer } from '../src/web/server.ts';
import { makeIm, type SentImItem, startMockOmb } from './helpers/mock-omb.ts';

test('Unit 6 (P2 Edge Bugs): apostrophes/fullwidth-bang/scoped-npm, exact bot match & mentionsMe fallback order, fences/backslash code, attachment collision, delegation inboxRef, sendBack split & malformed URL 400', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-u6-'));
  const omb = await startMockOmb([
    { id: 'b1', name: 'co-bot', threadId: 't1', chiefOfStaff: true },
    { id: 'b2', name: 'Coder', threadId: 't2', chiefOfStaff: false },
    { id: 'b3', name: 'Plum', threadId: 't3', chiefOfStaff: false },
  ]);

  try {
    // 6a. REPRO7 / REPRO17 / REPRO18: mentions parsing edge cases
    const apo = parseInlineTriggerMention("I don't think it's working @bot help", '@bot');
    assert.equal(apo?.mention, 'bot', 'paired English apostrophes must not swallow inline @bot');
    const bangStart = parseStartMention('@bot！你好', '@bot');
    assert.equal(bangStart?.bang, true, 'full-width ！ after @bot must enable private bang');
    assert.equal(bangStart?.bodyText, '你好');
    const bangInline = parseInlineTriggerMention('please @bot！help', '@bot');
    assert.equal(bangInline?.bang, true, 'full-width ！ in inline mention must enable private bang');
    assert.equal(
      hasNonBotMention('看一下 @types/node 和 @babel/core 的类型', '@bot', [], ['co-bot', 'Coder']),
      false,
      'scoped npm packages must not trigger hasNonBotMention',
    );

    // 6b. REPRO8A / REPRO8B: exact bot match & mentionsMe fallback ordering
    const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
    assert.equal(await client.resolveBot('co'), null, 'ambiguous short prefix co must not hijack co-bot');
    assert.equal((await client.resolveBot('co-bot'))?.id, 'b1');
    assert.equal((await client.resolveBot('cobot'))?.id, 'b1');
    assert.equal((await client.resolveBot('Plum'))?.id, 'b3');

    const bridge = new OpenMausBotBridge({ client, transport: makeIm([]), dataDir: path.join(tmp, 'u6b'), turnStallMs: 0 });
    try {
      const trigRes = await resolveExplicitTrigger(
        bridge,
        '@Alice 顺便 @Coder 看下',
        {
          id: 'm_u6b',
          ts: Date.now(),
          chat: { id: 'grp_u6b', type: 'group' },
          sender: { id: 'me', isSelf: true },
          mentionsMe: true,
          mentions: [{ id: 'u_alice', name: 'Alice', isSelf: false }],
          text: '@Alice 顺便 @Coder 看下',
        },
        ['co-bot', 'Coder', 'Plum'],
        ['co-bot'],
      );
      assert.equal(trigRes.targetBot?.id, 'b2', '@Alice must not hijack subsequent @Coder via mentionsMe fallback');
    } finally {
      await bridge.stop();
    }

    // 6c. REPRO9 / REPRO10: CommonMark fence info (c++, attrs) & inline backtick backslash in reply-html + public/md.js
    const mdSample = '# Title\n\n```c++\nint x = 1;\n```\n\n## After Fence\n\nUse `C:\\temp\\` path.';
    assert.equal(extractMarkdownTitle(mdSample), 'Title');
    const rendered = renderMarkdownToHtml(mdSample);
    assert.ok(rendered.toc.some((h) => h.text === 'After Fence'), 'c++ fence must close properly so following headings enter TOC');
    assert.match(rendered.html, /<code>C:\\temp\\<\/code>/, 'inline code ending with backslash must not break closing backtick');

    const mdJsCode = fs.readFileSync(path.join(process.cwd(), 'public', 'md.js'), 'utf8');
    const winCtx: { window: Record<string, unknown> } = { window: {} };
    vm.runInNewContext(mdJsCode, winCtx);
    const mdSim = (winCtx.window.renderMarkdown as (s: string) => string)(mdSample);
    assert.match(mdSim, /<h2>After Fence<\/h2>/, 'public/md.js must close c++ fence before ## After Fence');
    assert.match(mdSim, /<code>C:\\temp\\<\/code>/, 'public/md.js must render trailing backslash inside backticks');

    // 6d. REPRO11 / CHECK2 / CHECK3: attachment id collision, delegation inboxRef, sendBack maxChars split
    const sent: SentImItem[] = [];
    const tx = { ...makeIm(sent), capabilities: { markdown: true, files: false, maxChars: 40 } };
    tx.download = async (att, dest) => {
      fs.writeFileSync(dest, `payload:${att.id}`);
    };
    const uploadedFiles: Array<{ name: string; content: string }> = [];
    client.uploadFile = async (name, buf) => {
      const content = Buffer.from(buf).toString('utf8');
      uploadedFiles.push({ name, content });
      return { path: `/tmp/${uploadedFiles.length}/${name}` };
    };
    const b6d = new OpenMausBotBridge({ client, transport: tx, dataDir: path.join(tmp, 'u6d'), turnStallMs: 0 });
    try {
      await b6d.start();
      b6d.msgCache.setFileMsg('self', 'msg_same', [
        { id: 'att_one', name: 'report.txt', mime: 'text/plain', chatId: 'self' },
        { id: 'att_two', name: 'report.txt', mime: 'text/plain', chatId: 'self' },
      ]);
      const up = await claimUploads(b6d, 'msg_same', null, 'self');
      assert.equal(up.uploads.length, 2);
      assert.deepEqual(uploadedFiles.map((f) => f.content), ['payload:att_one', 'payload:att_two']);

      const delRes = await b6d.sendDelegation({ id: 'dm_col', name: 'Col', type: 'direct' }, '查下状态');
      assert.equal(delRes.ok, true);
      assert.equal(typeof b6d.delegations.pendingOutbound.get(delRes.id!)?.inboxRef, 'number', 'sendDelegation must allocate inboxRef');

      const longDraft = {
        id: 'draft_u6_split',
        imMsgId: 'im_u6_split',
        originChatId: 'grp_split',
        originChatName: 'SplitGrp',
        originChatType: 'group' as const,
        replyToImMsgId: 'q_u6',
        rawText: 'Paragraph A with enough text here.\n\nParagraph B with another thirty chars.',
        addBotPrefix: false,
        createdAt: Date.now(),
      };
      b6d.privateDrafts.set(longDraft.id, longDraft);
      b6d.pendingSendBacks.set(longDraft.id, { id: longDraft.id, draft: longDraft, text: longDraft.rawText, expiresAt: Date.now() + 60_000 });
      sent.length = 0;
      await confirmSendBack(b6d, longDraft.id);
      const grpMsgs = sent.filter((s) => s.text.includes('Paragraph'));
      assert.ok(grpMsgs.length >= 2, 'confirmSendBack must split body exceeding transport.capabilities.maxChars');
    } finally {
      await b6d.stop();
    }

    // 6e. REPRO16: WebServer returns HTTP 400 instead of 500 on malformed URL
    const srv = new WebServer({ port: 0 });
    await srv.start();
    try {
      const addr = srv.server!.address() as AddressInfo;
      const rawResp = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
          sock.write(`GET http://[bad HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nConnection: close\r\n\r\n`);
        });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (c) => { buf += c; });
        sock.on('end', () => resolve(buf));
        sock.on('error', reject);
      });
      assert.match(rawResp, /^HTTP\/1\.1 400\b/, 'malformed request URL must return 400, not 500');
    } finally {
      await srv.stop();
    }
  } finally {
    await omb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Unit 7 (P2 Sim & Bind Edge): HEAD /events returns 200 without leaking SSE client, getHistory missing beforeMsgId returns [], @bot bind resolves self and space-containing project names', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-u7-'));
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't_self', chiefOfStaff: true }]);
  try {
    // 7a. WebSimTransport HEAD /events and getHistory with missing beforeMsgId
    const web = new WebServer({ host: '127.0.0.1', port: 0, publicDir: path.resolve('public') });
    const sim = new WebSimTransport({
      web,
      filesDir: path.join(tmp, 'sim-files'),
      historyFile: path.join(tmp, 'sim-history.json'),
    });
    await web.start();
    await sim.start(() => {});
    try {
      const port = (web.server!.address() as AddressInfo).port;
      const headRes = await fetch(`http://127.0.0.1:${port}/events`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(300),
      });
      assert.equal(headRes.status, 200, 'HEAD /events must respond 200 immediately');
      assert.equal(sim.status().clients, 0, 'HEAD /events must not register SSE client');

      const id1 = await sim.send('self', 'msg 1');
      await sim.send('self', 'msg 2');
      const missingBefore = await sim.getHistory('self', { limit: 10, beforeMsgId: 'nonexistent_id' });
      assert.deepEqual(missingBefore, [], 'missing beforeMsgId must return empty array instead of newest messages');

      const id2 = await sim.send('self', 'msg 3');
      const validBefore = await sim.getHistory('self', { limit: 10, beforeMsgId: id2 });
      assert.deepEqual(validBefore.map((m) => m.id), [id1, validBefore[1]?.id], 'valid beforeMsgId still returns earlier history');
      assert.equal(validBefore.map((m) => m.text).join(','), 'msg 1,msg 2');
    } finally {
      await sim.stop();
      await web.stop();
    }

    // 7b. @bot bind resolves self -> bridge.selfChat and preserves project names with spaces
    const projDirA = path.join(tmp, 'proj-a');
    const projDirB = path.join(tmp, 'proj-b');
    fs.mkdirSync(projDirA, { recursive: true });
    fs.mkdirSync(projDirB, { recursive: true });
    const sent: SentImItem[] = [];
    const im = makeIm(sent);
    im.selfChatId = 'chat_self_real';
    const b = new OpenMausBotBridge({
      client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
      transport: im,
      dataDir: path.join(tmp, 'u7b'),
      projects: [
        { name: 'order', path: projDirA, aliases: [] },
        { name: 'my proj', path: projDirB, aliases: [] },
      ],
      turnStallMs: 0,
    });
    try {
      await b.start();
      await b.onEvent({
        id: 'b_u7_1',
        ts: Date.now(),
        chat: { id: 'chat_self_real', type: 'self' },
        sender: { id: 'me', isSelf: true },
        text: '@bot bind self order',
      });
      assert.equal(b.chatProjects.get('chat_self_real')?.name, 'order', 'bind self order must bind real selfChatId');
      assert.equal(b.chatProjects.get('self'), undefined, 'bind self order must not bind literal self');

      await b.onEvent({
        id: 'b_u7_2',
        ts: Date.now() + 1,
        chat: { id: 'chat_self_real', type: 'self' },
        sender: { id: 'me', isSelf: true },
        text: '@bot bind my proj',
      });
      assert.equal(b.chatProjects.get('chat_self_real')?.name, 'my proj', 'bind my proj must bind current chat instead of fabricating chat my');
      assert.equal(b.chatProjects.get('my'), undefined, 'must not create phantom binding for first word my');

      await b.onEvent({
        id: 'b_u7_3',
        ts: Date.now() + 2,
        chat: { id: 'chat_self_real', type: 'self' },
        sender: { id: 'me', isSelf: true },
        text: '@bot bind unbind self',
      });
      assert.equal(b.chatProjects.get('chat_self_real'), undefined, 'bind unbind self must unbind real selfChatId');
    } finally {
      await b.stop();
    }
  } finally {
    await omb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Unit 8 (Reviewer Fixes): versionless job awaitsTurnResume no spin, reconcileActiveBursts clears already-delivered done burst, resolveChatOrId fails closed on empty selfChat, external bind unbind blocks cross-chat', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-u8-'));
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't_self', chiefOfStaff: true }]);
  try {
    // 8a. Versionless terminal /job during awaitsTurnResume must not re-enter complete() every 150ms
    {
      const sent: SentImItem[] = [];
      const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
      let jobPolls = 0;
      client.getJob = async () => {
        jobPolls += 1;
        return { state: 'completed', needsInput: [] };
      };
      const b = new OpenMausBotBridge({ client, transport: makeIm(sent), dataDir: path.join(tmp, 'u8a'), turnStallMs: 0, turnTimeoutMs: 5000 });
      omb.setScenario(({ reqMsg, threadId, messages, broadcast, nextId }) => {
        const secCard: OmbMessage = {
          id: nextId(),
          role: 'bot',
          kind: 'secret',
          threadId,
          requestMessageId: reqMsg.id,
          secret: { target: 'openai', label: 'OPENAI_API_KEY' },
        };
        messages.push(secCard);
        broadcast({ kind: 'message', threadId, message: secCard });
      });
      try {
        await b.start();
        await b.onEvent({ id: 'u8a_1', ts: Date.now(), chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot check secret' });
        await new Promise((r) => setTimeout(r, 320));
        assert.ok(jobPolls <= 4, `versionless job awaitsTurnResume must wait cleanly without spinning complete(), got jobPolls=${jobPolls}`);
        assert.equal(b.activeTurns.size, 1);
      } finally {
        await b.stop();
      }
    }

    // 8b. reconcileActiveBursts clears done burst even if mergeText was already delivered
    {
      const b = new OpenMausBotBridge({ client: new OpenMausBotClient({ baseUrl: omb.baseUrl }), transport: makeIm([]), dataDir: path.join(tmp, 'u8b'), turnStallMs: 0 });
      try {
        const msgs = omb.messages.get('t_self')!;
        msgs.length = 0;
        msgs.push(
          { id: 'm_b_done', role: 'bot', kind: 'burst', threadId: 't_self', burst: { burstId: 'burst_u8', task: 'Audit', phase: 'done', total: 2 } },
          { id: 'm_b_text', role: 'bot', kind: 'text', threadId: 't_self', text: 'Merged summary done', turnTerminal: true },
        );
        b.deliveredOmbIds.add('m_b_text');
        b.activeBursts.set('burst_u8', {
          burstId: 'burst_u8',
          botId: 'b1',
          botName: 'co-bot',
          threadId: 't_self',
          startedAt: Date.now(),
        });
        const rec = await reconcileActiveBursts(b);
        assert.equal(rec, 1);
        assert.equal(b.activeBursts.size, 0, 'reconcileActiveBursts must clear done burst even when mergeText was already in deliveredOmbIds');
      } finally {
        await b.stop();
      }
    }

    // 8c & 8d. resolveChatOrId fails closed on empty selfChat, and external @bot bind unbind blocks cross-chat unbind
    {
      const projDir = path.join(tmp, 'proj-u8');
      fs.mkdirSync(projDir, { recursive: true });
      const sent: SentImItem[] = [];
      const im = makeIm(sent);
      im.selfChatId = '';
      const b = new OpenMausBotBridge({
        client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
        transport: im,
        dataDir: path.join(tmp, 'u8cd'),
        chats: { mode: 'owner_everywhere' },
        projects: [{ name: 'order', path: projDir, aliases: [] }],
        turnStallMs: 0,
      });
      try {
        assert.equal(resolveChatOrId(b, 'self'), null, 'self with unlearned selfChatId must return null instead of phantom group');
        assert.equal(resolveChatOrId(b, '自聊'), null, '自聊 with unlearned selfChatId must return null');

        im.selfChatId = 'chat_self_u8';
        await b.start();
        await b.onEvent({ id: 'u8_bind', ts: Date.now(), chat: { id: 'chat_self_u8', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot bind self order' });
        assert.equal(b.chatProjects.get('chat_self_u8')?.name, 'order');

        sent.length = 0;
        await b.onEvent({ id: 'u8_ext_unbind', ts: Date.now() + 1, chat: { id: 'grp_ext_u8', type: 'group', name: 'ExtGroup' }, sender: { id: 'me', isSelf: true }, text: '@bot bind unbind self' });
        assert.equal(b.chatProjects.get('chat_self_u8')?.name, 'order', 'external bind unbind self must not unbind selfChatId');
        assert.ok(sent.some((m) => m.text.includes('仅支持解绑当前会话')), 'must warn about cross-chat unbind');
      } finally {
        await b.stop();
      }
    }
  } finally {
    await omb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
