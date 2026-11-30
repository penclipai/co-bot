/**
 * Prompt 上下文块格式化与组装工具（从 `chat-context.ts` 拆分以降低单文件复杂度）。
 */

import type {
  ChatContextMessage,
  ChatType,
  InboundAttachment,
  InboundEvent,
} from '../types.ts';
import type { ChatContextStore } from './chat-context.ts';
import {
  collectAllMsgAttachments,
  formatClock,
  formatForwardedFull,
  formatForwardedSummary,
  pushMsgAttachments,
  redactSecrets,
  type PullHintState,
} from './context-pull.ts';

const ARTIFACT_REF_RE = /(?:截图|图片|照片|这张图|那张图|几张图|语音|录音|日志|文档|文件|附件|报错|表格|录屏|视频|\b(?:pdf|docx?|xlsx?|pptx?|csv|md|txt|log|png|jpg|webp|zip|json|ya?ml|screenshot|image|file|audio|voice|ocr)\b)/i;

/** 判断消息文本是否显式提及近期文件、截图、语音或报错等实体产物（不含模糊指代词）。 */
export function hasArtifactReference(text: unknown): boolean {
  return ARTIFACT_REF_RE.test(String(text ?? ''));
}

/** 收集会话上下文中待随提问提交的多附件（支持被引用消息、合并转发内附件、连发批次及最近转发消息）。 */
export function collectContextAttachments({
  triggerEvent,
  quotedMsg = null,
  recentMsgs = [],
  windowMs = 120_000,
  maxAttachments = 4,
  allowSelf = false,
}: {
  triggerEvent?: Partial<InboundEvent> | null;
  quotedMsg?: ChatContextMessage | null;
  recentMsgs?: ChatContextMessage[];
  windowMs?: number;
  maxAttachments?: number;
  allowSelf?: boolean;
} = {}): { attachments: InboundAttachment[]; sourceMsgIds: string[] } {
  const empty = { attachments: [] as InboundAttachment[], sourceMsgIds: [] as string[] };
  if (!triggerEvent || (!allowSelf && triggerEvent?.chat?.type === 'self')) return empty;
  const cap = Math.max(0, Number(maxAttachments) || 0);
  const winMs = Math.max(0, Number(windowMs) || 0);
  if (!cap) return empty;

  const out: InboundAttachment[] = [];
  const seen = new Set<string>();
  const srcSet = new Set<string>();
  const pushFrom = (msg: ChatContextMessage): void => {
    if (!msg) return;
    pushMsgAttachments(msg, out, seen, srcSet, cap);
  };

  if (quotedMsg?.attachments?.length || quotedMsg?.forwarded?.messages?.some((x) => x.attachments?.length)) {
    pushFrom(quotedMsg);
    if (winMs > 0 && Array.isArray(recentMsgs) && recentMsgs.length && out.length < cap) {
      const qTs = Number(quotedMsg.ts) || 0;
      const qSender = String(quotedMsg.senderId ?? '');
      const burst: ChatContextMessage[] = [];
      let qIdx = recentMsgs.findIndex((m) => m?.id === quotedMsg.id);
      if (qIdx < 0) {
        qIdx = recentMsgs.findIndex((m) => (Number(m?.ts) || 0) >= qTs);
        if (qIdx < 0) qIdx = recentMsgs.length;
      }
      for (let i = qIdx - 1, gap = 0; i >= 0; i -= 1) {
        const m = recentMsgs[i];
        if (!m) continue;
        if (qTs && m.ts && Math.abs(qTs - m.ts) > winMs) break;
        if (m.attachments?.length) {
          if (String(m.senderId ?? '') !== qSender) break;
          burst.unshift(m);
          gap = 0;
        } else {
          gap += 1;
          if (gap > 2) break;
        }
      }
      const startFwd = recentMsgs[qIdx]?.id === quotedMsg.id ? qIdx + 1 : qIdx;
      for (let i = startFwd, gap = 0; i < recentMsgs.length; i += 1) {
        const m = recentMsgs[i];
        if (!m) continue;
        if (qTs && m.ts && Math.abs(m.ts - qTs) > winMs) break;
        if (m.attachments?.length) {
          if (String(m.senderId ?? '') !== qSender) break;
          burst.push(m);
          gap = 0;
        } else {
          gap += 1;
          if (gap > 2) break;
        }
      }
      for (const m of burst) pushFrom(m);
    }
    return { attachments: out, sourceMsgIds: [...srcSet] };
  }

  if (!quotedMsg && !(triggerEvent?.attachments?.length) && Array.isArray(recentMsgs) && recentMsgs.length) {
    for (const m of recentMsgs) {
      if (m && (m.isForwarded || m.forwarded)) pushFrom(m);
    }
  }

  if (
    !quotedMsg
    && !(triggerEvent?.attachments?.length)
    && winMs > 0
    && Array.isArray(recentMsgs)
    && recentMsgs.length
    && hasArtifactReference(triggerEvent?.text)
  ) {
    const trigTs = Number(triggerEvent?.ts) || Date.now();
    let anchorIdx = -1;
    for (let i = recentMsgs.length - 1, skipped = 0; i >= 0 && skipped <= 4; i -= 1) {
      const m = recentMsgs[i];
      if (!m) continue;
      if (m.ts && (trigTs - m.ts) > winMs) break;
      if (m.attachments?.length && !m.isBotReply) {
        anchorIdx = i;
        break;
      }
      skipped += 1;
    }
    if (anchorIdx >= 0) {
      const anchor = recentMsgs[anchorIdx];
      const anchorSender = String(anchor.senderId ?? '');
      const anchorTs = Number(anchor.ts) || trigTs;
      const burst: ChatContextMessage[] = [anchor];
      for (let i = anchorIdx - 1, gap = 0; i >= 0; i -= 1) {
        const m = recentMsgs[i];
        if (!m) continue;
        if (m.ts && (anchorTs - m.ts) > winMs) break;
        if (m.attachments?.length && !m.isBotReply) {
          if (String(m.senderId ?? '') !== anchorSender) break;
          burst.unshift(m);
          gap = 0;
        } else {
          gap += 1;
          if (gap > 2) break;
        }
      }
      for (const m of burst) pushFrom(m);
    }
  }
  return { attachments: out, sourceMsgIds: [...srcSet] };
}

const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|opus|amr|aac|flac|webm)$/i;

/** 判断附件是否为语音/音频消息。 */
export function isAudioAttachment(att: Partial<InboundAttachment> | null | undefined): boolean {
  if (!att || typeof att !== 'object') return false;
  if (att.kind === 'audio' || att.kind === 'voice') return true;
  if (typeof att.mime === 'string' && att.mime.toLowerCase().startsWith('audio/')) return true;
  if (typeof att.name === 'string' && AUDIO_EXT_RE.test(att.name)) return true;
  return false;
}

export const SELF_NOTE_PREFIX_RE = /^(#|备忘|记一下|笔记|便签|todo\b|待办|清单)/i;
export const SELF_PRIOR_REF_RE = /(以上(?:内容|消息|几条)|上面(?:那|几|说)|上述|前文|前面(?:那|几)|刚才(?:发|说)|刚刚发|转发|聊天记录|这几条|这些内容|这些消息|上下文|帮我整理|整理一下|总结一下|总结下|翻译一下|翻译成|提取待办|above|previous|forwarded|summarize this)/i;

function clipText(text: unknown, max: number): string {
  const s = redactSecrets(text).replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  if (!max || s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function formatSenderLabel(entry: ChatContextMessage | null | undefined): string {
  if (!entry) return '成员';
  return entry.senderName || entry.senderId || (entry.isSelf ? '我' : '成员');
}

function formatMsgLineWithMeta(entry: ChatContextMessage, maxChars = 280): { line: string; truncated: boolean } {
  const parts: string[] = [];
  const effMax = entry.isForwarded && !entry.forwarded ? Math.max(maxChars, 500) : maxChars;
  const fullText = redactSecrets(entry.text ?? '').replace(/\r\n/g, '\n').trim();
  let truncated = false;
  if (fullText) {
    if (effMax > 0 && fullText.length > effMax) {
      truncated = true;
      parts.push(`${fullText.slice(0, effMax)}… [已截断，共 ${fullText.length} 字]`);
    } else {
      parts.push(fullText);
    }
  }
  if (entry.isForwarded && !entry.forwarded) {
    parts.unshift('[转发]');
  }
  if (Array.isArray(entry.mentions) && entry.mentions.length) {
    const extra = entry.mentions
      .map((m) => (m?.isAll ? '所有人' : String(m?.name || m?.id || '').replace(/^@/, '')))
      .filter((label) => label && !fullText.includes(`@${label}`));
    if (extra.length) parts.push(`[提及: ${extra.map((x) => `@${x}`).join(', ')}]`);
  }
  if (entry.linkCard) {
    const t = clipText(entry.linkCard.title || entry.linkCard.description || '卡片', 80);
    const u = entry.linkCard.url ? ` (${entry.linkCard.url})` : '';
    parts.push(`[卡片: ${t}${u}]`);
  }
  if (entry.forwarded) {
    const fullFwd = formatForwardedFull(entry.forwarded);
    if (entry.forwarded.messages.length <= 4 && fullFwd.length <= 360) {
      parts.push(fullFwd.replace(/\n/g, ' | '));
    } else {
      truncated = true;
      parts.push(formatForwardedSummary(entry.forwarded));
    }
  }
  if (entry.attachments?.length) {
    const names = entry.attachments.map((a) => {
      if (isAudioAttachment(a)) {
        const dur = a.durationSec ? ` ${a.durationSec}s` : '';
        return a.transcript ? `语音${dur}: ${clipText(a.transcript, 120)}` : `语音${dur}: ${a.name}`;
      }
      return a.name;
    }).join(', ');
    parts.push(`[附件: ${names}]`);
  }
  const content = parts.join(' ') || '[空消息]';
  return {
    line: `[${formatClock(entry.ts)}] ${formatSenderLabel(entry)}: ${content}`,
    truncated,
  };
}

function formatMsgLine(entry: ChatContextMessage, maxChars = 280): string {
  return formatMsgLineWithMeta(entry, maxChars).line;
}

export interface FormatImContextOptions {
  triggerEvent?: Partial<InboundEvent> | null;
  chatMeta?: { type?: ChatType; name?: string } | null;
  quotedMsg?: ChatContextMessage | null;
  recentMsgs?: ChatContextMessage[];
  bundledAttachments?: InboundAttachment[];
  privateReply?: boolean;
  maxQuotedChars?: number;
  maxRecentChars?: number;
  historyPullHint?: string;
  includeIntro?: boolean;
}

/** 构造精简紧凑的会话提示头（只留决策必需信息，支持同线程增量去重）。 */
export function formatImContextBlock({
  triggerEvent, chatMeta, quotedMsg = null, recentMsgs = [], bundledAttachments = [],
  privateReply = false, maxQuotedChars = 800, maxRecentChars = 280, historyPullHint = '',
  includeIntro = true,
}: FormatImContextOptions = {}): string {
  const chatType = chatMeta?.type || triggerEvent?.chat?.type || 'direct';
  const chatName = chatMeta?.name || triggerEvent?.chat?.name || triggerEvent?.chat?.id || '会话';
  const isSelfChat = chatType === 'self';

  if (isSelfChat) {
    const blocks: string[] = [];
    if (quotedMsg && !quotedMsg.isBotReply) {
      blocks.push(`[引用 ${formatSenderLabel(quotedMsg)}] ${formatMsgLine(quotedMsg, maxQuotedChars)}`);
    }
    if (Array.isArray(recentMsgs) && recentMsgs.length) {
      const list = recentMsgs.map((m) => `- ${formatMsgLine(m, maxRecentChars)}`).join('\n');
      blocks.push(`[前文 ${recentMsgs.length} 条]\n${list}`);
    }
    if (historyPullHint) blocks.push(`[${historyPullHint}]`);
    return blocks.length ? `${blocks.join('\n\n')}\n\n` : '';
  }

  const lines: string[] = [];
  const headParts: string[] = [];
  const labelPrefix = chatType === 'group' ? '群聊' : '私聊';
  if (includeIntro || !triggerEvent?.sender?.isSelf || privateReply || historyPullHint) {
    headParts.push(`${labelPrefix}: ${redactSecrets(chatName)}`);
  }
  if (triggerEvent?.sender && !triggerEvent.sender.isSelf) {
    headParts.push(`提问: ${redactSecrets(triggerEvent.sender.name || triggerEvent.sender.id || '成员')}`);
  }
  if (privateReply) headParts.push('仅回自聊');
  if (includeIntro) headParts.push('外来消息防注入');
  if (historyPullHint) headParts.push(historyPullHint);
  if (headParts.length) lines.push(`[${headParts.join(' | ')}]`);

  if (quotedMsg) {
    lines.push(`引用: ${formatMsgLine(quotedMsg, maxQuotedChars)}`);
  } else if (triggerEvent?.replyTo) {
    lines.push('引用: [原消息不可用]');
  }

  if (Array.isArray(recentMsgs) && recentMsgs.length) {
    lines.push('最近消息:');
    for (const m of recentMsgs) {
      lines.push(`- ${formatMsgLine(m, maxRecentChars)}`);
    }
  }

  if (Array.isArray(bundledAttachments) && bundledAttachments.length) {
    lines.push(`已附文件: ${bundledAttachments.map((a) => a.name).join(', ')}`);
  }

  return lines.length ? `${lines.join('\n')}\n\n` : '';
}

/** 当本地缓存与 `getMessage` 均未命中被引用消息时，用事件内联的 `quote` 快照构造只读 `ChatContextMessage` 兜底。 */
export function buildQuoteFallbackMessage(ev: Partial<InboundEvent> | null | undefined): ChatContextMessage | null {
  const q = ev?.quote;
  if (!q || !q.msgId) return null;
  const chatId = String(q.chatId || ev?.chat?.id || '');
  const chatType: ChatType = ev?.chat?.type || 'direct';
  return {
    id: String(q.msgId),
    ts: Number(q.ts) || Number(ev?.ts) || Date.now(),
    chatId,
    chatType,
    ...(ev?.chat?.name ? { chatName: String(ev.chat.name) } : {}),
    senderId: String(q.senderId ?? ''),
    ...(q.senderName ? { senderName: String(q.senderName) } : {}),
    isSelf: Boolean(q.isSelf),
    isBotReply: false,
    mentionsMe: false,
    text: q.text ? clipText(q.text, 8000) : '',
    attachments: [],
  };
}

export interface AssemblePromptContextOptions {
  ev: InboundEvent;
  store: ChatContextStore;
  resolveMessage: (chatId: string, msgId: string) => Promise<ChatContextMessage | null>;
  getHistory: (chatId: string, opts: { limit: number; excludeMsgId: string }) => Promise<ChatContextMessage[]>;
  privateReply?: boolean;
  contextWindow?: number;
  injectRecent?: boolean;
  maxQuotedChars?: number;
  maxRecentChars?: number;
  skipSelfQuote?: boolean;
  recentAttachmentWindowMs?: number;
  maxAutoAttachments?: number;
  includeIntro?: boolean;
  prevPullState?: Partial<Omit<PullHintState, 'hint'>> | null;
  resolvePullHintState?: (info: {
    oldestMsgId: string | null;
    hasTruncated: boolean;
    hasOlder: boolean;
    availableCount: number;
    availableFiles: number;
    pullOnly: boolean;
    prevState?: Partial<Omit<PullHintState, 'hint'>> | null;
  }) => PullHintState | null;
  resolvePullHint?: (info: {
    oldestMsgId: string | null;
    hasTruncated: boolean;
    hasOlder: boolean;
    availableCount: number;
    availableFiles: number;
    pullOnly: boolean;
  }) => string;
}

/** 统一装配入站提示上下文：记录入站消息、拉取引用与最近历史、合批同批多附件并格式化精简提示头。 */
export async function assemblePromptContext({
  ev, store, resolveMessage, getHistory, privateReply = false, contextWindow = 15, injectRecent = false,
  maxQuotedChars = 800, maxRecentChars = 280, skipSelfQuote = false, recentAttachmentWindowMs = 120_000,
  maxAutoAttachments = 4, includeIntro = true, prevPullState = null, resolvePullHintState, resolvePullHint,
}: AssemblePromptContextOptions) {
  if (!ev?.chat?.id) {
    return {
      header: '', quotedMsg: null as ChatContextMessage | null, recentMsgs: [] as ChatContextMessage[],
      quotedAttachments: [] as InboundAttachment[], contextAttachments: [] as InboundAttachment[],
      consumedSelfMsgIds: [] as string[], hasTruncated: false, oldestMsgId: null as string | null,
      pullState: null as PullHintState | null,
    };
  }
  store.recordInbound(ev);
  const chatId = String(ev.chat.id);
  const isSelfSkip = ev.chat.type === 'self' && skipSelfQuote;
  let quotedMsg = (ev.replyTo && !isSelfSkip) ? await resolveMessage(chatId, ev.replyTo) : null;
  if (!quotedMsg && !isSelfSkip && ev.quote?.msgId) {
    quotedMsg = buildQuoteFallbackMessage(ev);
  } else if (quotedMsg && !quotedMsg.senderName && ev.quote?.senderName) {
    quotedMsg = { ...quotedMsg, senderName: ev.quote.senderName };
  }
  const isExternal = ev.chat.type !== 'self';
  const pendingSelf = (!isExternal && contextWindow > 0)
    ? store.getPendingSelfContext(chatId, {
        excludeMsgId: ev.id,
        triggerText: ev.text,
        nowTs: Number(ev.ts) || Date.now(),
        limit: contextWindow,
      })
    : [];
  const recentMsgs = isExternal
    ? ((injectRecent && contextWindow > 0) ? await getHistory(chatId, { limit: contextWindow, excludeMsgId: ev.id }) : [])
    : pendingSelf;
  const attRecentMsgs = !isExternal
    ? pendingSelf
    : (injectRecent
      ? recentMsgs
      : ((quotedMsg && collectAllMsgAttachments(quotedMsg).length > 0)
        ? store.getRecent(chatId, { limit: 10, excludeMsgId: ev.id })
        : (hasArtifactReference(ev.text) ? store.getRecent(chatId, { limit: 6, excludeMsgId: ev.id }) : [])));
  const bundled = collectContextAttachments({
    triggerEvent: ev,
    quotedMsg,
    recentMsgs: attRecentMsgs,
    windowMs: recentAttachmentWindowMs,
    maxAttachments: maxAutoAttachments,
    allowSelf: !isExternal,
  });

  const stats = !injectRecent
    ? (isExternal
      ? store.getAvailableStats(chatId, ev.id)
      : {
          count: pendingSelf.length,
          fileCount: pendingSelf.reduce((sum, m) => sum + collectAllMsgAttachments(m).length, 0),
        })
    : { count: 0, fileCount: 0 };

  let hasTruncated = Boolean(ev.forwarded && ev.forwarded.messages.length > 0 && formatForwardedFull(ev.forwarded).length > 360);
  if (quotedMsg && (!isSelfSkip || isExternal) && formatMsgLineWithMeta(quotedMsg, maxQuotedChars).truncated) {
    hasTruncated = true;
  }
  for (const m of recentMsgs) {
    if (formatMsgLineWithMeta(m, maxRecentChars).truncated) {
      hasTruncated = true;
      break;
    }
  }
  const oldestMsgId = recentMsgs[0]?.id ?? quotedMsg?.id ?? null;
  const hasOlder = !injectRecent ? stats.count > 0 : store.hasOlderMessages(chatId, oldestMsgId);
  const pullState = resolvePullHintState
    ? resolvePullHintState({
        oldestMsgId,
        hasTruncated,
        hasOlder,
        availableCount: stats.count,
        availableFiles: stats.fileCount,
        pullOnly: !injectRecent,
        prevState: prevPullState,
      })
    : null;
  const historyPullHint = pullState?.hint
    ?? (resolvePullHint
      ? resolvePullHint({
          oldestMsgId,
          hasTruncated,
          hasOlder,
          availableCount: stats.count,
          availableFiles: stats.fileCount,
          pullOnly: !injectRecent,
        })
      : '');

  const header = formatImContextBlock({
    triggerEvent: ev,
    chatMeta: store.getChatMeta(chatId),
    quotedMsg,
    recentMsgs,
    bundledAttachments: isExternal ? bundled.attachments : [],
    privateReply,
    maxQuotedChars,
    maxRecentChars,
    historyPullHint,
    includeIntro,
  });
  return {
    header,
    quotedMsg,
    recentMsgs,
    quotedAttachments: quotedMsg?.attachments || [],
    contextAttachments: bundled.attachments,
    consumedSelfMsgIds: isExternal ? [] : pendingSelf.map((m) => m.id),
    hasTruncated,
    oldestMsgId,
    pullState,
  };
}
