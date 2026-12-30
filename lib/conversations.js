// WhatsApp Conversations: one record per customer phone, last 30 messages.
// Records incoming (incl. no-AWB pending), auto greeting/noted/ask-AWB and
// agent replies. Conversation storage is capped; ticket history is untouched.
import { list, get, insert, update, removeMany, addAudit } from './db.js';
import { sendWhatsAppText } from './whatsapp.js';
import { evaluateEmailAwbFilter } from './email-filter.js';
import { suggestClientTags, clientOptionsFromMaster, normalizeClientName } from './whatsapp-ai-core.js';
import { isProactiveTicket } from './ticket-sections.js';

export const CONVERSATION_MESSAGE_CAP = 30;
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
  return { ...conv, messages,
    lastMessageAt: last?.at || (conv.historyClearedAt && !messages.length ? '' : conv.lastMessageAt || ''),
    lastMessagePreview: conversationMessagePreview(last),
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
  await addAudit(user, 'whatsapp-chat-history-deleted', '',
    `${conv.name || 'WhatsApp Customer'} (${cleanPhone}) chat history deleted by ` +
    `${user.email || user.name || user.role}; ${messageCount} messages cleared; ` +
    `client tag ${conv.clientTag || '(none)'} preserved; tickets/AWB Master/AI usage preserved`);
  return { deleted: true, cleared: true, phone: cleanPhone,
    name: conv.name || 'WhatsApp Customer', clientTag: conv.clientTag || '',
    messageCount, clearedAt, conversation: await enrichConversation(saved) };
}
// Backwards-compatible name for the API/tests; semantics are history-only.
export const deleteConversation = clearConversationHistory;

export async function recordConversationMessage({ phone, name = '', direction, text, type = 'text',
  at, messageId = '', status = '', ticketId = '', awbs, source = '', from = '', to = '',
  countUnread = direction === 'in', media = null }) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) return null;
  const when = iso(at);
  const cleanMedia = media?.mediaId || media?.filename || media?.caption ? {
    mediaId: String(media.mediaId || ''), type: media.type || type || 'document',
    mimeType: String(media.mimeType || ''), filename: String(media.filename || ''),
    caption: String(media.caption || ''), sha256: String(media.sha256 || ''),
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
      source: m.from === 'system-auto' ? 'auto' : isOut ? 'agent' : 'customer',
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
      source: 'auto' });
  }
  // Group first so each conversation is written once, capped at 30.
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
export function conversationAiState(conv, now = Date.now()) {
  const pausedUntil = conv?.aiPausedUntil || '';
  const paused = conv?.aiEnabled === false || (pausedUntil && new Date(pausedUntil).getTime() > now);
  return { aiEnabled: conv?.aiEnabled !== false, paused: Boolean(paused),
    aiPausedUntil: paused ? pausedUntil : '', aiPausedBy: conv?.aiPausedBy || '',
    aiPausedReason: conv?.aiPausedReason || '' };
}
export async function pauseConversationAi(phone, { user = null, hours = 12, reason = 'manual_reply', now = Date.now() } = {}) {
  const until = new Date(now + hours * 3600000).toISOString();
  const conv = await updateConversationFields(phone, {
    aiPausedUntil: until, aiPausedBy: user?.email || user || 'agent', aiPausedReason: reason });
  if (conv) await addAudit(user || 'agent', 'whatsapp-ai-paused', '', `${normalizePhone(phone)} until ${until} (${reason})`);
  return conv;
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
export async function setConversationClientTag(phone, clientTag, user) {
  if (!user || !['admin','manager'].includes(user.role)) {
    const e = new Error('Only Admin/Manager can tag a client'); e.status = 403; throw e;
  }
  const cleanPhone = normalizePhone(phone);
  const conv = await get('whatsapp_conversations', cleanPhone);
  if (!conv) { const e = new Error('Conversation not found'); e.status = 404; throw e; }
  const wanted = String(clientTag || '').trim();
  let canonical = '';
  if (wanted) {
    const options = clientOptionsFromMaster(await list('awb_master'));
    canonical = options.find(o => normalizeClientName(o) === normalizeClientName(wanted)) || '';
    if (!canonical) { const e = new Error('Client tag must come from AWB Master client list'); e.status = 400; throw e; }
  }
  const now = new Date().toISOString();
  const saved = await saveConversation({ ...conv, clientTag: canonical,
    clientTaggedBy: canonical ? (user.email || '') : '', clientTaggedAt: canonical ? now : '' }, false);
  // Tag visible on this customer's open tickets too.
  const tickets = await list('tickets');
  for (const t of tickets.filter(t => !t.deletedAt && !isProactiveTicket(t) && t.channel === 'WhatsApp' &&
      normalizePhone(t.phone) === cleanPhone && t.status !== 'Closed')) {
    const tags = [...new Set([...(t.tags || []).filter(x => !String(x).startsWith('Client: ')),
      ...(canonical ? ['Client: ' + canonical] : [])])];
    await update('tickets', t.id, { clientTag: canonical, tags, updatedAt: now,
      history: [...(t.history || []), { at: now, actor: user.email || 'manager',
        action: canonical ? 'client-tagged' : 'client-tag-removed', details: canonical || 'Tag removed' }] });
  }
  await addAudit(user, canonical ? 'whatsapp-client-tagged' : 'whatsapp-client-tag-removed', '',
    `${cleanPhone} -> ${canonical || '(none)'}`);
  return enrichConversation(saved);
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
  return { ...summarize(conv), awbs, suggestedTags,
    clientOptions: clientOptionsFromMaster(rows),
    clientTag: conv.clientTag || '',
    ...conversationAiState(conv),
    ticketLinks: ownTickets.slice(0, 20).map(t => ({ id: t.id, awb: t.awb,
      status: t.status, category: t.category, clientTag: t.clientTag || conv.clientTag || '',
      aiResolvedBySiya: Boolean(t.aiResolvedBySiya), tags: t.tags || [] })) };
}

export async function listConversations({ q = '' } = {}) {
  await ensureConversationBackfill();
  const query = String(q || '').trim().toLowerCase();
  const [convs, masterRows, tickets] = await Promise.all([
    list('whatsapp_conversations'), list('awb_master'), list('tickets')]);
  const enriched = [];
  for (const c of convs) enriched.push(await enrichConversation(c, { masterRows, tickets }));
  const rows = enriched
    .filter(c => !query || JSON.stringify([c.name, c.phone, c.clientTag, c.awbs,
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
    const entry = { from: 'agent', agentName: user?.name || 'Agent', text, at,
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
  // Human takeover: manual reply pauses AI for this chat (12h default).
  try { await pauseConversationAi(cleanPhone, { user, now }); } catch {}
  const recorded = await recordConversationMessage({ phone: cleanPhone, name: conv.name,
    direction: 'out', text, at, messageId: sent?.outgoingMessageId || '',
    status: 'sent', ticketId: ticket?.id || '', source: 'agent', countUnread: false,
    awbs: ticket ? [ticket.awb, ...(ticket.awbs || [])].filter(a => a && a !== 'AWB pending') : [] });
  await addAudit(user || 'agent', 'conversation-reply-sent', ticket?.id || '',
    `WhatsApp reply to ${cleanPhone}: ${text.slice(0, 120)}`);
  return { conversation: recorded.conversation, ticketId: ticket?.id || '',
    outgoingMessageId: sent?.outgoingMessageId || '', mode: sent?.mode || 'meta-whatsapp-sent' };
}
