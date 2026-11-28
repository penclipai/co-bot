import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenMausBotBridge } from '../../../../src/openmausbot/bridge.ts';
import { OpenMausBotClient } from '../../../../src/openmausbot/client.ts';
import { reconcilePendingCards } from '../../../../src/openmausbot/inbox.ts';
import { flushOutboundBuffer } from '../../../../src/openmausbot/outbound-queue.ts';
import { handleSseEvent, reconcileActiveBursts } from '../../../../src/openmausbot/queue-and-sse.ts';
import type { OmbMessage } from '../../../../src/openmausbot/types.ts';
import { makeIm, type SentImItem, startMockOmb } from '../../../../test/helpers/mock-omb.ts';

async function runConformance(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cobot-formal-conf-'));
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't_self', chiefOfStaff: true }], { queueWhenBusy: true });

  try {
    // 1. SingleActiveTurnPerThread & NoFalseEmptyTurnOnSteer
    {
      const sent: SentImItem[] = [];
      const b = new OpenMausBotBridge({ client: new OpenMausBotClient({ baseUrl: omb.baseUrl }), transport: makeIm(sent), dataDir: path.join(tmp, 'c1'), turnStallMs: 0 });
      let ctx1: { reqMsg: OmbMessage; messages: OmbMessage[]; jobs: Map<string, { state: string; version: string; needsInput: unknown[] }> } | null = null;
      omb.setScenario((ctx) => { ctx1 = ctx; });
      try {
        await b.start();
        await b.onEvent({ id: 'u1', ts: Date.now(), chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot hello one' });
        await b.onEvent({ id: 'u2', ts: Date.now() + 1, chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot add detail' });
        await b.onEvent({ id: 'u3', ts: Date.now() + 2, chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot steer' });
        const steered = [...b.steeredQueue.values()][0];
        assert.ok(steered, 'steeredQueue must record steered message');
        const req2: OmbMessage = { id: 'u_steer_1', role: 'user', kind: 'text', threadId: 't_self', text: 'add detail', sendId: steered.sendId };
        ctx1!.messages.push(req2);
        await handleSseEvent(b, { kind: 'message', threadId: 't_self', message: req2 });
        assert.equal(b.activeTurns.size, 1, 'SingleActiveTurnPerThread: steer SSE must not spawn second TurnTracker');
        ctx1!.messages.push({ id: 'm_done', role: 'bot', kind: 'text', threadId: 't_self', requestMessageId: req2.id, text: 'Merged steer ok', turnTerminal: true });
        ctx1!.jobs.set('t_self', { state: 'completed', version: 'v_c1', needsInput: [] });
        for (const t of [...b.activeTurns.values()]) await t.complete('completed');
        assert.equal(sent.some((m) => m.text.includes('未返回有效回复')), false, 'NoFalseEmptyTurnOnSteer: must not emit false failure');
        assert.ok(sent.some((m) => m.text.includes('Merged steer ok')), 'NoFalseEmptyTurnOnSteer: must deliver merged reply');
        console.log('[CONF PASS] SingleActiveTurnPerThread + NoFalseEmptyTurnOnSteer');
      } finally {
        await b.stop();
      }
    }

    // 2. NoSpinOnVersionlessNeedsInput
    {
      const sent: SentImItem[] = [];
      const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
      let polls = 0;
      client.getJob = async () => {
        polls += 1;
        return { state: 'completed', needsInput: [] };
      };
      const b = new OpenMausBotBridge({ client, transport: makeIm(sent), dataDir: path.join(tmp, 'c2'), turnStallMs: 0, turnTimeoutMs: 5000 });
      omb.setScenario(({ reqMsg, threadId, messages, broadcast, nextId }) => {
        const sec: OmbMessage = { id: nextId(), role: 'bot', kind: 'secret', threadId, requestMessageId: reqMsg.id, secret: { target: 'openai', label: 'API_KEY' } };
        messages.push(sec);
        broadcast({ kind: 'message', threadId, message: sec });
      });
      try {
        await b.start();
        await b.onEvent({ id: 'c2_1', ts: Date.now(), chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true }, text: '@bot check key' });
        await new Promise((r) => setTimeout(r, 320));
        assert.ok(polls <= 4, `NoSpinOnVersionlessNeedsInput: polls=${polls}`);
        console.log('[CONF PASS] NoSpinOnVersionlessNeedsInput');
      } finally {
        await b.stop();
      }
    }

    // 3. CleanStopIsolation (stop() while refreshMultiBot awaits)
    {
      const client = new OpenMausBotClient({ baseUrl: omb.baseUrl });
      let releaseBots!: () => void;
      const botsGate = new Promise<void>((r) => { releaseBots = r; });
      const origBots = client.listBots.bind(client);
      let calls = 0;
      client.listBots = async () => {
        calls += 1;
        if (calls === 1) await botsGate;
        return origBots();
      };
      const b = new OpenMausBotBridge({ client, transport: makeIm([]), dataDir: path.join(tmp, 'c3'), turnStallMs: 0 });
      const sp = b.start();
      await b.stop();
      releaseBots();
      await sp;
      assert.equal(b.activeTurns.size, 0, 'CleanStopIsolation: activeTurns must be 0 after stop-mid-start');
      console.log('[CONF PASS] CleanStopIsolation');
    }

    // 4. OutboundFifoAndNoSilentDrop
    {
      const sent: SentImItem[] = [];
      const im = makeIm(sent);
      const b = new OpenMausBotBridge({ client: new OpenMausBotClient({ baseUrl: omb.baseUrl }), transport: im, dataDir: path.join(tmp, 'c4'), turnStallMs: 0 });
      let gate!: () => void;
      const sendGate = new Promise<void>((r) => { gate = r; });
      let count = 0;
      const origSend = im.send.bind(im);
      im.send = async (chatId, text, opts) => {
        count += 1;
        if (count === 1) await sendGate;
        return origSend(chatId, text, opts);
      };
      try {
        await b.start();
        const exp = Date.now() + 60_000;
        b.disconnectedBuffer.push(
          { chatId: 'self', text: 'first', route: null, replyTo: null, actions: null, expiresAt: exp },
          { chatId: 'self', text: 'second', route: null, replyTo: null, actions: null, expiresAt: exp },
        );
        const fp = flushOutboundBuffer(b);
        const sp = b.say('third');
        gate();
        await Promise.all([fp, sp]);
        assert.deepEqual(sent.map((m) => m.text), ['first', 'second', 'third'], 'OutboundFifoAndNoSilentDrop: strict FIFO required');
        console.log('[CONF PASS] OutboundFifoAndNoSilentDrop');
      } finally {
        await b.stop();
      }
    }

    // 5. LiveCardSurvivalOnReconnect + NoZombieBurstAfterReconcile
    {
      const c5 = new OpenMausBotClient({ baseUrl: omb.baseUrl });
      c5.getJob = async () => ({ state: 'idle', version: 'v_idle', needsInput: [] });
      const b = new OpenMausBotBridge({ client: c5, transport: makeIm([]), dataDir: path.join(tmp, 'c5'), turnStallMs: 0 });
      try {
        const msgs = omb.messages.get('t_self')!;
        msgs.length = 0;
        msgs.push(
          { id: 'm_sec', role: 'bot', kind: 'secret', threadId: 't_self', secret: { target: 'openai', label: 'K' } },
          { id: 'm_bdone', role: 'bot', kind: 'burst', threadId: 't_self', burst: { burstId: 'b_conf', task: 'Audit', phase: 'done', total: 2 } },
          { id: 'm_btext', role: 'bot', kind: 'text', threadId: 't_self', text: 'Summary done', turnTerminal: true },
        );
        b.pendingCards.set('im_sec', {
          imMsgId: 'im_sec', chatId: 'self', cardKind: 'secret', cardBotId: 'b1', requestId: null,
          threadId: 't_self', botId: 'b1', botName: 'co-bot', ombMsgId: 'm_sec', title: 'Secret',
          isQuestion: false, options: [], canRememberCommand: false, createdAt: Date.now(),
        });
        await reconcilePendingCards(b);
        assert.equal(b.pendingCards.size, 1, 'LiveCardSurvivalOnReconnect: unresolved secret card must survive');

        b.deliveredOmbIds.add('m_btext');
        b.activeBursts.set('b_conf', { burstId: 'b_conf', botId: 'b1', botName: 'co-bot', threadId: 't_self', startedAt: Date.now() });
        await reconcileActiveBursts(b);
        assert.equal(b.activeBursts.size, 0, 'NoZombieBurstAfterReconcile: completed burst watch must clear');
        console.log('[CONF PASS] LiveCardSurvivalOnReconnect + NoZombieBurstAfterReconcile');
      } finally {
        await b.stop();
      }
    }
  } finally {
    await omb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await runConformance();
