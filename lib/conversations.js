// WhatsApp Conversations: one record per customer phone, last 200 messages.
// Records incoming (incl. no-AWB pending), auto greeting/noted/ask-AWB and
// agent replies. Conversation storage is capped; ticket history is untouched.
import { list, get, insert, update, removeMany, addAudit } from './db.js';
import { sendWhatsAppText } from './whatsapp.js';
import { sendWhatsAppMedia } from './whatsapp-send-media.js';
import {
  validateWhatsAppSendFile, validateWhatsAppCaption,
} from './whatsapp-media-allowlist.js';
import { evaluateEmailAwbFilter } from './email-filter.js';
import { suggestClientTags, clientOptionsFromMaster, normalizeClientName,
  MASTER_ACCESS_TAG, normalizeClientTags, clientTagsFromRecord,
  primaryClientTag } from './whatsapp-ai-core.js';
import { isProactiveTicket, ticketQueueSection } from './ticket-sections.js';
import { outgoingSenderLabel } from './sender-label.js';

export const CONVERSATION_MESSAGE_CAP = 200;
export const normalizePhone = (v) => String(v || '').replace(/\D/g, '');
const iso = (v, fallback = Date.now()) => {
  if (!v) return new Date(fallback).toISOString();
  const n = Number(v);
  if (Number.isFinite(n) && n > 0 && String(v).trim().length >= 10) {
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? new Date(fallback).toISOString() : d.toISOString();
};
const sortMsgs = (msgs) => [...(msgs || [])].sort((a, b) =>
  String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
export function capConversationMessages(messages, cap = CONVERSATION_MESSAGE_CAP) {
  return sortMsgs(messages).slice(-cap);
}
function messageKey(m) {
  if (m.id) return 'id:' + m.id;
  return ['x', m.direction, m.at, m.text, m.ticketId || ''].join('|');
}
export function mergeConversationMessages(existing, incoming, cap = CONVERSATION_MESSAGE_CAP) {
  const byKey = new Map();
  for (const m of [...(existing || []), ...(incoming || [])]) {
    const key = messageKey(m);
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...prev, ...m, at: prev.at || m.at,
      ticketId: m.ticketId || prev.ticketId || '',
      status: m.status || prev.status || '',
      agentName: m.agentName || prev.agentName || '',
      senderName: m.senderName || prev.senderName || '',
      senderLabel: m.senderLabel || prev.senderLabel || '',
      media: m.media?.mediaId ? m.media : (prev.media || m.media || null),
      awbs: [...new Set([...(prev.awbs || []), ...(m.awbs || [])])] } : m);
  }
  return capConversationMessages([...byKey.values()], cap);
}
export function conversationMessagePreview(m) {
  if (!m) return '';
  const caption = String(m.media?.caption || '').trim();
  const text = String(m.text || '').trim();
  const usefulText = text && !/^\[(image|document|video|audio|sticker|media) message\]$/i.test(text) ? text : '';
  const label = { image: 'Photo', sticker: 'Sticker', document: 'Document',
    video: 'Video', audio: 'Audio' }[m.media?.type || m.type];
  if (label) {
    const detail = m.media?.filename || caption || usefulText;
    return (label + (detail ? ': ' + detail : '')).slice(0, 140);
  }
  return usefulText.slice(0, 140);
}
function summarize(conv) {
  const messages = capConversationMessages(conv.messages || []);
  const last = messages[messages.length - 1] || null;
  const lastIn = [...messages].reverse().find(m => m.direction === 'in') || null;
  // Multi-tag migration on every save/read summary: old single clientTag
  // becomes clientTags=[clientTag]; clientTag is rewritten as the primary
  // tag (first non-Master, else Master Access) for legacy consumers.
  const clientTags = clientTagsFromRecord(conv);
  return { ...conv, messages, clientTags, clientTag: primaryClientTag(clientTags),
    lastMessageAt: last?.at || (conv.historyClearedAt && !messages.length ? '' : conv.lastMessageAt || ''),
    lastMessagePreview: conversationMessagePreview(last),
    lastMessageDirection: last?.direction || '',
    lastMessageStatus: last?.status || '',
    lastMessageSource: last?.source || '',
    lastMessageSenderLabel: last ? outgoingSenderLabel(last) : '',
    lastIncomingAt: lastIn?.at || conv.lastIncomingAt || '',
    awbs: [...new Set([...(conv.awbs || []), ...messages.flatMap(m => m.awbs || [])])],
    updatedAt: new Date().toISOString() };
}
async function saveConversation(conv, isNew) {
  const clean = summarize(conv);
  if (isNew) {
    try { await insert('whatsapp_conversations', clean); return clean; }
    catch {
      const existing = await get('whatsapp_conversations', clean.id);
      if (!existing) throw new Error('Conversation save failed');
      const merged = summarize({ ...existing, name: clean.name || existing.name,
        messages: mergeConversationMessages(existing.messages, clean.messages),
        unreadCount: Math.max(existing.unreadCount || 0, clean.unreadCount || 0) });
      return update('whatsapp_conversations', clean.id, merged);
    }
  }
  return update('whatsapp_conversations', clean.id, clean);
}

export async function clearConversationHistory(phone, user) {
  if (!user || !['admin','manager'].includes(user.role)) {
    const e = new Error('Only Admin/Manager can delete chat history'); e.status = 403; throw e;
  }
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) { const e = new Error('Phone required'); e.status = 400; throw e; }
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  const clearedAt = new Date().toISOString();
  const messageCount = (conv.messages || []).length;
  // Clear ONLY chat history. Preserve the conversation record, client tag,
  // suggested tags/AWBs, AI pause/takeover, greeting state and processed
  // message IDs. Tickets, AWB Master, AI usage and audit are untouched.
  const saved = await saveConversation({ ...conv,
    messages: [], unreadCount: 0, lastMessageAt: '', lastMessagePreview: '',
    pendingAiClarification: null, historyClearedAt: clearedAt,
    historyClearedBy: user.email || user.name || user.role,
  }, false);
  const preservedTags = clientTagsFromRecord(conv);
  await addAudit(user, 'whatsapp-chat-history-deleted', '',
    `${conv.name || 'WhatsApp Customer'} (${cleanPhone}) chat history deleted by ` +
    `${user.email || user.name || user.role}; ${messageCount} messages cleared; ` +
    `client tags ${preservedTags.join(', ') || '(none)'} preserved; tickets/AWB Master/AI usage preserved`);
  return { deleted: true, cleared: true, phone: cleanPhone,
    name: conv.name || 'WhatsApp Customer',
    clientTags: preservedTags, clientTag: primaryClientTag(preservedTags),
    messageCount, clearedAt, conversation: await enrichConversation(saved) };
}
// Backwards-compatible name for the API/tests; semantics are history-only.
export const deleteConversation = clearConversationHistory;

export async function recordConversationMessage({ phone, name = '', direction, text, type = 'text',
  at, messageId = '', status = '', ticketId = '', awbs, source = '', from = '', to = '',
  agentName = '', senderName = '', senderLabel = '',
  countUnread = direction === 'in', media = null }) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) return null;
  const when = iso(at);
  const cleanMedia = media?.mediaId || media?.filename || media?.caption ? {
    mediaId: String(media.mediaId || ''), type: media.type || type || 'document',
    mimeType: String(media.mimeType || ''), filename: String(media.filename || ''),
    caption: String(media.caption || ''), sha256: String(media.sha256 || ''),
    ...(media.size ? { size: Number(media.size) || 0 } : {}),
    ...(media.animated !== undefined ? { animated: Boolean(media.animated) } : {}),
  } : null;
  const display = String(text || '').trim() || cleanMedia?.caption ||
    (cleanMedia ? '' : `[${type || 'media'} message]`);
  const msg = {
    id: String(messageId || ''),
    direction: direction === 'out' ? 'out' : 'in',
    from: from || (direction === 'out' ? 'FR U Logistics' : cleanPhone),
    to: to || (direction === 'out' ? cleanPhone : 'FR U Logistics'),
    text: display, type: type || 'text', at: when,
    status: status || (direction === 'out' ? 'sent' : ''),
    ticketId: ticketId || '',
    awbs: awbs?.length ? [...new Set(awbs.map(a => String(a).toUpperCase()))]
      : evaluateEmailAwbFilter('', display).awbs,
    source: source || (direction === 'out' ? 'agent' : 'customer'),
    ...(direction === 'out' ? {
      agentName: agentName || senderName || '',
      senderName: senderName || agentName || '',
      senderLabel: senderLabel || outgoingSenderLabel({
        direction: 'out', source: source || 'agent',
        agentName: agentName || senderName, senderName: senderName || agentName }),
    } : {}),
    ...(cleanMedia ? { media: cleanMedia } : {}),
  };
  const existing = await get('whatsapp_conversations', cleanPhone);
  const duplicate = Boolean(msg.id && (existing?.messages || []).some(m => m.id === msg.id));
  const conv = {
    ...(existing || {}), id: cleanPhone, phone: cleanPhone,
    name: (name && name !== 'WhatsApp Customer') ? name : (existing?.name || name || 'WhatsApp Customer'),
    unreadCount: (existing?.unreadCount || 0) + (!duplicate && countUnread ? 1 : 0),
    createdAt: existing?.createdAt || when,
    messages: mergeConversationMessages(existing?.messages || [], [msg]),
  };
  const saved = await saveConversation(conv, !existing);
  return { conversation: saved, message: msg, duplicate };
}

export async function attachConversationTicket(phone, messageIds, ticketId) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone || !ticketId) return null;
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) return null;
  const ids = new Set((messageIds || []).filter(Boolean));
  if (!ids.size) return conv;
  const messages = (conv.messages || []).map(m => ids.has(m.id) ? { ...m, ticketId } : m);
  return saveConversation({ ...conv, messages }, false);
}

const DELIVERY_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
export async function updateConversationDelivery(statuses) {
  let updated = 0;
  const convs = await list('whatsapp_conversations');
  for (const st of statuses || []) {
    if (!st.id) continue;
    const conv = convs.find(c => (c.messages || []).some(m => m.id === st.id));
    if (!conv) continue;
    let changed = false;
    const messages = (conv.messages || []).map(m => {
      if (m.id !== st.id) return m;
      const cur = DELIVERY_RANK[m.status] || 0;
      if (cur && DELIVERY_RANK[st.status] < cur &&
          !(st.status === 'failed' && m.status !== 'read')) return m;
      if (m.status === st.status) return m;
      changed = true;
      return { ...m, status: st.status, statusAt: st.at,
        ...(st.error ? { error: st.error } : {}) };
    });
    if (changed) {
      const saved = await saveConversation({ ...conv, messages }, false);
      const idx = convs.findIndex(c => c.id === conv.id);
      if (idx >= 0) convs[idx] = saved;
      updated++;
    }
  }
  return updated;
}

// ---- Backfill from existing WhatsApp tickets + whatsapp_days ----
function backfillMessagesForTicket(t) {
  const out = [];
  const phone = normalizePhone(t.phone);
  if (!phone) return out;
  for (const m of t.messages || []) {
    const isOut = ['system-auto', 'agent', 'support', 'system'].includes(m.from) && m.from !== 'customer';
    if (m.from === 'system') continue; // internal proactive text, not WhatsApp
    out.push({ phone, name: t.client, direction: isOut ? 'out' : 'in',
      text: m.text, type: m.messageType || 'text', at: m.at,
      messageId: m.messageId || '', ticketId: t.id, media: m.media || null,
      status: isOut ? 'sent' : '',
      source: m.from === 'siya-ai' ? 'ai' : m.from === 'system-auto' ? 'auto'
        : isOut ? 'agent' : 'customer',
      agentName: m.agentName || m.senderName || '',
      senderName: m.senderName || m.agentName || '',
      senderLabel: m.senderLabel || '',
      awbs: m.awbs?.length ? m.awbs : undefined });
  }
  if (t.sentMessage) {
    const replyHist = [...(t.history || [])].reverse()
      .find(h => ['reply-sent', 'ask-awb-sent'].includes(h.action));
    const already = out.some(m => m.direction === 'out' && m.text === t.sentMessage);
    if (!already) out.push({ phone, name: t.client, direction: 'out', text: t.sentMessage,
      at: replyHist?.at || t.updatedAt || t.createdAt,
      messageId: t.outgoingMessageId || '', ticketId: t.id,
      status: t.deliveryStatus || 'sent',
      source: replyHist?.action === 'ask-awb-sent' ? 'ask_awb' : 'agent',
      agentName: '', senderName: '', senderLabel: 'Agent',
      awbs: [...(t.awbs || []), ...(t.awb && t.awb !== 'AWB pending' ? [t.awb] : [])] });
  }
  return out;
}
export async function backfillWhatsAppConversations() {
  const [tickets, days] = await Promise.all([list('tickets'), list('whatsapp_days')]);
  const pending = [];
  for (const t of tickets.filter(t => t.channel === 'WhatsApp' && !isProactiveTicket(t))) pending.push(...backfillMessagesForTicket(t));
  for (const d of days) {
    for (const m of d.pendingMessages || []) pending.push({ phone: d.phone, name: d.name,
      direction: 'in', text: m.text, type: m.messageType || 'text', at: m.at,
      messageId: m.messageId || '', source: 'customer', media: m.media || null });
    for (const r of d.autoReplies || []) pending.push({ phone: d.phone, name: d.name,
      direction: 'out', text: r.text, at: r.at, messageId: r.outgoingMessageId || '',
      ticketId: r.ticketId || '', status: r.status === 'failed' ? 'failed' : 'sent',
      source: 'auto', senderLabel: 'Auto reply' });
  }
  // Group first so each conversation is written once, capped at 200.
  const byPhone = new Map();
  for (const p of pending) {
    const phone = normalizePhone(p.phone);
    if (!phone) continue;
    if (!byPhone.has(phone)) byPhone.set(phone, []);
    byPhone.get(phone).push(p);
  }
  let clients = 0, messages = 0;
  for (const [phone, items] of byPhone) {
    const existing = await get('whatsapp_conversations', phone);
    const msgs = items.map(p => ({
      id: String(p.messageId || ''), direction: p.direction,
      from: p.direction === 'out' ? 'FR U Logistics' : phone,
      to: p.direction === 'out' ? phone : 'FR U Logistics',
      text: String(p.text || '').trim() || p.media?.caption ||
        (p.media ? '' : '[media message]'),
      ...(p.media ? { media: p.media } : {}),
      type: p.type || 'text', at: iso(p.at), status: p.status || (p.direction === 'out' ? 'sent' : ''),
      ticketId: p.ticketId || '',
      awbs: [...new Set((p.awbs || evaluateEmailAwbFilter('', p.text || '').awbs)
        .map(a => String(a).toUpperCase()).filter(a => a && a !== 'AWB PENDING'))],
      source: p.source || (p.direction === 'out' ? 'agent' : 'customer'),
      ...(p.direction === 'out' ? {
        agentName: p.agentName || p.senderName || '',
        senderName: p.senderName || p.agentName || '',
        senderLabel: p.senderLabel || outgoingSenderLabel(p),
      } : {}),
    }));
    const visibleMsgs = existing?.historyClearedAt
      ? msgs.filter(m => new Date(m.at).getTime() > new Date(existing.historyClearedAt).getTime())
      : msgs;
    const merged = mergeConversationMessages(existing?.messages || [], visibleMsgs);
    await saveConversation({ ...(existing || {}), id: phone, phone,
      name: existing?.name || items.find(i => i.name && i.name !== 'WhatsApp Customer')?.name ||
        items[0]?.name || 'WhatsApp Customer',
      unreadCount: existing?.unreadCount || 0,
      createdAt: existing?.createdAt || merged[0]?.at || new Date().toISOString(),
      messages: merged }, !existing);
    clients++; messages += visibleMsgs.length;
  }
  return { clients, messages };
}

let backfillDone = false;
export async function ensureConversationBackfill() {
  if (backfillDone) return null;
  backfillDone = true;
  try { return await backfillWhatsAppConversations(); }
  catch { backfillDone = false; return null; }
}

export async function findConversationMedia(phone, { messageId = '', mediaId = '' } = {}) {
  await ensureConversationBackfill();
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone || (!messageId && !mediaId)) return null;
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) return null;
  const message = (conv.messages || []).find(m => m.media?.mediaId &&
    ((messageId && m.id === messageId) || (mediaId && m.media.mediaId === mediaId)));
  return message ? { conversation: summarize(conv), message, media: message.media } : null;
}


export async function updateConversationFields(phone, patch = {}) {
  const cleanPhone = normalizePhone(phone);
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) return null;
  return saveConversation({ ...conv, ...patch }, false);
}
export function conversationAiState(conv) {
  // Human and Siya AI can both send in the same conversation. AI pauses
  // only when a user explicitly clicks Pause AI / Take over, which stores
  // aiEnabled=false. Legacy aiPausedUntil values from the old manual-reply
  // auto-pause are intentionally ignored so those chats become active again.
  const paused = conv?.aiEnabled === false;
  return { aiEnabled: !paused, paused,
    aiPausedUntil: '', aiPausedBy: paused ? (conv?.aiPausedBy || '') : '',
    aiPausedReason: paused ? (conv?.aiPausedReason || 'human_takeover') : '' };
}
export async function setConversationAiEnabled(phone, enabled, user) {
  if (!user) { const e = new Error('Login required'); e.status = 401; throw e; }
  const conv = await updateConversationFields(phone, enabled
    ? { aiEnabled: true, aiPausedUntil: '', aiPausedBy: '', aiPausedReason: '' }
    : { aiEnabled: false, aiPausedUntil: '', aiPausedBy: user.email || '', aiPausedReason: 'human_takeover' });
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  await addAudit(user, enabled ? 'whatsapp-ai-resumed' : 'whatsapp-ai-takeover', '', normalizePhone(phone));
  return enrichConversation(conv);
}
export async function setConversationClientTags(phone, clientTags, user) {
  if (!user || !['admin','manager'].includes(user.role)) {
    const e = new Error('Only Admin/Manager can tag a client'); e.status = 403; throw e;
  }
  const cleanPhone = normalizePhone(phone);
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  const wanted = normalizeClientTags(clientTags);
  const options = clientOptionsFromMaster(await list('awb_master'));
  const canonicalTags = [];
  for (const tag of wanted) {
    if (normalizeClientName(tag) === normalizeClientName(MASTER_ACCESS_TAG)) {
      canonicalTags.push(MASTER_ACCESS_TAG);
      continue;
    }
    const canonical = options.find(o =>
      normalizeClientName(o) === normalizeClientName(tag)) || '';
    if (!canonical) {
      const e = new Error('Client tags must come from AWB Master client list or Master Access');
      e.status = 400; throw e;
    }
    canonicalTags.push(canonical);
  }
  const tags = normalizeClientTags(canonicalTags);
  const primary = primaryClientTag(tags);
  const now = new Date().toISOString();
  const saved = await saveConversation({ ...conv, clientTags: tags, clientTag: primary,
    clientTaggedBy: tags.length ? (user.email || '') : '',
    clientTaggedAt: tags.length ? now : '' }, false);
  // All tags visible on this customer's open tickets too (clientTags array
  // plus legacy primary clientTag).
  const tickets = await list('tickets');
  for (const t of tickets.filter(t => !t.deletedAt && !isProactiveTicket(t) && t.channel === 'WhatsApp' &&
      normalizePhone(t.phone) === cleanPhone && t.status !== 'Closed')) {
    const ticketTags = [...new Set([...(t.tags || []).filter(x => !String(x).startsWith('Client: ')),
      ...tags.map(tag => 'Client: ' + tag)])];
    await update('tickets', t.id, { clientTags: tags, clientTag: primary,
      tags: ticketTags, updatedAt: now,
      history: [...(t.history || []), { at: now, actor: user.email || 'manager',
        action: tags.length ? 'client-tagged' : 'client-tag-removed',
        details: tags.join(', ') || 'Tags removed' }] });
  }
  await addAudit(user, tags.length ? 'whatsapp-client-tagged' : 'whatsapp-client-tag-removed', '',
    `${cleanPhone} -> ${tags.join(', ') || '(none)'}`);
  return enrichConversation(saved);
}
// Back-compat single-tag entry point (string or array).
export async function setConversationClientTag(phone, clientTag, user) {
  return setConversationClientTags(phone,
    Array.isArray(clientTag) ? clientTag : (clientTag ? [clientTag] : []), user);
}
async function enrichConversation(conv, { masterRows = null, tickets = null } = {}) {
  if (!conv) return null;
  const [rows, allTickets] = await Promise.all([
    masterRows || list('awb_master'), tickets || list('tickets')]);
  const phone = normalizePhone(conv.phone);
  const ownTickets = allTickets.filter(t => !t.deletedAt && !isProactiveTicket(t) && t.channel === 'WhatsApp' &&
    normalizePhone(t.phone) === phone)
    .sort((a,b)=>String(b.updatedAt||b.createdAt).localeCompare(String(a.updatedAt||a.createdAt)));
  const awbs = [...new Set([...(conv.awbs || []),
    ...(conv.messages || []).flatMap(m => m.awbs || []),
    ...ownTickets.flatMap(t => [t.awb, ...(t.awbs || [])])])]
    .filter(a => a && a !== 'AWB pending');
  const suggestedTags = suggestClientTags(awbs, rows);
  const clientTags = clientTagsFromRecord(conv);
  return { ...summarize(conv), awbs, suggestedTags,
    // Master Access is always selectable (complaint gate bypass), ahead of
    // the AWB Master client list. Suggestions carry counts and are never
    // auto-assigned; only Save tags (Admin/Manager) writes clientTags.
    clientOptions: [MASTER_ACCESS_TAG, ...clientOptionsFromMaster(rows)],
    masterAccessTag: MASTER_ACCESS_TAG,
    clientTags, clientTag: primaryClientTag(clientTags),
    ...conversationAiState(conv),
    ticketLinks: ownTickets.slice(0, 20).map(t => {
      const ticketClientTags = clientTagsFromRecord(t).length
        ? clientTagsFromRecord(t) : clientTags;
      return { id: t.id, awb: t.awb,
        status: t.status, category: t.category, queueSection: ticketQueueSection(t),
        clientTags: ticketClientTags,
        clientTag: primaryClientTag(ticketClientTags),
        aiResolvedBySiya: Boolean(t.aiResolvedBySiya), tags: t.tags || [] };
    }) };
}

export async function listConversations({ q = '' } = {}) {
  await ensureConversationBackfill();
  const query = String(q || '').trim().toLowerCase();
  const [convs, masterRows, tickets] = await Promise.all([
    list('whatsapp_conversations'), list('awb_master'), list('tickets')]);
  const enriched = [];
  for (const c of convs) enriched.push(await enrichConversation(c, { masterRows, tickets }));
  const rows = enriched
    .filter(c => !query || JSON.stringify([c.name, c.phone, c.clientTag, c.clientTags, c.awbs,
      (c.messages || []).flatMap(m => [m.text, m.media?.filename, m.media?.caption, m.media?.type])]).toLowerCase().includes(query))
    .sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
  return rows;
}
export async function getConversation(phone, { markRead = false } = {}) {
  await ensureConversationBackfill();
  const cleanPhone = normalizePhone(phone);
  let conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) return null;
  if (markRead && conv.unreadCount) {
    conv = await saveConversation({ ...conv, unreadCount: 0 }, false);
  }
  return enrichConversation(conv);
}
export function conversationReplyWindow(conv, now = Date.now()) {
  const lastIn = conv?.lastIncomingAt ||
    [...(conv?.messages || [])].reverse().find(m => m.direction === 'in')?.at || '';
  const expiresAt = lastIn ? new Date(new Date(lastIn).getTime() + 24 * 3600 * 1000).toISOString() : '';
  return { lastIncomingAt: lastIn, expiresAt,
    open: Boolean(lastIn && new Date(expiresAt).getTime() > now) };
}

export async function sendConversationReply({ phone, message, user, sender, now = Date.now() }) {
  const cleanPhone = normalizePhone(phone);
  const text = String(message || '').trim();
  if (!cleanPhone) { const e = new Error('Phone required'); e.status = 400; throw e; }
  if (!text) { const e = new Error('Message required'); e.status = 400; throw e; }
  const conv = await getConversation(cleanPhone);
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  const window = conversationReplyWindow(conv, now);
  if (!window.open) {
    const e = new Error('24-hour WhatsApp reply window is closed. An approved template message is required.');
    e.status = 409; e.code = 'template_required'; throw e;
  }
  const send = sender || (({ to, message: m }) => sendWhatsAppText({ to, message: m }));
  const sent = await send({ to: cleanPhone, message: text });
  const at = new Date(now).toISOString();
  // Append to latest open WhatsApp ticket for this phone, without status change.
  const tickets = await list('tickets');
  const openTickets = tickets.filter(t => !t.deletedAt && !t.ignoredAt && !isProactiveTicket(t) && t.channel === 'WhatsApp' &&
      normalizePhone(t.phone) === cleanPhone && t.status !== 'Closed')
    .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
  const ticket = openTickets[0] || null;
  if (ticket) {
    const t = ticket;
    const ticketAwbs = [...new Set([t.awb, ...(t.awbs || [])]
      .filter(a => a && a !== 'AWB pending').map(a => String(a).toUpperCase()))];
    const entry = { from: 'agent', agentName: user?.name || 'Agent',
      senderName: user?.name || 'Agent',
      senderLabel: outgoingSenderLabel({ direction:'out', source:'agent', agentName:user?.name }), text, at,
      messageId: sent?.outgoingMessageId || '', ticketId: t.id,
      awb: ticketAwbs[0] || '', awbs: ticketAwbs, deliveryStatus: 'sent' };
    await update('tickets', t.id, {
      sentMessage: text, deliveryStatus: 'sent', deliveryStatusAt: at,
      ...(sent?.outgoingMessageId ? { outgoingMessageId: sent.outgoingMessageId } : {}),
      updatedAt: at,
      messages: [...(t.messages || []), entry],
      conversationLog: [...(t.conversationLog || t.messages || []), entry],
      history: [...(t.history || []), { at, actor: user?.email || 'agent',
        action: 'conversation-reply-sent', details: text.slice(0, 120) }],
    });
  }
  // Manual human replies do not pause Siya AI. Both can send in this chat;
  // only the explicit Pause AI / Take over action changes AI state.
  const recorded = await recordConversationMessage({ phone: cleanPhone, name: conv.name,
    direction: 'out', text, at, messageId: sent?.outgoingMessageId || '',
    status: 'sent', ticketId: ticket?.id || '', source: 'agent', countUnread: false,
    agentName: user?.name || 'Agent', senderName: user?.name || 'Agent',
    awbs: ticket ? [ticket.awb, ...(ticket.awbs || [])].filter(a => a && a !== 'AWB pending') : [] });
  await addAudit(user || 'agent', 'conversation-reply-sent', ticket?.id || '',
    `Agent: ${user?.name || 'Agent'} (${user?.email || 'unknown'}) sent WhatsApp reply to ${cleanPhone}: ${text.slice(0, 120)}`);
  return { conversation: recorded.conversation, ticketId: ticket?.id || '',
    outgoingMessageId: sent?.outgoingMessageId || '', mode: sent?.mode || 'meta-whatsapp-sent' };
}

async function latestOpenWhatsAppTicket(cleanPhone) {
  const tickets = await list('tickets');
  return tickets.filter(t => !t.deletedAt && !t.ignoredAt && !isProactiveTicket(t) &&
      t.channel === 'WhatsApp' && normalizePhone(t.phone) === cleanPhone &&
      t.status !== 'Closed')
    .sort((a, b) => String(b.updatedAt || b.createdAt)
      .localeCompare(String(a.updatedAt || a.createdAt)))[0] || null;
}
function ticketAwbsFor(ticket) {
  return [...new Set([ticket?.awb, ...(ticket?.awbs || [])]
    .filter(a => a && a !== 'AWB pending').map(a => String(a).toUpperCase()))];
}
async function appendManualEntriesToTicket(ticket, entries, {
  sentMessage, outgoingMessageId = '', at, user, historyAction, historyDetails,
} = {}) {
  if (!ticket || !entries.length) return;
  await update('tickets', ticket.id, {
    sentMessage,
    deliveryStatus: 'sent',
    deliveryStatusAt: at,
    ...(outgoingMessageId ? { outgoingMessageId } : {}),
    updatedAt: at,
    messages: [...(ticket.messages || []), ...entries],
    conversationLog: [...(ticket.conversationLog || ticket.messages || []), ...entries],
    history: [...(ticket.history || []), { at, actor: user?.email || 'agent',
      action: historyAction, details: historyDetails }],
  });
}

export async function sendConversationMedia({ phone, file, caption = '', user,
  mediaSender, textSender, now = Date.now() } = {}) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) { const e = new Error('Phone required'); e.status = 400; throw e; }
  // Validate before any Meta call so bad type/size/caption never uploads.
  const fileMeta = validateWhatsAppSendFile(file);
  const cleanCaption = validateWhatsAppCaption(caption);
  const conv = await getConversation(cleanPhone);
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  const window = conversationReplyWindow(conv, now);
  if (!window.open) {
    const e = new Error('24-hour WhatsApp reply window is closed. An approved template message is required.');
    e.status = 409; e.code = 'template_required'; throw e;
  }

  const sendMedia = mediaSender ||
    (({ to, file: f, caption: c }) => sendWhatsAppMedia({ to, file: f, caption: c }));
  const sent = await sendMedia({ to: cleanPhone, file, caption: cleanCaption });
  const at = new Date(now).toISOString();
  const media = {
    mediaId: sent.mediaId || '',
    type: sent.type || fileMeta.type,
    mimeType: sent.mimeType || fileMeta.mimeType,
    filename: sent.filename || fileMeta.filename,
    caption: sent.captionApplied ? (sent.caption || cleanCaption) : '',
    size: sent.size || fileMeta.size,
  };
  const mediaText = media.caption || `[${media.type} message]`;
  const ticket = await latestOpenWhatsAppTicket(cleanPhone);
  const ticketAwbs = ticketAwbsFor(ticket);
  const entries = [{
    from: 'agent', agentName: user?.name || 'Agent', senderName: user?.name || 'Agent',
    senderLabel: outgoingSenderLabel({ direction:'out', source:'agent', agentName:user?.name }), text: mediaText,
    messageType: media.type, media, at,
    messageId: sent.outgoingMessageId || '', ticketId: ticket?.id || '',
    awb: ticketAwbs[0] || '', awbs: ticketAwbs, deliveryStatus: 'sent',
  }];

  // Audio does not support WhatsApp captions. Send typed text separately
  // after the audio so the customer's view and dashboard history stay clear.
  let separateText = null;
  if (cleanCaption && !fileMeta.captionSupported) {
    const sendText = textSender ||
      (({ to, message }) => sendWhatsAppText({ to, message }));
    separateText = await sendText({ to: cleanPhone, message: cleanCaption });
    entries.push({
      from: 'agent', agentName: user?.name || 'Agent', senderName: user?.name || 'Agent',
      senderLabel: outgoingSenderLabel({ direction:'out', source:'agent', agentName:user?.name }), text: cleanCaption, at,
      messageId: separateText.outgoingMessageId || '', ticketId: ticket?.id || '',
      awb: ticketAwbs[0] || '', awbs: ticketAwbs, deliveryStatus: 'sent',
    });
  }

  await appendManualEntriesToTicket(ticket, entries, {
    sentMessage: separateText ? cleanCaption : mediaText,
    outgoingMessageId: separateText?.outgoingMessageId || sent.outgoingMessageId || '',
    at, user,
    historyAction: 'conversation-media-sent',
    historyDetails: `${media.type} ${media.filename} (${media.size} bytes)` +
      (media.caption ? ` · caption: ${media.caption.slice(0, 80)}` : ''),
  });

  // Human file sending does not pause Siya AI.
  await recordConversationMessage({ phone: cleanPhone, name: conv.name,
    direction: 'out', text: mediaText, type: media.type, media, at,
    messageId: sent.outgoingMessageId || '', status: 'sent',
    ticketId: ticket?.id || '', source: 'agent', countUnread: false,
    agentName: user?.name || 'Agent', senderName: user?.name || 'Agent',
    awbs: ticketAwbs });
  if (separateText) {
    await recordConversationMessage({ phone: cleanPhone, name: conv.name,
      direction: 'out', text: cleanCaption, at,
      messageId: separateText.outgoingMessageId || '', status: 'sent',
      ticketId: ticket?.id || '', source: 'agent', countUnread: false,
      agentName: user?.name || 'Agent', senderName: user?.name || 'Agent',
      awbs: ticketAwbs });
  }
  await addAudit(user || 'agent', 'conversation-media-sent', ticket?.id || '',
    `Agent: ${user?.name || 'Agent'} (${user?.email || 'unknown'}) sent WhatsApp ${media.type} to ${cleanPhone}: ${media.filename} (${media.size} bytes)`);
  return {
    conversation: await getConversation(cleanPhone),
    ticketId: ticket?.id || '',
    outgoingMessageId: sent.outgoingMessageId || '',
    mediaId: media.mediaId,
    media,
    separateTextMessageId: separateText?.outgoingMessageId || '',
    mode: sent.mode || 'meta-whatsapp-media-sent',
  };
}
