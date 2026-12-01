import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { attachTransportTelemetry } from '../src/core/channel-contract.ts';
import { WebSimTransport } from '../src/im/sim.ts';
import { OpenMausBotBridge } from '../src/openmausbot/bridge.ts';
import { OpenMausBotClient } from '../src/openmausbot/client.ts';
import type { BridgeTransport } from '../src/openmausbot/types.ts';
import { WebServer } from '../src/web/server.ts';
import { makeIm, startMockOmb, until, type SentImItem } from './helpers/mock-omb.ts';

async function wait(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

test('self-chat presence: opt-in invariant leaves legacy behavior untouched when no presence events arrive', async () => {
  const omb = await startMockOmb([{ id: 'b1', name: 'MausBot', threadId: 't1', chiefOfStaff: true }]);
  const sent: SentImItem[] = [];
  const notifications: Array<{ title?: string; body?: string; urgent?: boolean }> = [];
  const baseTransport = makeIm(sent);
  const transport: BridgeTransport = {
    ...baseTransport,
    capabilities: { ...baseTransport.capabilities, notify: true },
    async notify(payload) { notifications.push(payload); },
  };
  let nowMs = 1_000_000;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-pres-optin-'));
  const bridge = new OpenMausBotBridge({
    client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
    transport,
    dataDir,
    progressDelayMs: 30,
    progressIntervalMs: 60,
    maxProgressUpdates: 2,
    followUpWindowMs: 1000,
    presenceFollowUpWindowMs: 5000,
    now: () => nowMs,
  });

  try {
    await bridge.start();
    assert.equal(bridge.getSelfChatPresence(), 'unknown');

    omb.setScenario(({ reqMsg, threadId, messages, jobs, broadcast, nextId }) => {
      const act = { id: nextId(), role: 'bot', kind: 'activity', threadId, requestMessageId: reqMsg.id, tool: { name: 'bash', step: { activity: 'command', target: 'npm test' } } };
      messages.push(act);
      broadcast({ kind: 'message', threadId, message: act });
      setTimeout(() => {
        const fin = { id: nextId(), role: 'bot', kind: 'text', threadId, requestMessageId: reqMsg.id, text: '基线完成。', turnTerminal: true };
        messages.push(fin);
        jobs.set(threadId, { state: 'completed', version: `v_${reqMsg.id}`, needsInput: [] });
        broadcast({ kind: 'message', threadId, message: fin });
      }, 85);
    });

    await baseTransport.emitUser('@bot 检查一下');
    await until(() => sent.some((m) => m.text.includes('基线完成')));

    assert.equal(bridge.getSelfChatPresence(), 'unknown');
    assert.ok(sent.some((m) => m.text.includes('正在运行 npm test')), '未接入 presence 时进度应照常发送');
    assert.equal(bridge.isStickyActive(), true);

    nowMs += 1500;
    assert.equal(bridge.isStickyActive(), false, 'unknown 状态仍按 followUpWindowMs 失效，不用 presenceFollowUpWindowMs');

    bridge.notifySelf({ title: '测试提醒', body: 'ok', chatId: 'self' });
    assert.equal(notifications.length, 1, 'unknown 状态 notifySelf 正常触发');
  } finally {
    await bridge.stop();
    await omb.close();
  }
});

test('self-chat presence: left grace debounce, away quiet progress + terminal notify, and mid-turn return catch-up', async () => {
  const omb = await startMockOmb([{ id: 'b1', name: 'MausBot', threadId: 't1', chiefOfStaff: true }]);
  const sent: SentImItem[] = [];
  const notifications: Array<{ title?: string; body?: string; urgent?: boolean }> = [];
  let emitInbound!: (ev: Record<string, unknown>) => Promise<unknown>;
  const baseTransport = makeIm(sent);
  const transport: BridgeTransport = {
    ...baseTransport,
    capabilities: { ...baseTransport.capabilities, notify: true, presence: true },
    async start(onEvent) {
      await baseTransport.start(onEvent);
      emitInbound = async (ev) => onEvent(ev as never);
    },
    async notify(payload) { notifications.push(payload); },
  };
  let nowMs = 2_000_000;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-pres-flow-'));
  const bridge = new OpenMausBotBridge({
    client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
    transport,
    dataDir,
    progressDelayMs: 30,
    progressIntervalMs: 80,
    maxProgressUpdates: 3,
    intermediateCoalesceMs: 25,
    followUpWindowMs: 500,
    presenceLeaveGraceMs: 40,
    presenceEnteredTtlMs: 1000,
    presenceFollowUpWindowMs: 5000,
    now: () => nowMs,
  });

  try {
    await bridge.start();

    // 1. Enter -> fast leave & enter bounce inside grace -> remains entered & sticky intact
    await emitInbound({
      id: 'p1', kind: 'presence', ts: nowMs,
      chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
      presence: 'entered', text: '',
    });
    assert.equal(bridge.getSelfChatPresence(), 'entered');

    omb.setScenario(({ reqMsg, threadId, messages, jobs, broadcast, nextId }) => {
      const fin = { id: nextId(), role: 'bot', kind: 'text', threadId, requestMessageId: reqMsg.id, text: '第一轮答复。', turnTerminal: true };
      messages.push(fin);
      jobs.set(threadId, { state: 'completed', version: `v_${reqMsg.id}`, needsInput: [] });
      broadcast({ kind: 'message', threadId, message: fin });
    });
    await baseTransport.emitUser('@bot 你好');
    await until(() => sent.some((m) => m.text.includes('第一轮答复')));
    assert.equal(bridge.isStickyActive(), true);

    await emitInbound({
      id: 'p2', kind: 'presence', ts: nowMs,
      chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
      presence: 'left', text: '',
    });
    await wait(15);
    await emitInbound({
      id: 'p3', kind: 'presence', ts: nowMs,
      chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
      presence: 'entered', text: '',
    });
    await wait(45);
    assert.equal(bridge.getSelfChatPresence(), 'entered', '宽限期内返回应取消离开判定');
    assert.equal(bridge.isStickyActive(), true, '宽限期取消后应保持续聊粘性');
    assert.equal(notifications.length, 0, '在场时不应误弹 notifySelf');

    // Extended sticky beyond followUpWindowMs (500ms) while entered, up to presenceFollowUpWindowMs (5000ms)
    nowMs += 1000;
    assert.equal(bridge.isStickyActive(), true, '持续停留在自聊内应享延展续聊窗口');

    // 2. Effective leave past grace softly exits sticky; leaving during turn silences progress & intermediate + notifies on terminal
    await emitInbound({
      id: 'p4', kind: 'presence', ts: nowMs,
      chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
      presence: 'left', text: '',
    });
    await wait(60);
    assert.equal(bridge.getSelfChatPresence(), 'left');
    assert.equal(bridge.isStickyActive(), false, '确认离开后应静默退出续聊');

    const sentBeforeAwayTurn = sent.length;
    omb.setScenario(({ reqMsg, threadId, messages, jobs, broadcast, nextId }) => {
      emitInbound({
        id: 'p4b', kind: 'presence', ts: nowMs,
        chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
        presence: 'left', text: '',
      }).catch(() => {});
      setTimeout(() => {
        nowMs += 60;
        const act = { id: nextId(), role: 'bot', kind: 'activity', threadId, requestMessageId: reqMsg.id, tool: { name: 'bash', step: { activity: 'command', target: 'npm run verify' } } };
        messages.push(act);
        broadcast({ kind: 'message', threadId, message: act });
      }, 55);
      setTimeout(() => {
        const mid = { id: nextId(), role: 'bot', kind: 'text', threadId, requestMessageId: reqMsg.id, text: '先看一下。', turnTerminal: false };
        messages.push(mid);
        broadcast({ kind: 'message', threadId, message: mid });
      }, 75);
      setTimeout(() => {
        nowMs += 70;
        const fin = { id: nextId(), role: 'bot', kind: 'text', threadId, requestMessageId: reqMsg.id, text: '离线任务已完成。', turnTerminal: true };
        messages.push(fin);
        jobs.set(threadId, { state: 'completed', version: `v_${reqMsg.id}`, needsInput: [] });
        broadcast({ kind: 'message', threadId, message: fin });
      }, 140);
    });
    await baseTransport.emitUser('@bot 跑长任务');
    await until(() => sent.some((m) => m.text.includes('离线任务已完成')));

    const awayTurnMsgs = sent.slice(sentBeforeAwayTurn);
    assert.equal(awayTurnMsgs.some((m) => m.text.includes('正在运行')), false, '离开时应静默进度心跳');
    assert.equal(awayTurnMsgs.some((m) => m.text.includes('先看一下')), false, '离开时应压制中间口语并直接收口终态');
    assert.equal(notifications.length, 1, '离开状态终态完成后应触发 1 次强提醒');
    assert.match(notifications[0]?.body ?? '', /离线任务已完成/);
    assert.equal(bridge.isStickyActive(), false, '离开期间送达的回复不应自动重开续聊粘性');

    // 3. Mid-turn return (left -> entered after progressDelayMs) immediately pushes 1 catch-up snapshot & suppresses final notify
    const sentBeforeReturnTurn = sent.length;
    const notifBeforeReturn = notifications.length;
    omb.setScenario(({ reqMsg, threadId, messages, jobs, broadcast, nextId }) => {
      const act = { id: nextId(), role: 'bot', kind: 'activity', threadId, requestMessageId: reqMsg.id, tool: { name: 'read_file', step: { activity: 'read', target: 'cards.ts' } } };
      messages.push(act);
      broadcast({ kind: 'message', threadId, message: act });
      setTimeout(() => {
        nowMs += 55;
        emitInbound({
          id: 'p5', kind: 'presence', ts: nowMs,
          chat: { id: 'self', type: 'self' }, sender: { id: 'me', isSelf: true },
          presence: 'entered', text: '',
        }).catch(() => {});
      }, 35);
      setTimeout(() => {
        const fin = { id: nextId(), role: 'bot', kind: 'text', threadId, requestMessageId: reqMsg.id, text: '回到窗口后完成。', turnTerminal: true };
        messages.push(fin);
        jobs.set(threadId, { state: 'completed', version: `v_${reqMsg.id}`, needsInput: [] });
        broadcast({ kind: 'message', threadId, message: fin });
      }, 110);
    });

    await baseTransport.emitUser('@bot 查一下 cards.ts');
    await until(() => sent.some((m) => m.text.includes('回到窗口后完成')));

    const returnTurnMsgs = sent.slice(sentBeforeReturnTurn);
    assert.ok(returnTurnMsgs.some((m) => /⚙️ 正在读取 cards\.ts…（已 \d+秒）/.test(m.text)), `重返时应立即补发当前进度快照: ${JSON.stringify(returnTurnMsgs.map((m) => m.text))}`);
    assert.equal(notifications.length, notifBeforeReturn, '重返并在场完成时不应弹出重复通知');

    // 4. Interaction refreshes TTL, idle beyond presenceEnteredTtlMs decays to unknown
    nowMs += 700;
    await baseTransport.emitUser('# 记个便签');
    assert.equal(bridge.getSelfChatPresence(), 'entered', '自聊消息交互应刷新在场时间戳');
    nowMs += 1200;
    assert.equal(bridge.getSelfChatPresence(), 'unknown', '长时间无交互超过 presenceEnteredTtlMs 应回落 unknown');
  } finally {
    await bridge.stop();
    await omb.close();
  }
});

test('WebSim /presence endpoint delivers presence events to OpenMausBotBridge and validates payloads', async () => {
  const omb = await startMockOmb([{ id: 'b1', name: 'co-bot', threadId: 't1', chiefOfStaff: true }]);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omb-sim-presence-'));
  const web = new WebServer({ host: '127.0.0.1', port: 0 });
  const sim = new WebSimTransport({
    web,
    filesDir: path.join(dataDir, 'sim-files'),
    historyFile: null,
    botName: 'co-bot',
  });
  const telemetry: Array<{ type: string; summary?: unknown }> = [];
  attachTransportTelemetry(sim, (type, data) => telemetry.push({ type, summary: data.summary }), 'sim');
  const bridge = new OpenMausBotBridge({
    client: new OpenMausBotClient({ baseUrl: omb.baseUrl }),
    transport: sim as unknown as BridgeTransport,
    dataDir,
    presenceLeaveGraceMs: 0,
  });

  await web.start();
  try {
    await bridge.start();
    const addr = web.server!.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    assert.equal(bridge.status().selfChatPresence, 'unknown');

    const badRes = await fetch(`${baseUrl}/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'invalid' }),
    });
    assert.equal(badRes.status, 400);

    const enterRes = await fetch(`${baseUrl}/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'self', state: 'entered', device: 'mobile' }),
    });
    assert.equal(enterRes.status, 200);
    await until(() => bridge.status().selfChatPresence === 'entered');

    const leaveRes = await fetch(`${baseUrl}/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'self', state: 'left', device: 'mobile' }),
    });
    assert.equal(leaveRes.status, 200);
    await until(() => bridge.status().selfChatPresence === 'left');

    assert.ok(telemetry.some((e) => e.type === 'channel:inbound' && e.summary === 'presence:entered'));
    assert.ok(telemetry.some((e) => e.type === 'channel:inbound' && e.summary === 'presence:left'));
  } finally {
    await bridge.stop();
    await web.stop();
    await omb.close();
  }
});
