/**
 * 转发消息归一化、摘要格式化与本地按需拉取上下文管理（`/api/context/history`、`/api/context/attachment`）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type {
  ChatContextMessage,
  ChatType,
  ForwardedBundle,
  ForwardedMessageItem,
  ImagesConfig,
  InboundAttachment,
  LinkCard,
} from '../types.ts';
import { compressImageFile, computeResizePlan, isImageAttachment, probeImageDimensions, type CompressImageFn } from './image-guard.ts';
import { hasBotBadgePrefix, scanAndRedactOutbound } from './security.ts';

type AnyRecord = Record<string, unknown>;

const MAX_FORWARDED_ITEMS = 50;
const TEXT_EXT_RE = /\.(?:txt|md|log|json|csv|tsv|ya?ml|xml|ini|conf|ts|tsx|js|jsx|mjs|cjs|py|sh|sql|html?|css)$/i;
const EXT_MIME: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

function guessMimeFromName(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

function isTextLikeAttachment(name: string, mime: string): boolean {
  const lowMime = String(mime || '').toLowerCase();
  return lowMime.startsWith('text/')
    || /^application\/(?:json|xml|javascript|x-sh|yaml)/i.test(lowMime)
    || TEXT_EXT_RE.test(name);
}

/** 收集单条消息及其合并转发子树中的所有附件（自动去重）。 */
export function pushMsgAttachments(
  msg: ChatContextMessage,
  out: InboundAttachment[],
  seen: Set<string>,
  srcSet: Set<string>,
  cap: number,
): void {
  const lists: Array<{ fallbackId: string; atts?: InboundAttachment[] }> = [
    { fallbackId: String(msg.id ?? ''), atts: msg.attachments },
  ];
  if (Array.isArray(msg.forwarded?.messages)) {
    for (const item of msg.forwarded.messages) {
      if (item.attachments?.length) {
        lists.push({ fallbackId: String(item.id ?? msg.id ?? ''), atts: item.attachments });
      }
    }
  }
  for (const group of lists) {
    if (!group.atts?.length || out.length >= cap) continue;
    for (const a of group.atts) {
      if (!a || a.id == null) continue;
      const msgId = String(a.msgId ?? group.fallbackId);
      const key = `${msgId}:${a.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...a, msgId });
      if (msgId) srcSet.add(msgId);
      if (out.length >= cap) return;
    }
  }
}

/** 收集单条消息及其合并转发子树中的所有附件（自动去重）。 */
export function collectAllMsgAttachments(msg: ChatContextMessage | null | undefined): InboundAttachment[] {
  if (!msg) return [];
  const out: InboundAttachment[] = [];
  pushMsgAttachments(msg, out, new Set<string>(), new Set<string>(), Number.MAX_SAFE_INTEGER);
  return out;
}

export function redactSecrets(text: unknown): string {
  const preMasked = String(text ?? '')
    .replace(/\bomb_sess_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/\bctx_[A-Za-z0-9._-]{12,}/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  return scanAndRedactOutbound(preMasked).text;
}

export function normalizeLinkCard(rawCard: unknown): LinkCard | null {
  if (!rawCard || typeof rawCard !== 'object') return null;
  const c = rawCard as AnyRecord;
  const title = c.title ? String(c.title).trim() : '';
  const url = c.url || c.href ? String(c.url || c.href).trim() : '';
  const description = c.description || c.summary || c.digest
    ? String(c.description || c.summary || c.digest).trim()
    : '';
  const source = c.source || c.appName ? String(c.source || c.appName).trim() : '';
  if (!title && !url) return null;
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(source ? { source } : {}),
  };
}

export function formatClock(ts: number | undefined): string {
  const d = new Date(Number(ts) || Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function redactAndClip(text: unknown, max: number): string {
  const s = redactSecrets(text).replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  return max > 0 && s.length > max ? `${s.slice(0, max)}…` : s;
}

function normalizeAttList(rawAtts: unknown, fallbackMsgId: string): InboundAttachment[] {
  if (!Array.isArray(rawAtts) || !rawAtts.length) return [];
  const out: InboundAttachment[] = [];
  for (const item of rawAtts) {
    if (!item || typeof item !== 'object') continue;
    const a = item as AnyRecord;
    const id = a.id ?? a.fileId;
    if (id == null) continue;
    const extra = item.extra && typeof item.extra === 'object' && !Array.isArray(item.extra)
      ? { ...(item.extra as AnyRecord) }
      : undefined;
    out.push({
      id: String(id),
      msgId: String(a.msgId ?? fallbackMsgId),
      ...(a.chatId ? { chatId: String(a.chatId) } : {}),
      name: String(a.name || id),
      ...(Number(a.size) > 0 ? { size: Number(a.size) } : {}),
      ...(a.mime ? { mime: String(a.mime) } : {}),
      ...(a.kind ? { kind: String(a.kind) } : {}),
      ...(Number(a.durationSec) > 0 ? { durationSec: Number(a.durationSec) } : {}),
      ...(a.transcript ? { transcript: String(a.transcript) } : {}),
      ...(extra && Object.keys(extra).length ? { extra } : {}),
    });
  }
  return out;
}

/** 将不同 IM 插件上报的合并转发载荷归一化为标准 `ForwardedBundle`。 */
export function normalizeForwarded(
  rawForwarded: unknown,
  parentMsgId: string,
  normalizeLinkCardFn?: (raw: unknown) => LinkCard | null,
): ForwardedBundle | null {
  if (!rawForwarded || typeof rawForwarded !== 'object') return null;
  const rawArr = Array.isArray(rawForwarded)
    ? rawForwarded
    : (() => {
        const rec = rawForwarded as AnyRecord;
        const candidate = rec.messages ?? rec.items ?? rec.records ?? rec.list;
        return Array.isArray(candidate) ? candidate : [];
      })();
  const title = !Array.isArray(rawForwarded) && (rawForwarded as AnyRecord).title
    ? String((rawForwarded as AnyRecord).title).trim()
    : '';

  const messages: ForwardedMessageItem[] = [];
  for (const entry of rawArr.slice(0, MAX_FORWARDED_ITEMS)) {
    if (!entry || typeof entry !== 'object') continue;
    const m = entry as AnyRecord;
    const senderObj = m.sender && typeof m.sender === 'object' ? (m.sender as AnyRecord) : null;
    const itemId = m.id ?? m.msgId;
    const idStr = itemId != null ? String(itemId) : undefined;
    const senderName = m.senderName ?? m.fromName ?? senderObj?.name;
    const senderId = m.senderId ?? m.fromId ?? senderObj?.id;
    const ts = Number(m.ts ?? m.time);
    const text = m.text ?? m.content;
    const linkCard = (normalizeLinkCardFn ?? normalizeLinkCard)(m.linkCard ?? m.card);
    const attachments = normalizeAttList(m.attachments ?? m.files, idStr || parentMsgId);
    if (!text && !linkCard && !attachments.length) continue;
    messages.push({
      ...(idStr ? { id: idStr } : {}),
      ...(senderName ? { senderName: String(senderName) } : {}),
      ...(senderId != null && String(senderId) ? { senderId: String(senderId) } : {}),
      ...(Number.isFinite(ts) && ts > 0 ? { ts } : {}),
      ...(text != null && String(text).trim() ? { text: String(text) } : {}),
      ...(linkCard ? { linkCard } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
  }
  if (!title && !messages.length) return null;
  return {
    ...(title ? { title } : {}),
    messages,
  };
}

/** 将合并转发收敛为单行脱敏摘要（用于 prompt 中快速索引，完整记录由按需拉取接口读取）。 */
export function formatForwardedSummary(
  bundle: ForwardedBundle | null | undefined,
  maxPreviewChars = 160,
): string {
  if (!bundle || (!bundle.title && !bundle.messages?.length)) return '';
  const title = bundle.title ? redactAndClip(bundle.title, 80) : '聊天记录';
  const list = Array.isArray(bundle.messages) ? bundle.messages : [];
  const head = `[合并转发 · ${title}，共 ${list.length} 条]`;
  if (!list.length) return head;
  const snippets: string[] = [];
  let used = 0;
  for (const item of list.slice(0, 3)) {
    const who = redactAndClip(item.senderName || item.senderId || '成员', 24);
    const body = item.text
      ? redactAndClip(item.text, 60)
      : (item.attachments?.length ? `[附件:${item.attachments.map((a) => a.name).join(',')}]` : (item.linkCard?.title ? `[卡片:${item.linkCard.title}]` : ''));
    if (!body) continue;
    const seg = `${who}: ${body}`;
    if (used + seg.length > maxPreviewChars && snippets.length > 0) break;
    snippets.push(seg);
    used += seg.length;
  }
  return snippets.length ? `${head} 预览: ${snippets.join(' | ')}` : head;
}

/** 将单条合并转发展开为完整可读对话记录（强制脱敏，供 `/api/context/history?msgId=` 返回）。 */
export function formatForwardedFull(bundle: ForwardedBundle | null | undefined): string {
  if (!bundle || (!bundle.title && !bundle.messages?.length)) return '';
  const title = bundle.title ? redactAndClip(bundle.title, 120) : '聊天记录';
  const list = Array.isArray(bundle.messages) ? bundle.messages : [];
  const lines = [`[合并转发记录 · ${title}（共 ${list.length} 条）]`];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    const who = redactAndClip(m.senderName || m.senderId || '成员', 40);
    const clock = m.ts ? `[${formatClock(m.ts)}] ` : '';
    const parts: string[] = [];
    if (m.text) parts.push(redactSecrets(m.text).replace(/\r\n/g, '\n').trim());
    if (m.linkCard) {
      const cTitle = redactAndClip(m.linkCard.title || m.linkCard.description || '卡片', 160);
      const cUrl = m.linkCard.url ? ` (${redactAndClip(m.linkCard.url, 200)})` : '';
      parts.push(`[卡片: ${cTitle}${cUrl}]`);
    }
    if (m.attachments?.length) {
      parts.push(`[附件: ${m.attachments.map((a) => a.transcript ? `语音:${redactAndClip(a.transcript, 200)}` : a.name).join(', ')}]`);
    }
    lines.push(`${i + 1}. ${clock}${who}: ${parts.join(' ') || '[空消息]'}`);
  }
  return lines.join('\n');
}

/** 校验远程连接地址是否为本机回环地址，防止配置非 127.0.0.1 时上下文拉取接口暴露到局域网。 */
export function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  const s = String(addr ?? '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function makeHttpError(message: string, status: number): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

function isOtherBotMessage(msg: ChatContextMessage, currentBotId: string | null): boolean {
  if (msg.isBotReply) return Boolean(currentBotId && msg.botId && msg.botId !== currentBotId);
  if (currentBotId && msg.targetBotId && msg.targetBotId !== currentBotId) return true;
  return hasBotBadgePrefix(msg.text);
}

export function isAnyBotExchange(msg: ChatContextMessage, currentBotId: string | null): boolean {
  return Boolean(msg.isBotReply || isOtherBotMessage(msg, currentBotId));
}

/** 自聊主协调者在存在外部活跃会话时始终暴露轻量跨群坐标（仅 1 行索引），消除关键词漏判导致的跨群失明。 */
export function shouldExposeCrossChatInSelf(_triggerText: unknown, externalChats: PullChatSummary[]): boolean {
  return Array.isArray(externalChats) && externalChats.length > 0;
}

export interface PullChatSummary {
  id: string;
  type: ChatType | string;
  name: string;
  count: number;
  fileCount?: number;
  updatedAt?: number;
}

export interface ContextPullManagerOptions {
  resolveMessage: (chatId: string, msgId: string) => Promise<ChatContextMessage | null>;
  getHistory: (chatId: string, opts: { limit: number; before?: string | null }) => Promise<ChatContextMessage[]>;
  listChats?: () => PullChatSummary[];
  downloadAttachment?: (chatId: string, msg: ChatContextMessage, att: InboundAttachment) => Promise<{
    localPath: string;
    size?: number;
    mime?: string;
  }>;
  isSelfMessageReadable?: (chatId: string, msg: ChatContextMessage) => boolean;
  isRecalled?: (chatId: string, msgId: string) => boolean;
  searchCached?: (chatId: string, query: string, limit: number) => ChatContextMessage[];
  getChatType?: (chatId: string) => string;
  images?: Partial<ImagesConfig>;
  compressImage?: CompressImageFn;
  onTelemetry?: (data: Record<string, unknown>) => void;
  onGrantsChanged?: (grants: PersistedPullGrant[]) => void;
  now?: () => number;
  maxPerMinute?: number;
}

export type PullGrantScope = 'single' | 'owner_all';

export interface PersistedPullGrant {
  chatId: string;
  botId: string | null;
  scope: PullGrantScope;
  grant: string;
}

export interface PullHintState {
  hint: string;
  pullUrl: string;
  availCount: number;
  availFiles: number;
  externalSig: string;
}

export interface PullHintOptions {
  baseUrl?: string | null;
  oldestMsgId?: string | null;
  hasTruncated?: boolean;
  hasOlder?: boolean;
  channelHasHistory?: boolean;
  availableCount?: number;
  availableFiles?: number;
  pullOnly?: boolean;
  botId?: string | null;
  readonly?: boolean;
  allowCrossChat?: boolean;
  triggerText?: string;
  externalChats?: PullChatSummary[];
  prevState?: Partial<Omit<PullHintState, 'hint'>> | null;
}

/** 本地只读上下文按需探索管理器：为单会话或主人自聊主协调者颁发句柄 `grant`，自动补全短号/群名/文件名并返回极简 JSON。 */
export class ContextPullManager {
  #opts: Required<Pick<ContextPullManagerOptions, 'resolveMessage' | 'getHistory' | 'now' | 'maxPerMinute'>> & ContextPullManagerOptions;
  #grantsByChat = new Map<string, string>();
  #grantMeta = new Map<string, { chatId: string; botId: string | null; scope: PullGrantScope; hits: number[] }>();
  #refToMsg = new Map<string, Map<string, string>>();
  #msgToRef = new Map<string, Map<string, string>>();
  #refSeq = new Map<string, number>();

  constructor(opts: ContextPullManagerOptions) {
    this.#opts = {
      ...opts,
      now: opts.now ?? (() => Date.now()),
      maxPerMinute: Math.max(1, Number(opts.maxPerMinute) || 15),
    };
  }

  exportGrants(): PersistedPullGrant[] {
    const out: PersistedPullGrant[] = [];
    for (const [grant, meta] of this.#grantMeta) {
      out.push({ chatId: meta.chatId, botId: meta.botId, scope: meta.scope, grant });
    }
    return out.slice(-200);
  }

  hydrateGrants(entries: unknown): void {
    if (!Array.isArray(entries)) return;
    for (const item of entries.slice(-200)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<PersistedPullGrant>;
      const cid = String(rec.chatId || '').trim();
      const grant = String(rec.grant || '').trim();
      if (!cid || !/^g_[a-f0-9]{6,32}$/i.test(grant)) continue;
      const bid = rec.botId ? String(rec.botId).trim() : '';
      const effScope: PullGrantScope = rec.scope === 'owner_all' ? 'owner_all' : 'single';
      const scopeKey = `${cid}\0${bid}\0${effScope}`;
      this.#grantsByChat.set(scopeKey, grant);
      this.#grantMeta.set(grant, { chatId: cid, botId: bid || null, scope: effScope, hits: [] });
    }
  }

  /** 为指定会话、Bot 与权限域返回进程期可复用的短句柄（避免触发 `token=` 脱敏规则与重复审批）。 */
  getGrant(chatId: string, botId?: string | null, scope: PullGrantScope = 'single'): string {
    const cid = String(chatId || '').trim();
    if (!cid) throw new Error('chatId 不能为空');
    const bid = String(botId || '').trim();
    const effScope: PullGrantScope = scope === 'owner_all' ? 'owner_all' : 'single';
    const scopeKey = `${cid}\0${bid}\0${effScope}`;
    const existing = this.#grantsByChat.get(scopeKey);
    if (existing) return existing;
    while (this.#grantsByChat.size >= 200) {
      const oldestKey = this.#grantsByChat.keys().next().value;
      if (oldestKey === undefined) break;
      const oldGrant = this.#grantsByChat.get(oldestKey);
      this.#grantsByChat.delete(oldestKey);
      if (oldGrant) this.#grantMeta.delete(oldGrant);
    }
    const grant = `g_${crypto.randomBytes(5).toString('hex')}`;
    this.#grantsByChat.set(scopeKey, grant);
    this.#grantMeta.set(grant, { chatId: cid, botId: bid || null, scope: effScope, hits: [] });
    this.#opts.onGrantsChanged?.(this.exportGrants());
    return grant;
  }

  #canRead(chatId: string, msg: ChatContextMessage): boolean {
    if (!msg) return false;
    if (this.#opts.isRecalled?.(chatId, msg.id)) return false;
    if (this.#opts.getChatType?.(chatId) === 'self') {
      return this.#opts.isSelfMessageReadable ? this.#opts.isSelfMessageReadable(chatId, msg) : false;
    }
    return true;
  }

  #composeFullText(msg: ChatContextMessage): string {
    const chunks: string[] = [];
    if (msg.text) chunks.push(redactSecrets(msg.text).replace(/\r\n/g, '\n').trim());
    if (msg.forwarded) chunks.push(formatForwardedFull(msg.forwarded));
    if (msg.linkCard) {
      const cardParts = [msg.linkCard.title, msg.linkCard.description, msg.linkCard.url]
        .filter(Boolean)
        .map((x) => redactSecrets(x).trim());
      if (cardParts.length) chunks.push(`[卡片]\n${cardParts.join('\n')}`);
    }
    if (msg.attachments?.length) {
      chunks.push(`[附件: ${msg.attachments.map((a) => (a.transcript ? `${a.name} (语音转写: ${redactAndClip(a.transcript, 500)})` : a.name)).join(', ')}]`);
    }
    return chunks.filter(Boolean).join('\n\n') || '[空消息]';
  }

  #formatAttachmentsMeta(msg: ChatContextMessage): Array<{ id: string; name: string; size?: number }> {
    return collectAllMsgAttachments(msg).map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.size ? { size: a.size } : {}),
    }));
  }

  #refOf(chatId: string, msgId: string): string {
    const cid = String(chatId || '').trim();
    const mid = String(msgId || '').trim();
    if (!cid || !mid) return mid;
    let m2r = this.#msgToRef.get(cid);
    let r2m = this.#refToMsg.get(cid);
    if (!m2r || !r2m) {
      m2r = new Map();
      r2m = new Map();
      this.#msgToRef.set(cid, m2r);
      this.#refToMsg.set(cid, r2m);
    }
    const existing = m2r.get(mid);
    if (existing) return existing;
    const next = String((this.#refSeq.get(cid) ?? 0) + 1);
    this.#refSeq.set(cid, Number(next));
    while (m2r.size >= 500) {
      const oldestMid = m2r.keys().next().value;
      if (oldestMid === undefined) break;
      const oldestRef = m2r.get(oldestMid);
      m2r.delete(oldestMid);
      if (oldestRef) r2m.delete(oldestRef);
    }
    m2r.set(mid, next);
    r2m.set(next, mid);
    return next;
  }

  #resolveMsgRef(chatId: string, rawRef: string): string {
    const clean = String(rawRef || '').trim();
    if (!clean) return '';
    const numRef = clean.startsWith('#') ? clean.slice(1).trim() : clean;
    if (/^\d+$/.test(numRef)) {
      const mapped = this.#refToMsg.get(chatId)?.get(numRef);
      if (mapped) return mapped;
    }
    return clean;
  }

  #buildChatLabelMap(list?: PullChatSummary[]): Map<string, string> {
    const items = (list ?? this.#opts.listChats?.() ?? [])
      .filter((c) => c && c.id && this.#opts.getChatType?.(c.id) !== 'self');
    const totals = new Map<string, number>();
    const bases = items.map((c) => {
      const base = redactAndClip(c.name || c.id, 48) || c.id;
      totals.set(base, (totals.get(base) ?? 0) + 1);
      return { id: c.id, base };
    });
    const seen = new Map<string, number>();
    const map = new Map<string, string>();
    for (const { id, base } of bases) {
      if ((totals.get(base) ?? 0) > 1) {
        const idx = (seen.get(base) ?? 0) + 1;
        seen.set(base, idx);
        map.set(id, `${base}#${idx}`);
      } else {
        map.set(id, base);
      }
    }
    return map;
  }

  #authenticate(url: URL, remoteAddress: string | undefined): { chatId: string; botId: string | null; scope: PullGrantScope } {
    if (!isLoopbackRemoteAddress(remoteAddress)) {
      throw makeHttpError('仅允许本机回环访问上下文探索接口', 403);
    }
    const grant = String(url.searchParams.get('grant') || '').trim();
    if (!grant) {
      throw makeHttpError('缺少 grant 参数', 401);
    }
    const meta = this.#grantMeta.get(grant);
    if (!meta) {
      throw makeHttpError('无效或已过期的 grant 句柄', 403);
    }
    const nowTs = this.#opts.now();
    meta.hits = meta.hits.filter((t) => (nowTs - t) < 60_000);
    if (meta.hits.length >= this.#opts.maxPerMinute) {
      throw makeHttpError('上下文拉取过于频繁，请稍后重试', 429);
    }
    meta.hits.push(nowTs);
    return { chatId: meta.chatId, botId: meta.botId, scope: meta.scope };
  }

  #resolveTargetChatId(auth: { chatId: string; scope: PullGrantScope }, url: URL): string {
    const reqChat = String(url.searchParams.get('chat') || url.searchParams.get('chatId') || '').trim();
    if (!reqChat || reqChat === auth.chatId) return auth.chatId;
    if (auth.scope !== 'owner_all') {
      throw makeHttpError('无权跨会话拉取其他群聊或私聊上下文', 403);
    }
    const chats = (this.#opts.listChats?.() ?? []).filter((c) => c && c.id && this.#opts.getChatType?.(c.id) !== 'self');
    const exactId = chats.find((c) => c.id === reqChat);
    if (exactId) return exactId.id;
    const labels = this.#buildChatLabelMap(chats);
    for (const [cid, label] of labels) {
      if (label === reqChat || label.toLowerCase() === reqChat.toLowerCase()) return cid;
    }
    const low = reqChat.toLowerCase();
    const exactNames = chats.filter((c) => String(c.name || '').trim().toLowerCase() === low);
    if (exactNames.length === 1) return exactNames[0].id;
    const partial = chats.filter((c) => String(c.name || '').toLowerCase().includes(low));
    if (partial.length === 1) return partial[0].id;
    if (partial.length > 1) {
      throw makeHttpError(`会话名「${reqChat}」存在多个匹配，请使用带编号的完整名称：${partial.map((c) => labels.get(c.id) || c.id).join('、')}`, 400);
    }
    return reqChat;
  }

  #summarize(chatId: string, msg: ChatContextMessage, currentBotId: string | null = null, previewMax = 240): Record<string, unknown> {
    const full = this.#composeFullText(msg);
    const otherBot = isOtherBotMessage(msg, currentBotId);
    const effMax = otherBot ? Math.min(previewMax, 80) : previewMax;
    const isTruncated = full.length > effMax;
    const preview = isTruncated ? `${full.slice(0, effMax)}…` : full;
    const attachments = this.#formatAttachmentsMeta(msg);
    return {
      ref: this.#refOf(chatId, msg.id),
      time: formatClock(msg.ts),
      sender: redactAndClip(msg.senderName || msg.senderId || (msg.isSelf ? '我' : '成员'), 40),
      ...(msg.isBotReply ? { isBotReply: true } : {}),
      ...(msg.targetBotName ? { targetBot: redactAndClip(msg.targetBotName, 40) } : {}),
      ...(otherBot ? { otherBot: true } : {}),
      ...(msg.isForwarded ? { isForwarded: true } : {}),
      ...(msg.forwarded ? { forwardedCount: msg.forwarded.messages.length } : {}),
      preview,
      ...(isTruncated ? { truncated: true, totalChars: full.length } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  /** 构建按需拉取状态及紧凑提示文本，支持同线程增量去重。 */
  buildPullHintState(chatId: string, opts: PullHintOptions): PullHintState {
    const {
      baseUrl,
      oldestMsgId,
      hasTruncated = false,
      hasOlder = false,
      channelHasHistory = false,
      availableCount = 0,
      availableFiles = 0,
      pullOnly = false,
      botId = null,
      readonly = false,
      allowCrossChat = false,
      triggerText = '',
      externalChats = [],
      prevState = null,
    } = opts;
    if (!baseUrl || readonly) {
      return { hint: '', pullUrl: '', availCount: 0, availFiles: 0, externalSig: '' };
    }
    const activeExternal = allowCrossChat
      ? externalChats.filter((c) => c && c.id && c.id !== chatId && (c.count > 0 || (c.fileCount ?? 0) > 0))
      : [];
    const crossTriggered = Boolean(allowCrossChat && shouldExposeCrossChatInSelf(triggerText, activeExternal));
    const hasPullable = (pullOnly
      ? (availableCount > 0 || hasTruncated || hasOlder || channelHasHistory)
      : (hasTruncated || hasOlder || channelHasHistory)) || crossTriggered;
    if (!hasPullable) {
      return { hint: '', pullUrl: '', availCount: 0, availFiles: 0, externalSig: '' };
    }
    const scope: PullGrantScope = crossTriggered ? 'owner_all' : 'single';
    const grant = this.getGrant(chatId, botId, scope);
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/context/history?grant=${grant}`;
    const labels = this.#buildChatLabelMap(activeExternal);
    const preview = activeExternal.slice(0, 4).map((c) => {
      const label = labels.get(c.id) || redactAndClip(c.name || c.id, 48);
      return `${label}(${c.count}${c.fileCount ? `,${c.fileCount}附件` : ''})`;
    }).join(', ');
    const externalSig = activeExternal.map((c) => `${labels.get(c.id) || c.id}:${c.count}:${c.fileCount || 0}`).join('|');

    if (prevState?.pullUrl && prevState.pullUrl === endpoint) {
      const countsUnchanged = !hasTruncated
        && availableCount === (prevState.availCount ?? 0)
        && availableFiles === (prevState.availFiles ?? 0);
      const extUnchanged = !crossTriggered || externalSig === (prevState.externalSig ?? '');
      if (countsUnchanged && extUnchanged) {
        return { hint: '', pullUrl: endpoint, availCount: availableCount, availFiles: availableFiles, externalSig };
      }
      const deltaParts: string[] = [];
      if (!countsUnchanged) {
        if (availableCount > 0 || availableFiles > 0) {
          const extras: string[] = [`${availableCount}条`];
          if (availableFiles > 0) extras.push(`${availableFiles}附件`);
          if (hasTruncated) extras.push('有截断');
          deltaParts.push(`新消息: ${extras.join(', ')}`);
        } else if (hasTruncated) {
          deltaParts.push('消息有截断');
        }
      }
      if (crossTriggered && externalSig !== (prevState.externalSig ?? '') && preview) {
        deltaParts.push(`外群更新: ${preview}`);
      }
      return {
        hint: deltaParts.join(' | '),
        pullUrl: endpoint,
        availCount: availableCount,
        availFiles: availableFiles,
        externalSig,
      };
    }

    const meta: string[] = [];
    if (availableCount > 0) meta.push(`${availableCount}条`);
    if (availableFiles > 0) meta.push(`${availableFiles}附件`);
    if (hasTruncated) meta.push('有截断');
    if (!pullOnly && hasOlder && oldestMsgId) meta.push(`before=${this.#refOf(chatId, oldestMsgId)}`);
    if (availableCount === 0 && !hasOlder && channelHasHistory) meta.push('有历史');
    const baseHint = meta.length ? `历史: ${endpoint} (${meta.join(', ')})` : `历史: ${endpoint}`;
    const hint = (crossTriggered && preview) ? `${baseHint} | 外群: ${preview}` : baseHint;
    return { hint, pullUrl: endpoint, availCount: availableCount, availFiles: availableFiles, externalSig };
  }

  /** 生成注入 prompt 的单行按需拉取入口指针；非本机可达、协作者只读或无扩展历史时返回空字符串。 */
  formatPullHint(chatId: string, opts: PullHintOptions): string {
    return this.buildPullHintState(chatId, opts).hint;
  }

  /** 处理 `GET /api/context/chats` 请求（仅限主人自聊主协调者 `owner_all` 句柄），列出脱敏且消除重名歧义的外群摘要。 */
  async handleChatsRequest(url: URL, remoteAddress: string | undefined): Promise<Record<string, unknown>> {
    const auth = this.#authenticate(url, remoteAddress);
    if (auth.scope !== 'owner_all') {
      throw makeHttpError('仅主人自聊主协调者可列出跨群会话', 403);
    }
    const sorted = (this.#opts.listChats?.() ?? [])
      .filter((c) => c && c.id && c.id !== auth.chatId && this.#opts.getChatType?.(c.id) !== 'self')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 30);
    const labels = this.#buildChatLabelMap(sorted);
    const raw = sorted.map((c) => ({
      name: labels.get(c.id) || redactAndClip(c.name || c.id, 48),
      type: c.type,
      count: c.count,
      ...(c.fileCount ? { fileCount: c.fileCount } : {}),
      ...(c.updatedAt ? { updatedTime: formatClock(c.updatedAt) } : {}),
    }));
    this.#opts.onTelemetry?.({ chatId: auth.chatId, summary: `mode=chats count=${raw.length}` });
    return {
      ok: true,
      mode: 'chats',
      chats: raw,
    };
  }

  /** 处理 `GET /api/context/history` 请求，返回极简摘要或全文，支持短号 `ref`、`&chat=` 按群名检索。 */
  async handleRequest(url: URL, remoteAddress: string | undefined): Promise<Record<string, unknown>> {
    const auth = this.#authenticate(url, remoteAddress);
    const currentBotId = auth.botId;
    const chatId = this.#resolveTargetChatId(auth, url);
    const crossTag = chatId !== auth.chatId ? ` crossChat=${chatId}` : '';
    const rawMsgRef = String(url.searchParams.get('ref') || url.searchParams.get('msgId') || '').trim();
    if (rawMsgRef) {
      const msgId = this.#resolveMsgRef(chatId, rawMsgRef);
      const msg = await this.#opts.resolveMessage(chatId, msgId);
      if (!msg || !this.#canRead(chatId, msg)) {
        throw makeHttpError(`未找到消息「${rawMsgRef}」或无权限读取`, 404);
      }
      const full = this.#composeFullText(msg);
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const rawLim = Number(url.searchParams.get('limit')) || 4000;
      const limit = Math.max(200, Math.min(12_000, rawLim));
      const chunk = full.slice(offset, offset + limit);
      const nextOffset = (offset + chunk.length) < full.length ? (offset + chunk.length) : null;
      const attachments = this.#formatAttachmentsMeta(msg);
      this.#opts.onTelemetry?.({ chatId, summary: `mode=detail msgId=${msg.id} chars=${chunk.length}${crossTag}` });
      return {
        ok: true,
        mode: 'detail',
        ref: this.#refOf(chatId, msg.id),
        time: formatClock(msg.ts),
        sender: redactAndClip(msg.senderName || msg.senderId || (msg.isSelf ? '我' : '成员'), 40),
        ...(msg.isBotReply ? { isBotReply: true } : {}),
        text: chunk,
        ...(nextOffset !== null ? { hasMore: true, nextOffset, totalChars: full.length } : {}),
        ...(attachments.length ? { attachments } : {}),
      };
    }

    const excludeBots = ['1', 'true'].includes(String(url.searchParams.get('excludeBots') || url.searchParams.get('humansOnly') || '').toLowerCase());
    const onlyFiles = ['1', 'true'].includes(String(url.searchParams.get('onlyFiles') || '').toLowerCase());
    const matchesFilter = (m: ChatContextMessage): boolean => {
      if (excludeBots && isAnyBotExchange(m, currentBotId)) return false;
      if (onlyFiles && collectAllMsgAttachments(m).length === 0) return false;
      return true;
    };

    const query = String(url.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit')) || 20));
    if (query) {
      const rawMatches = this.#opts.searchCached ? this.#opts.searchCached(chatId, query, Math.max(limit * 4, 80)) : [];
      const readable = rawMatches.filter((m) => this.#canRead(chatId, m) && matchesFilter(m)).slice(-limit);
      this.#opts.onTelemetry?.({
        chatId,
        summary: `mode=search hits=${readable.length}${excludeBots ? ' excludeBots=1' : ''}${onlyFiles ? ' onlyFiles=1' : ''}${crossTag}`,
      });
      return {
        ok: true,
        mode: 'search',
        query,
        ...(excludeBots ? { excludeBots: true } : {}),
        ...(onlyFiles ? { onlyFiles: true } : {}),
        messages: readable.map((m) => this.#summarize(chatId, m, currentBotId)),
      };
    }

    const rawBefore = String(url.searchParams.get('before') || '').trim();
    const before = rawBefore ? this.#resolveMsgRef(chatId, rawBefore) : null;
    const fetchLimit = (excludeBots || onlyFiles) ? Math.min(120, Math.max((limit + 1) * 6, 80)) : (limit + 1);
    const rawHist = await this.#opts.getHistory(chatId, { limit: fetchLimit, before });
    const readable = rawHist.filter((m) => this.#canRead(chatId, m) && matchesFilter(m));
    const hasMore = readable.length > limit;
    const page = hasMore ? readable.slice(-limit) : readable;
    const nextBefore = hasMore && page.length ? this.#refOf(chatId, page[0].id) : null;
    this.#opts.onTelemetry?.({
      chatId,
      summary: `mode=history count=${page.length} hasMore=${hasMore}${excludeBots ? ' excludeBots=1' : ''}${onlyFiles ? ' onlyFiles=1' : ''}${crossTag}`,
    });
    return {
      ok: true,
      mode: 'history',
      ...(excludeBots ? { excludeBots: true } : {}),
      ...(onlyFiles ? { onlyFiles: true } : {}),
      messages: page.map((m) => this.#summarize(chatId, m, currentBotId)),
      hasMore,
      ...(nextBefore ? { nextBefore } : {}),
    };
  }

  /** 处理 `GET /api/context/attachment` 请求，支持 `file=`/`ref=` 自动反查，按需下载并自动缩放压缩大图。 */
  async handleAttachmentRequest(
    url: URL,
    remoteAddress: string | undefined,
    res?: http.ServerResponse,
  ): Promise<Record<string, unknown> | undefined> {
    const auth = this.#authenticate(url, remoteAddress);
    const chatId = this.#resolveTargetChatId(auth, url);
    const crossTag = chatId !== auth.chatId ? ` crossChat=${chatId}` : '';
    const rawMsgRef = String(url.searchParams.get('ref') || url.searchParams.get('msgId') || '').trim();
    const rawFile = String(url.searchParams.get('file') || url.searchParams.get('attId') || '').trim();
    if (!rawMsgRef && !rawFile) {
      throw makeHttpError('缺少 file 或 ref/msgId 参数', 400);
    }

    const matchAttachment = (allAtts: InboundAttachment[], spec: string): InboundAttachment | undefined => {
      const low = spec.toLowerCase();
      const baseLow = path.posix.basename(low.replace(/\\/g, '/'));
      return allAtts.find((a) => a.id === spec || a.name === spec)
        ?? allAtts.find((a) => a.name.toLowerCase() === low || path.posix.basename(a.name.toLowerCase().replace(/\\/g, '/')) === baseLow);
    };

    let msg: ChatContextMessage | null = null;
    let att: InboundAttachment | undefined;
    if (rawMsgRef) {
      const msgId = this.#resolveMsgRef(chatId, rawMsgRef);
      msg = await this.#opts.resolveMessage(chatId, msgId);
      if (!msg || !this.#canRead(chatId, msg)) {
        throw makeHttpError(`未找到消息「${rawMsgRef}」或无权限读取`, 404);
      }
      const allAtts = collectAllMsgAttachments(msg);
      if (!allAtts.length) {
        throw makeHttpError(`消息「${rawMsgRef}」不包含附件`, 404);
      }
      if (rawFile) {
        att = matchAttachment(allAtts, rawFile);
        if (!att) throw makeHttpError(`未找到附件「${rawFile}」`, 404);
      } else if (allAtts.length === 1) {
        att = allAtts[0];
      } else {
        throw makeHttpError('该消息包含多个附件，请指定 file 或 attId 参数', 400);
      }
    } else {
      const hist = await this.#opts.getHistory(chatId, { limit: 60 });
      for (let i = hist.length - 1; i >= 0; i -= 1) {
        const candidate = hist[i];
        if (!candidate || !this.#canRead(chatId, candidate)) continue;
        const hit = matchAttachment(collectAllMsgAttachments(candidate), rawFile);
        if (hit) {
          msg = candidate;
          att = hit;
          break;
        }
      }
      if (!msg || !att) {
        throw makeHttpError(`未找到附件「${rawFile}」`, 404);
      }
    }

    if (!this.#opts.downloadAttachment) {
      throw makeHttpError('当前通道不支持按需下载附件', 501);
    }
    const dl = await this.#opts.downloadAttachment(chatId, msg, att);
    const size = dl.size ?? fs.statSync(dl.localPath).size;
    const mime = dl.mime || att.mime || guessMimeFromName(att.name);
    this.#opts.onTelemetry?.({ chatId, summary: `mode=attachment msgId=${msg.id} attId=${att.id} name=${att.name}${crossTag}` });

    const rawParam = url.searchParams.get('raw');
    if ((rawParam === '1' || rawParam === 'true') && res) {
      if (size > 50 * 1024 * 1024) {
        throw makeHttpError('附件超过 50MB 限制', 413);
      }
      const buf = fs.readFileSync(dl.localPath);
      const asciiName = att.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      res.writeHead(200, {
        'content-type': mime,
        'content-length': buf.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-disposition': `attachment; filename="${asciiName}"`,
      });
      res.end(buf);
      return undefined;
    }

    const result: Record<string, unknown> = {
      ok: true,
      mode: 'attachment',
      ref: this.#refOf(chatId, msg.id),
      name: att.name,
      size,
      mime,
      localPath: dl.localPath,
      ...(att.transcript ? { transcript: redactSecrets(att.transcript) } : {}),
    };

    if (isImageAttachment({ name: att.name, mime }) && size <= 30 * 1024 * 1024) {
      const buf = fs.readFileSync(dl.localPath);
      const dims = probeImageDimensions(buf);
      if (dims) {
        result.width = dims.width;
        result.height = dims.height;
      }
      const effImages: ImagesConfig = {
        compress: true,
        maxDimension: 1600,
        maxInline: 2,
        maxPerTurn: 8,
        maxInlineBytes: 1_500_000,
        maxInlinePixels: 2_500_000,
        ...this.#opts.images,
      };
      const plan = computeResizePlan({ width: dims?.width, height: dims?.height, size, config: effImages });
      const noCompress = url.searchParams.get('noCompress') === '1';
      if (plan.shouldCompress && !noCompress) {
        const comp = await (this.#opts.compressImage ?? compressImageFile)(dl.localPath, {
          outputPath: `${dl.localPath}.opt.jpg`,
          maxDim: plan.targetMaxDim,
        }).catch(() => null);
        if (comp) {
          result.localPath = comp.outputPath;
          result.originalLocalPath = dl.localPath;
          result.compressed = true;
          result.originalSize = size;
          if (dims) {
            result.originalWidth = dims.width;
            result.originalHeight = dims.height;
          }
          result.size = comp.size;
          result.mime = comp.mime;
          if (comp.width && comp.height) {
            result.width = comp.width;
            result.height = comp.height;
          }
          result.hint = '已本地缩放压缩以节省视觉上下文，优先读取 localPath；如需未压缩原图请用 originalLocalPath 或 ?raw=1';
        }
      }
      if (!result.compressed && (plan.oversizeBytes || plan.oversizePixels)) {
        result.sizeWarning = '超高分辨率或超长图片，直接读取原图会消耗大量视觉上下文，建议按需裁剪后读取';
      }
    }

    if (isTextLikeAttachment(att.name, mime) && size <= 512 * 1024) {
      const buf = fs.readFileSync(dl.localPath);
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      if (!sample.includes(0)) {
        const full = redactSecrets(buf.toString('utf8'));
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        const rawLim = Number(url.searchParams.get('limit')) || 4000;
        const limit = Math.max(200, Math.min(12_000, rawLim));
        const chunk = full.slice(offset, offset + limit);
        const nextOffset = (offset + chunk.length) < full.length ? (offset + chunk.length) : null;
        result.text = chunk;
        result.totalChars = full.length;
        result.offset = offset;
        result.hasMore = nextOffset !== null;
        result.nextOffset = nextOffset;
      }
    }
    return result;
  }
}
