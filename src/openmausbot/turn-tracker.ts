/**
 * OpenMausBot 单轮执行追踪器：监听 SSE 消息与 /job 轮询，合并中间气泡、推送去噪进度并在轮次完成时收口交付。
 */
import { attachBotBadge } from '../core/security.ts';
import type { OpenMausBotBridge } from './bridge.ts';
import { extractWidgetFallbackText, formatActivity, formatGoalProgress, formatOmbError, formatRuntimeActivity, isSystemNoticeToolName } from './cards.ts';
import { messageNeedsInput } from './client.ts';
import { getCachedBotRoster } from './thread-manager.ts';
import { botCommandTarget, formatOriginBanner } from './command-helpers.ts';
import { compactChatCtx, rememberBounded, trimMapCap } from './mentions.ts';
import { isHtmlAppMessage } from './reply-html.ts';
import type {
  BridgeChatContext,
  CompactChatContext,
  OmbMessage,
  OmbRuntimeEvent,
  TurnTrackerHandle,
} from './types.ts';

const FINAL_JOB_STATES = new Set(['completed', 'idle', 'failed', 'stalled']);

/** 收集属于本轮次的全部 Bot 消息（包含缺少 requestMessageId 但通过 sentInTurn / 位置窗口关联的独立附件消息）。 */
const isDeliverableTextKind = (kind: unknown): boolean => kind === 'text' || kind === 'widget';
const deliverableTextOf = (m: OmbMessage): string => (m.kind === 'widget' ? extractWidgetFallbackText(m) : String(m.text ?? '').trim());

function collectTurnMessages(messages: OmbMessage[], reqMsgIds: Set<string>, sendIds: Set<string>): OmbMessage[] {
  const isTrackedUser = (m: OmbMessage): boolean => (
    m.role === 'user'
    && Boolean((m.id && reqMsgIds.has(String(m.id))) || (m.sendId && sendIds.has(String(m.sendId))))
  );
  const uIdx = messages.findIndex(isTrackedUser);
  let endIdx = messages.length;
  if (uIdx >= 0) {
    const nextUserIdx = messages.findIndex((m, idx) => idx > uIdx && m.role === 'user' && !isTrackedUser(m));
    if (nextUserIdx >= 0) endIdx = nextUserIdx;
  }
  const windowBots = uIdx >= 0 ? messages.slice(uIdx + 1, endIdx).filter((m) => m.role === 'bot') : [];
  const direct = reqMsgIds.size
    ? messages.filter((m) => m.role === 'bot' && m.requestMessageId && reqMsgIds.has(String(m.requestMessageId)))
    : [];
  if (!direct.length) return windowBots;

  const turnIds = new Set<string>();
  for (const m of direct) {
    if (m.turnId) turnIds.add(String(m.turnId));
    if (m.sentInTurn) turnIds.add(String(m.sentInTurn));
  }
  const seen = new Set<OmbMessage>(direct);
  for (const m of messages) {
    if (m.role !== 'bot' || seen.has(m)) continue;
    if (m.requestMessageId && reqMsgIds.size && !reqMsgIds.has(String(m.requestMessageId))) continue;
    if ((m.sentInTurn && turnIds.has(String(m.sentInTurn))) || (m.turnId && turnIds.has(String(m.turnId)))) {
      seen.add(m);
    }
  }
  for (const m of windowBots) {
    if (seen.has(m) || m.requestMessageId) continue;
    if (m.kind === 'screen' || m.kind === 'burst' || m.kind === 'goal.run' || m.kind === 'widget' || isHtmlAppMessage(m) || m.hasImage || (Array.isArray(m.attachments) && m.attachments.length > 0)) {
      seen.add(m);
    }
  }
  return messages.filter((m) => seen.has(m));
}

export interface TurnTrackerDeps {
  deliverBotReply: (args: {
    botId: string;
    botName: string;
    threadId: string;
    text: string;
    finalMsg?: OmbMessage;
    mediaMessages?: OmbMessage[];
    widgetMessages?: OmbMessage[];
    proactive?: boolean;
    isGroup?: boolean;
    speakerName?: string;
    turnStartedAt?: number;
    chatCtx?: CompactChatContext | BridgeChatContext | null;
  }) => Promise<void>;
  emitCard: (
    botId: string,
    botName: string,
    threadId: string,
    msg: OmbMessage,
    opts?: { isGroup?: boolean; chatCtx?: CompactChatContext | BridgeChatContext | null },
  ) => Promise<void>;
  forwardBotMedia: (
    threadId: string,
    msgs: OmbMessage[],
    opts?: { chatId?: string | null; replyTo?: string | null },
  ) => Promise<number>;
  maybeWarnHighContext: (
    botId: string,
    threadId: string,
    chatCtx?: CompactChatContext | BridgeChatContext | null,
  ) => Promise<void>;
}

export function createTurnTracker(
  bridge: OpenMausBotBridge,
  {
    key,
    botId,
    botName,
    threadId,
    reqMsgId,
    sendId,
    steeredReqIds = [],
    steeredSendIds = [],
    isGroup = false,
    chatCtx = null,
    startedAt: initStartedAt,
  }: {
    key: string;
    botId: string;
    botName: string;
    threadId: string;
    reqMsgId: string | null;
    sendId: string | null;
    steeredReqIds?: string[];
    steeredSendIds?: string[];
    isGroup?: boolean;
    chatCtx?: CompactChatContext | BridgeChatContext | null;
    startedAt?: number;
  },
  { deliverBotReply, emitCard, forwardBotMedia, maybeWarnHighContext }: TurnTrackerDeps,
): TurnTrackerHandle {
  const startedAt = Number(initStartedAt) > 0 ? Number(initStartedAt) : bridge.now();
  const ac = new AbortController();
  const isExternal = Boolean(chatCtx?.isExternal);
  const silentProgress = Boolean(chatCtx?.silentProgress);
  const isProgressSilenced = (): boolean => silentProgress || (!isExternal && bridge.isSelfChatAway());
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let intermediateTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let watcherAc: AbortController | null = null;
  let watcherJobVersion: unknown = undefined;
  let awaitingResumeVersion: unknown = undefined;
  let pendingFinalJobState: string | null = null;
  let progressCount = 0;
  let intermediateBubbleCount = 0;
  let lastProgressAt = 0;
  let latestActivity = '';
  let lastSentActivity = '';
  let lastHumanTextAt = 0;
  let lastActivityAt = bridge.now();
  let stallNotified = false;
  let waitingForInput = false;
  let settled = false;
  let stoppedByUser = false;
  let completing = false;
  let emitChain: Promise<unknown> = Promise.resolve();
  const deliveredIntermediateIds = new Set<string>();
  const pendingIntermediates: OmbMessage[] = [];
  const heldIntermediates: OmbMessage[] = [];
  const trackedReqIds = new Set<string>([
    ...(reqMsgId ? [String(reqMsgId)] : []),
    ...steeredReqIds.filter(Boolean).map(String),
  ]);
  const trackedSendIds = new Set<string>([
    ...(sendId ? [String(sendId)] : []),
    ...steeredSendIds.filter(Boolean).map(String),
  ]);
  const compactCtx = compactChatCtx(chatCtx);

  if (bridge.inFlightTurns) {
    bridge.inFlightTurns.set(key, {
      key,
      botId,
      botName,
      threadId,
      reqMsgId: reqMsgId ?? null,
      sendId: sendId ?? null,
      ...(trackedReqIds.size ? { steeredReqIds: [...trackedReqIds] } : {}),
      ...(trackedSendIds.size ? { steeredSendIds: [...trackedSendIds] } : {}),
      isGroup: Boolean(isGroup),
      chatCtx: compactCtx,
      startedAt,
    });
    trimMapCap(bridge.inFlightTurns, 20);
    bridge.saveState({ immediate: true });
  }

  const touchActivity = (): void => {
    lastActivityAt = bridge.now();
    stallNotified = false;
  };

  const enqueueEmit = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = emitChain.then(fn, fn);
    emitChain = next.catch(() => {});
    return next;
  };

  const groupBySpeaker = (msgs: OmbMessage[]): Array<{ speakerName: string; msgs: OmbMessage[]; texts: string[] }> => {
    const buckets: Array<{ speakerName: string; msgs: OmbMessage[]; texts: string[] }> = [];
    for (const m of msgs) {
      const speakerName = isGroup ? (m.from?.name || '') : '';
      const text = deliverableTextOf(m);
      if (!text) continue;
      const prev = buckets.at(-1);
      if (prev && prev.speakerName === speakerName) {
        prev.msgs.push(m);
        prev.texts.push(text);
      } else {
        buckets.push({ speakerName, msgs: [m], texts: [text] });
      }
    }
    return buckets;
  };

  const flushIntermediates = (
    { allowOverCap = false, rescheduleProgress = true }: { allowOverCap?: boolean; rescheduleProgress?: boolean } = {},
  ): void => {
    if (intermediateTimer) {
      clearTimeout(intermediateTimer);
      intermediateTimer = null;
    }
    const queued = allowOverCap
      ? [...heldIntermediates.splice(0), ...pendingIntermediates.splice(0)]
      : pendingIntermediates.splice(0);
    if (!queued.length) return;
    if (!allowOverCap && bridge.maxIntermediateBubbles > 0 && intermediateBubbleCount >= bridge.maxIntermediateBubbles) {
      heldIntermediates.push(...queued);
      return;
    }
    const buckets = groupBySpeaker(queued);
    if (!buckets.length) return;
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    for (const b of buckets) {
      if (!allowOverCap && bridge.maxIntermediateBubbles > 0 && intermediateBubbleCount >= bridge.maxIntermediateBubbles) {
        heldIntermediates.push(...b.msgs);
        continue;
      }
      intermediateBubbleCount += 1;
      for (const m of b.msgs) {
        if (m.id) {
          const sid = String(m.id);
          rememberBounded(bridge.deliveredOmbIds, sid);
          deliveredIntermediateIds.add(sid);
        }
      }
      const combined = b.texts.join('\n\n');
      enqueueEmit(() => deliverBotReply({
        botId,
        botName,
        threadId,
        text: combined,
        finalMsg: b.msgs.at(-1),
        mediaMessages: b.msgs,
        widgetMessages: b.msgs.filter((m) => m.kind === 'widget'),
        proactive: false,
        isGroup,
        speakerName: b.speakerName,
        turnStartedAt: startedAt,
        chatCtx,
      })).catch(() => {});
    }
    if (rescheduleProgress && !settled && !waitingForInput) {
      scheduleProgress();
    }
  };

  const pushProgress = async (force = false): Promise<void> => {
    if (isProgressSilenced()) return;
    if (settled || !latestActivity || progressCount >= bridge.maxProgressUpdates) return;
    const repeatedActivity = latestActivity === lastSentActivity;
    if (repeatedActivity && !lastProgressAt) return;
    const now = bridge.now();
    if (!force && now - startedAt < bridge.progressDelayMs) return;
    if (lastProgressAt && now - lastProgressAt < bridge.progressIntervalMs) {
      if (!settled && !waitingForInput) scheduleProgress();
      return;
    }
    if (lastHumanTextAt && now - lastHumanTextAt < bridge.progressDelayMs) {
      if (!settled && !waitingForInput) scheduleProgress();
      return;
    }
    lastProgressAt = now;
    lastSentActivity = latestActivity;
    progressCount += 1;
    const elapsed = Math.max(1, Math.round((now - startedAt) / 1000));
    const who = bridge.botPrefix(botId, botName, { isGroup });
    const progressText = repeatedActivity
      ? `⏳ 仍在处理中（已 ${elapsed}秒）…`
      : `${latestActivity}（已 ${elapsed}秒）`;
    const targetChatId = chatCtx?.replyChatId || bridge.selfChat;
    await enqueueEmit(() => bridge.say(who ? attachBotBadge(who, progressText) : progressText, {
      botId, botName, threadId, ...(isGroup ? { isGroup: true } : {}), ...(targetChatId ? { targetChatId } : {}),
    }));
    if (!settled && progressCount < bridge.maxProgressUpdates) {
      scheduleProgress();
    }
  };

  const scheduleProgress = (): void => {
    if (isProgressSilenced()) return;
    if (settled || progressTimer || progressCount >= bridge.maxProgressUpdates || bridge.progressDelayMs <= 0) return;
    if (!latestActivity || (latestActivity === lastSentActivity && !lastProgressAt)) return;
    const now = bridge.now();
    const untilDelay = Math.max(0, startedAt + bridge.progressDelayMs - now);
    const untilInterval = lastProgressAt ? Math.max(0, lastProgressAt + bridge.progressIntervalMs - now) : 0;
    const untilHuman = lastHumanTextAt ? Math.max(0, lastHumanTextAt + bridge.progressDelayMs - now) : 0;
    const wait = Math.max(untilDelay, untilInterval, untilHuman);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      pushProgress(true).catch(() => {});
    }, wait);
    progressTimer.unref?.();
  };

  const dispose = (): void => {
    ac.abort();
    watcherAc?.abort();
    watcherAc = null;
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    if (intermediateTimer) {
      clearTimeout(intermediateTimer);
      intermediateTimer = null;
    }
    if (stallTimer) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
  };

  const teardownTurn = (clearIntermediates = true): void => {
    settled = true;
    if (clearIntermediates) {
      pendingIntermediates.length = 0;
      heldIntermediates.length = 0;
    }
    dispose();
    bridge.activeTurns.delete(key);
    bridge.inFlightTurns?.delete(key);
    if (!bridge.isStopped) bridge.saveState({ immediate: true });
  };

  const markStopped = (): void => {
    stoppedByUser = true;
    teardownTurn(true);
  };

  const ensureStallWatchdog = (): void => {
    const threshold = Number(bridge.turnStallMs) || 0;
    const hardTimeout = Number(bridge.turnTimeoutMs) || 0;
    if (!(threshold > 0) && !(hardTimeout > 0)) return;
    if (stallTimer) return;
    const baseWindow = threshold > 0 && hardTimeout > 0
      ? Math.min(threshold, hardTimeout)
      : (threshold > 0 ? threshold : hardTimeout);
    const pollMs = Math.min(Math.max(40, Math.floor(baseWindow / 3)), 15_000);
    stallTimer = setInterval(() => {
      if (settled || ac.signal.aborted || waitingForInput) return;
      const inactiveMs = bridge.now() - lastActivityAt;
      if (hardTimeout > 0 && inactiveMs >= hardTimeout) {
        const elapsedSec = Math.max(1, Math.round((bridge.now() - startedAt) / 1000));
        const ctrlChat = bridge.resolveControlChatId(chatCtx);
        const ctrlBanner = formatOriginBanner(chatCtx, ctrlChat, bridge.selfChat);
        const shownName = bridge.displayBotName(botId, botName, { isGroup });
        teardownTurn(true);
        if (isGroup && typeof bridge.client?.interruptGroup === 'function') {
          bridge.client.interruptGroup(botId, threadId).catch(() => {});
        } else {
          bridge.client?.interrupt?.(botId, threadId).catch(() => {});
        }
        bridge.emitTelemetry?.('turn_timeout', {
          botName: shownName,
          chatId: ctrlChat || null,
          summary: `elapsed=${elapsedSec}s thread=${threadId}`,
        });
        bridge.say(
          `${ctrlBanner}⏱️ **${shownName}** 处理超时（${elapsedSec} 秒），已自动终止本轮次，可重发问题继续。`,
          { botId, botName, threadId, ...(isGroup ? { isGroup: true } : {}), ...(ctrlChat ? { targetChatId: ctrlChat } : {}) },
        ).catch(() => {});
        return;
      }
      if (!(threshold > 0) || stallNotified || inactiveMs < threshold) return;
      stallNotified = true;
      const elapsedSec = Math.max(1, Math.round((bridge.now() - startedAt) / 1000));
      const ctrlChat = bridge.resolveControlChatId(chatCtx);
      const ctrlBanner = formatOriginBanner(chatCtx, ctrlChat, bridge.selfChat);
      const shownName = bridge.displayBotName(botId, botName, { isGroup });
      const cmdTarget = botCommandTarget(bridge, botId, botName, { isGroup });
      bridge.emitTelemetry?.('turn_stalled', {
        botName: shownName,
        chatId: ctrlChat || null,
        summary: `elapsed=${elapsedSec}s thread=${threadId}`,
      });
      enqueueEmit(() => bridge.say(
        `${ctrlBanner}⏳ **${shownName}** 已持续无新进展 ${elapsedSec} 秒（仍在后台运行），如需中断可回复 \`${cmdTarget} stop\`。`,
        { botId, botName, threadId, ...(isGroup ? { isGroup: true } : {}), ...(ctrlChat ? { targetChatId: ctrlChat } : {}) },
      )).catch(() => {});
    }, pollMs);
    stallTimer.unref?.();
  };

  const startWatcher = (): void => {
    if (settled || ac.signal.aborted) return;
    ensureStallWatchdog();
    watcherAc?.abort();
    const watchAc = new AbortController();
    watcherAc = watchAc;
    (async () => {
      let since: unknown;
      let version: unknown = awaitingResumeVersion !== undefined ? watcherJobVersion : undefined;
      let prevState: string | undefined;
      let errCount = 0;
      while (!settled && !ac.signal.aborted && !watchAc.signal.aborted) {
        try {
          const job = await bridge.client.getJob(threadId, {
            scope: 'turn',
            since,
            wait: version === undefined ? 0 : 10_000,
            version,
            signal: watchAc.signal,
          });
          errCount = 0;
          if (job?.version !== version || job?.state !== prevState) {
            touchActivity();
            if (awaitingResumeVersion !== undefined && job?.version !== awaitingResumeVersion && job?.state && !FINAL_JOB_STATES.has(job.state)) {
              awaitingResumeVersion = undefined;
            }
          }
          prevState = job?.state;
          since = job?.since;
          version = job?.version;
          watcherJobVersion = version;
          waitingForInput = job?.state === 'needs-input' || awaitingResumeVersion !== undefined;
          if (Array.isArray(job?.needsInput) && job.needsInput.length) {
            const res = await bridge.client.getMessages(threadId, 10);
            for (const m of res.messages ?? []) {
              if (messageNeedsInput(m)) await emitCard(botId, botName, threadId, m, { isGroup, chatCtx });
            }
          }
          if (job?.state === 'needs-input') {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          if (job?.state && FINAL_JOB_STATES.has(job.state)) {
            if (awaitingResumeVersion !== undefined && (job?.version ?? '__final__') === awaitingResumeVersion) {
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
            awaitingResumeVersion = undefined;
            if (job.state === 'idle' && (bridge.now() - startedAt) < 2500) {
              const res = await bridge.client.getMessages(threadId, 10);
              const msgs = res.messages ?? [];
              const hasReply = msgs.some((m) => m.role === 'bot' && isDeliverableTextKind(m.kind) && (!reqMsgId || m.requestMessageId === reqMsgId));
              if (!hasReply) {
                await new Promise((r) => setTimeout(r, 400));
                continue;
              }
            }
            await complete(job.state);
            if (settled || stoppedByUser || ac.signal.aborted || watchAc.signal.aborted) return;
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }
          await new Promise((r) => setTimeout(r, 50));
        } catch (e) {
          const err = e as Error | null | undefined;
          if (settled || watchAc.signal.aborted || err?.name === 'AbortError') return;
          errCount += 1;
          if (errCount >= 60) {
            const ctrlChat = bridge.resolveControlChatId(chatCtx);
            const ctrlBanner = formatOriginBanner(chatCtx, ctrlChat, bridge.selfChat);
            const shownName = bridge.displayBotName(botId, botName, { isGroup });
            teardownTurn(true);
            bridge.say(
              `${ctrlBanner}⚠️ 监听 **${shownName}** 状态连续失败，已结束追踪：${formatOmbError(e)}`,
              ctrlChat ? { targetChatId: ctrlChat } : null,
            ).catch(() => {});
            return;
          }
          const delayMs = Math.min(5000, 800 * (2 ** Math.min(3, errCount - 1)));
          await new Promise<void>((resolve) => {
            const onAbort = (): void => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              watchAc.signal.removeEventListener('abort', onAbort);
              resolve();
            }, delayMs);
            timer.unref?.();
            watchAc.signal.addEventListener('abort', onAbort, { once: true });
          });
        }
      }
    })().catch(() => {});
  };

  const complete = async (jobState: string | null = null): Promise<void> => {
    if (settled || stoppedByUser) return;
    if (completing) {
      if (jobState && FINAL_JOB_STATES.has(jobState)) pendingFinalJobState = jobState;
      return;
    }
    completing = true;
    try {
      const ctrlChat = bridge.resolveControlChatId(chatCtx);
      const ctrlBanner = formatOriginBanner(chatCtx, ctrlChat, bridge.selfChat);

      let messages: OmbMessage[];
      try {
        const res = await bridge.client.getMessages(threadId, 80);
        messages = Array.isArray(res.messages) ? res.messages : [];
      } catch (e) {
        if (settled || stoppedByUser) return;
        teardownTurn(true);
        const shownName = bridge.displayBotName(botId, botName, { isGroup });
        await bridge.say(`${ctrlBanner}⚠️ 获取 **${shownName}** 回复失败：${formatOmbError(e)}`, ctrlChat ? { targetChatId: ctrlChat } : null);
        return;
      }

      if (settled || stoppedByUser || bridge.isStopped) return;

      const matched = collectTurnMessages(messages, trackedReqIds, trackedSendIds);

      const pendingMsg = matched.find((m) => messageNeedsInput(m));
      const earlyTexts = matched.filter((m) => isDeliverableTextKind(m.kind));
      const hasEarlyContent = Boolean(
        pendingMsg
        || deliveredIntermediateIds.size > 0
        || pendingIntermediates.length > 0
        || heldIntermediates.length > 0
        || earlyTexts.some((m) => String(m.text ?? '').trim())
        || matched.some((m) => m.turnFailed || m.error || m.kind === 'screen' || m.kind === 'burst' || m.kind === 'goal.run' || m.hasImage || (Array.isArray(m.attachments) && m.attachments.length > 0)),
      );

      // `!evt.bot.busy` SSE 事件可能在新轮次尚未落库或被其他线程结束影响，先核实当前 thread 的 job 状态再决定是否收口
      if (!hasEarlyContent && jobState === null) {
        if ((bridge.now() - startedAt) < 3000) return;
        if (typeof bridge.client?.getJob === 'function') {
          const curJob = await bridge.client.getJob(threadId, { scope: 'turn' }).catch(() => null);
          if (settled || stoppedByUser) return;
          if (curJob?.state === 'running' || curJob?.state === 'needs-input') return;
        }
      }

      const awaitsTurnResume = Boolean(
        pendingMsg
        && (pendingMsg.card || pendingMsg.secret || pendingMsg.connector || pendingMsg.signIn)
        && !matched.some((m) => m.kind === 'text' && m.turnTerminal),
      );
      if (pendingMsg && awaitsTurnResume) {
        waitingForInput = true;
        if (jobState && FINAL_JOB_STATES.has(jobState)) {
          awaitingResumeVersion = watcherJobVersion ?? '__final__';
        }
        await emitChain.catch(() => {});
        if (settled || stoppedByUser) return;
        await emitCard(botId, botName, threadId, pendingMsg, { isGroup, chatCtx });
        if (!settled && !stoppedByUser && bridge.activeTurns.get(key) === turn) {
          startWatcher();
        }
        return;
      }

      const droppedIntermediates = [...pendingIntermediates.splice(0), ...heldIntermediates.splice(0)];
      if (settled || stoppedByUser || bridge.isStopped) return;
      teardownTurn(false);

      await emitChain.catch(() => {});
      if (stoppedByUser || bridge.isStopped) return;

      if (pendingMsg) {
        await emitCard(botId, botName, threadId, pendingMsg, { isGroup, chatCtx });
      }

      const seenInMatched = new Set(matched.map((m) => m?.id).filter((x): x is string => Boolean(x)).map(String));
      const missingIntermediates = droppedIntermediates.filter((m) => !m?.id || !seenInMatched.has(String(m.id)));
      const texts = matched.filter((m) => isDeliverableTextKind(m.kind));
      const rawUndelivered = texts.filter((m) => {
        if (!m.id) return deliveredIntermediateIds.size === 0;
        const mid = String(m.id);
        return !deliveredIntermediateIds.has(mid) && !bridge.deliveredOmbIds.has(mid);
      });
      let undeliveredTexts = missingIntermediates.length
        ? [...missingIntermediates, ...rawUndelivered]
        : rawUndelivered;
      if (isProgressSilenced()) {
        const terminalOnly = undeliveredTexts.filter((m) => (m.turnTerminal || m.kind === 'widget') && deliverableTextOf(m));
        if (terminalOnly.length) undeliveredTexts = terminalOnly;
      }
      const hasAnyText = undeliveredTexts.some((m) => deliverableTextOf(m));

      if (!hasAnyText) {
        const terminalGoal = matched.findLast((m) => m.kind === 'goal.run' && m.goalRun?.status && m.goalRun.status !== 'working');
        if (terminalGoal) {
          const goalBody = String(terminalGoal.text || terminalGoal.goalRun?.detail || '').trim();
          if (goalBody && deliveredIntermediateIds.size === 0 && (!terminalGoal.id || !bridge.deliveredOmbIds.has(String(terminalGoal.id)))) {
            if (terminalGoal.id) rememberBounded(bridge.deliveredOmbIds, terminalGoal.id);
            await deliverBotReply({
              botId,
              botName,
              threadId,
              text: goalBody,
              finalMsg: terminalGoal,
              mediaMessages: matched,
              proactive: false,
              isGroup,
              speakerName: isGroup ? (terminalGoal.from?.name || '') : '',
              turnStartedAt: startedAt,
              chatCtx,
            });
            await maybeWarnHighContext(botId, threadId, chatCtx);
            return;
          }
        }
        if (deliveredIntermediateIds.size > 0) {
          if (!isExternal && startedAt >= bridge.lastByeAt && !bridge.isSelfChatAway()) bridge.lastBotReplyAt = bridge.now();
          bridge.saveState();
          await forwardBotMedia(threadId, matched, { chatId: chatCtx?.replyChatId || bridge.selfChat });
          if (!isGroup) await maybeWarnHighContext(botId, threadId, chatCtx);
          return;
        }
        const failed = matched.find((m) => m.turnFailed || m.error);
        if (failed) {
          const who = bridge.botPrefix(botId, botName, {
            isGroup,
            speakerName: isGroup ? (failed.from?.name || '') : '',
            speakerBotId: isGroup ? (failed.from?.botId || null) : null,
          });
          const failMsg = `❌ ${failed.error || '本轮执行失败'}`;
          await bridge.say(`${ctrlBanner}${who ? attachBotBadge(who, failMsg) : failMsg}`, {
            botId, botName, threadId, ...(isGroup ? { isGroup: true } : {}), ...(ctrlChat ? { targetChatId: ctrlChat } : {}),
          });
          if (!isExternal && ctrlChat === bridge.selfChat && bridge.isSelfChatAway()) {
            bridge.notifySelf({ title: '任务执行异常', body: failMsg, chatId: ctrlChat, urgent: true });
          }
        } else {
          const forwardedMedia = await forwardBotMedia(threadId, matched, { chatId: chatCtx?.replyChatId || bridge.selfChat });
          if (forwardedMedia > 0) {
            if (!isExternal && startedAt >= bridge.lastByeAt && !bridge.isSelfChatAway()) bridge.lastBotReplyAt = bridge.now();
            bridge.saveState();
            if (!isGroup) await maybeWarnHighContext(botId, threadId, chatCtx);
            return;
          }
          const appFallback = matched.findLast((m) => isHtmlAppMessage(m) && String(m.text ?? '').trim());
          if (appFallback) {
            if (appFallback.id) rememberBounded(bridge.deliveredOmbIds, appFallback.id);
            await deliverBotReply({
              botId,
              botName,
              threadId,
              text: String(appFallback.text ?? '').trim(),
              finalMsg: appFallback,
              mediaMessages: matched,
              proactive: false,
              isGroup,
              speakerName: isGroup ? (appFallback.from?.name || '') : '',
              turnStartedAt: startedAt,
              chatCtx,
            });
            await maybeWarnHighContext(botId, threadId, chatCtx);
            return;
          }
          const hasMediaMsg = matched.some((m) => m.kind === 'screen' || isHtmlAppMessage(m) || m.hasImage || (Array.isArray(m.attachments) && m.attachments.length > 0));
          const hasBurstCard = matched.some((m) => m.kind === 'burst');
          if (!hasMediaMsg && !hasBurstCard && !stoppedByUser) {
            const listed = typeof bridge.client.listBots === 'function' ? await getCachedBotRoster(bridge, { force: true }).catch(() => null) : null;
            const curBot = (listed?.bots ?? []).find((b) => b.id === botId);
            const isDead = curBot?.activity === 'dead';
            const shownName = bridge.displayBotName(botId, botName, { isGroup });
            bridge.emitTelemetry?.('turn_failed', {
              botName: shownName,
              chatId: ctrlChat || null,
              summary: isDead ? 'bot_dead' : `empty_turn:${jobState || 'unknown'}`,
            });
            let reasonMsg = `${ctrlBanner}❌ **${shownName}** 本轮未返回有效回复（引擎空闲退出），请检查引擎状态或重试。`;
            if (isDead) {
              reasonMsg = `${ctrlBanner}❌ **${shownName}** 当前处于异常/停止状态（dead），未能完成本轮回复，请检查或重启 OpenMausBot 引擎。`;
            } else if (jobState && jobState !== 'idle') {
              reasonMsg = `${ctrlBanner}❌ **${shownName}** 本轮未返回有效回复（任务状态：\`${jobState}\`），请稍后重试。`;
            }
            await bridge.say(reasonMsg, {
              botId,
              botName,
              threadId,
              ...(isGroup ? { isGroup: true } : {}),
              ...(ctrlChat ? { targetChatId: ctrlChat } : {}),
            });
          }
        }
        return;
      }

      for (const m of undeliveredTexts) {
        if (m.id) rememberBounded(bridge.deliveredOmbIds, m.id);
      }
      bridge.saveState({ immediate: true });
      if (isGroup) {
        const buckets = groupBySpeaker(undeliveredTexts);
        for (const b of buckets) {
          await deliverBotReply({
            botId,
            botName,
            threadId,
            text: b.texts.join('\n\n'),
            finalMsg: b.msgs.at(-1),
            mediaMessages: b.msgs,
            widgetMessages: b.msgs.filter((m) => m.kind === 'widget'),
            proactive: false,
            isGroup: true,
            speakerName: b.speakerName,
            turnStartedAt: startedAt,
            chatCtx,
          });
        }
        await forwardBotMedia(threadId, matched, { chatId: chatCtx?.replyChatId || bridge.selfChat });
        return;
      }

      const combined = undeliveredTexts.map((m) => deliverableTextOf(m)).filter(Boolean).join('\n\n');
      await deliverBotReply({
        botId,
        botName,
        threadId,
        text: combined,
        finalMsg: undeliveredTexts.at(-1) ?? texts.at(-1),
        mediaMessages: matched,
        widgetMessages: undeliveredTexts.filter((m) => m.kind === 'widget'),
        proactive: false,
        turnStartedAt: startedAt,
        chatCtx,
      });
      await maybeWarnHighContext(botId, threadId, chatCtx);
    } finally {
      completing = false;
      if (!settled && !stoppedByUser && pendingFinalJobState) {
        const deferredState = pendingFinalJobState;
        pendingFinalJobState = null;
        void complete(deferredState).catch(() => {});
      }
    }
  };

  const turn: TurnTrackerHandle = {
    key,
    botId,
    botName,
    threadId,
    reqMsgId,
    sendId,
    isGroup,
    chatCtx: compactCtx,
    sawBusy: false,
    addSteeredRequest: (steeredReqId: string | null, steeredSendId: string | null = null) => {
      if (steeredReqId) trackedReqIds.add(String(steeredReqId));
      if (steeredSendId) trackedSendIds.add(String(steeredSendId));
      const meta = bridge.inFlightTurns?.get(key);
      if (meta) {
        meta.steeredReqIds = [...trackedReqIds];
        meta.steeredSendIds = [...trackedSendIds];
        bridge.saveState({ immediate: true });
      }
      touchActivity();
    },
    onMessage: (msg: OmbMessage): boolean => {
      if (settled || !msg || msg.role !== 'bot') return false;
      if (msg.requestMessageId && trackedReqIds.size > 0 && !trackedReqIds.has(String(msg.requestMessageId))) return false;
      touchActivity();
      waitingForInput = false;
      awaitingResumeVersion = undefined;
      if (msg.kind === 'digest') return true;
      if (msg.kind === 'activity') {
        if (msg.tool?.ok !== undefined) {
          if (latestActivity && msg.tool?.name && !isSystemNoticeToolName(msg.tool.name)) {
            latestActivity = '💭 思考中…';
            scheduleProgress();
          }
          return true;
        }
        latestActivity = formatActivity(msg);
        scheduleProgress();
        return true;
      }
      if (msg.kind === 'goal.run') {
        if (!msg.goalRun?.status || msg.goalRun.status === 'working') {
          latestActivity = formatGoalProgress(msg);
          scheduleProgress();
          return true;
        }
        complete().catch(() => {});
        return true;
      }
      if (messageNeedsInput(msg)) {
        flushIntermediates({ allowOverCap: true, rescheduleProgress: false });
        enqueueEmit(() => emitCard(botId, botName, threadId, msg, { isGroup, chatCtx })).catch(() => {});
        return true;
      }
      if (isDeliverableTextKind(msg.kind) && !msg.turnTerminal) {
        const trimmed = deliverableTextOf(msg);
        const mid = msg.id ? String(msg.id) : null;
        if (!trimmed || (mid && (bridge.deliveredOmbIds.has(mid) || deliveredIntermediateIds.has(mid)))) return true;
        if (pendingIntermediates.some((m) => mid && String(m.id) === mid) || heldIntermediates.some((m) => mid && String(m.id) === mid)) return true;
        if (msg.kind !== 'widget' && (isProgressSilenced() || (bridge.maxIntermediateBubbles > 0 && intermediateBubbleCount >= bridge.maxIntermediateBubbles))) {
          heldIntermediates.push(msg);
          return true;
        }
        lastHumanTextAt = bridge.now();
        if (progressTimer) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
        pendingIntermediates.push(msg);
        const delayMs = Number(bridge.intermediateCoalesceMs) || 0;
        if (delayMs <= 0) {
          flushIntermediates();
        } else if (!intermediateTimer) {
          intermediateTimer = setTimeout(() => {
            intermediateTimer = null;
            if (!settled) flushIntermediates();
          }, delayMs);
          intermediateTimer.unref?.();
        }
        return true;
      }
      if (msg.kind === 'text' && msg.turnTerminal) {
        if (isGroup) {
          const trimmed = String(msg.text ?? '').trim();
          const mid = msg.id ? String(msg.id) : null;
          if (!trimmed || (mid && (bridge.deliveredOmbIds.has(mid) || deliveredIntermediateIds.has(mid)))) return true;
          const speakerName = msg.from?.name || '';
          const sameSpeakerParts: string[] = [];
          const sameSpeakerMsgs: OmbMessage[] = [];
          const restPending: OmbMessage[] = [];
          for (const m of pendingIntermediates.splice(0)) {
            if ((m.from?.name || '') === speakerName) {
              sameSpeakerParts.push(String(m.text ?? '').trim());
              sameSpeakerMsgs.push(m);
            } else {
              restPending.push(m);
            }
          }
          if (restPending.length) {
            pendingIntermediates.push(...restPending);
            flushIntermediates({ allowOverCap: true, rescheduleProgress: false });
          } else if (intermediateTimer) {
            clearTimeout(intermediateTimer);
            intermediateTimer = null;
          }
          for (let i = heldIntermediates.length - 1; i >= 0; i--) {
            if ((heldIntermediates[i].from?.name || '') === speakerName) {
              const [hm] = heldIntermediates.splice(i, 1);
              sameSpeakerParts.unshift(String(hm.text ?? '').trim());
              sameSpeakerMsgs.unshift(hm);
            }
          }
          for (const m of [...sameSpeakerMsgs, msg]) {
            if (m.id) {
              const sid = String(m.id);
              rememberBounded(bridge.deliveredOmbIds, sid);
              deliveredIntermediateIds.add(sid);
            }
          }
          sameSpeakerParts.push(trimmed);
          lastHumanTextAt = bridge.now();
          if (progressTimer) {
            clearTimeout(progressTimer);
            progressTimer = null;
          }
          enqueueEmit(() => deliverBotReply({
            botId,
            botName,
            threadId,
            text: sameSpeakerParts.filter(Boolean).join('\n\n'),
            finalMsg: msg,
            mediaMessages: [...sameSpeakerMsgs, msg],
            widgetMessages: [...sameSpeakerMsgs, msg].filter((m) => m.kind === 'widget'),
            proactive: false,
            isGroup: true,
            speakerName,
            turnStartedAt: startedAt,
            chatCtx,
          })).catch(() => {});
          return true;
        }
        complete().catch(() => {});
        return true;
      }
      return true;
    },
    onRuntimeEvent: (event: OmbRuntimeEvent): void => {
      if (settled || waitingForInput || !event) return;
      const next = formatRuntimeActivity(event);
      if (!next) return;
      touchActivity();
      latestActivity = next;
      scheduleProgress();
    },
    onSelfChatLeft: () => {
      if (settled || isExternal || silentProgress) return;
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
      if (intermediateTimer) {
        clearTimeout(intermediateTimer);
        intermediateTimer = null;
      }
      if (pendingIntermediates.length) {
        heldIntermediates.push(...pendingIntermediates.splice(0));
      }
    },
    onSelfChatEntered: () => {
      if (settled || isExternal || silentProgress || waitingForInput) return;
      if (progressCount >= bridge.maxProgressUpdates || bridge.progressDelayMs <= 0) return;
      const now = bridge.now();
      if (now - startedAt < bridge.progressDelayMs) {
        scheduleProgress();
        return;
      }
      const snapshot = latestActivity || '💭 思考中…';
      const wasRepeated = Boolean(lastProgressAt && snapshot === lastSentActivity);
      if (!lastProgressAt || !wasRepeated || (now - lastProgressAt) >= bridge.progressIntervalMs) {
        lastProgressAt = now;
        lastSentActivity = snapshot;
        progressCount += 1;
        const elapsed = Math.max(1, Math.round((now - startedAt) / 1000));
        const who = bridge.botPrefix(botId, botName, { isGroup });
        const progressText = wasRepeated
          ? `⏳ 仍在处理中（已 ${elapsed}秒）…`
          : `${snapshot}（已 ${elapsed}秒）`;
        const targetChatId = chatCtx?.replyChatId || bridge.selfChat;
        enqueueEmit(() => bridge.say(who ? attachBotBadge(who, progressText) : progressText, {
          botId, botName, threadId, ...(isGroup ? { isGroup: true } : {}), ...(targetChatId ? { targetChatId } : {}),
        })).catch(() => {});
      }
      if (!settled && progressCount < bridge.maxProgressUpdates) {
        scheduleProgress();
      }
    },
    complete,
    dispose,
    markStopped,
    startWatcher,
  };

  bridge.activeTurns.set(key, turn);
  return turn;
}
