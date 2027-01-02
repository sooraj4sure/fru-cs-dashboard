import { list, get, insert, update, addAudit, pruneCollection, STORAGE_MODE } from './db.js';
import { evaluateEmailAwbFilter, emailSingleAwbFilterEnabled, courierForAwb } from './email-filter.js';
import { ensureSeed, DEFAULT_OWNERS } from './seed.js';
import { CATEGORIES } from './constants.js';
import { decideWhatsAppAutoAck, istDateKey, whatsappDayId } from './whatsapp-auto-ack-core.js';
import { sendWhatsAppText } from './whatsapp.js';
import { whatsappEnabled } from './features.js';
import { recordConversationMessage, attachConversationTicket, updateConversationDelivery } from './conversations.js';
import { extractWhatsAppMedia } from './whatsapp-media.js';
import { handleWhatsAppAi, whatsappAiSettings } from './whatsapp-ai.js';
import { isProactiveTicket, ticketQueueSection } from './ticket-sections.js';
import { clientTagsFromRecord, primaryClientTag } from './whatsapp-ai-core.js';
import { reopenPatch, queueSectionForAwbs, ticketAwbList, isSentOrClosed,
  REOPENED_TAG } from './ticket-lifecycle.js';

function deepFind(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = deepFind(v, keys, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function allStrings(obj, out = [], depth = 0) {
  if (!obj || depth > 6) return out;
  if (typeof obj === 'string') { out.push(obj); return out; }
  if (typeof obj === 'object') for (const v of Object.values(obj)) allStrings(v, out, depth + 1);
  return out;
}

export function normalizeIncoming(body, channel) {
  // Meta WhatsApp Cloud API format forwarded by Chatomatic:
  // {object, entry:[{changes:[{value:{contacts:[{profile:{name},wa_id}],
  //   messages:[{from,id,type,text:{body}}]}}]}]}
  const metaValue = body?.entry?.[0]?.changes?.[0]?.value;
  const metaMsg = metaValue?.messages?.[0];
  if (metaMsg) {
    const media = extractWhatsAppMedia(metaMsg);
    const caption = media?.caption || metaMsg.caption || '';
    return {
      channel,
      message: metaMsg.text?.body || caption || metaMsg.button?.text ||
        metaMsg.interactive?.button_reply?.title || metaMsg.interactive?.list_reply?.title || '',
      messageType: metaMsg.type || 'text',
      phone: String(metaMsg.from || metaValue.contacts?.[0]?.wa_id || '').replace(/\D/g, ''),
      name: metaValue.contacts?.[0]?.profile?.name || 'WhatsApp Customer',
      email: '',
      messageId: metaMsg.id || '',
      quotedMessageId: metaMsg.context?.id || '',
      timestamp: metaMsg.timestamp || '',
      media,
    };
  }
  let message =
    deepFind(body, ['message_text', 'msg_text', 'message_body', 'chat_message', 'incoming_message', 'user_message', 'customer_message', 'msg', 'text', 'body', 'content', 'last_message', 'message', 'query', 'caption']) || '';
  // Fallback for unknown provider payloads: longest human-looking string
  // (not an ID, URL, phone or timestamp) is treated as the message.
  // Also overrides generic values like "whatsapp" that some providers put
  // in a message/channel field while the real text sits in another field.
  const GENERIC = new Set(['whatsapp', 'email', 'text', 'image', 'audio', 'video', 'document', 'incoming', 'incoming_message', 'message', 'chat', 'general support']);
  const candidates = allStrings(body).filter((x) =>
    x.trim().length >= 3 && !GENERIC.has(x.trim().toLowerCase()) && !/^https?:\/\//i.test(x) && !/^[A-Za-z0-9_-]{16,}$/.test(x.trim()) &&
    !/^\+?\d[\d\s-]{8,}$/.test(x.trim()) && !/^\d{4}-\d{2}-\d{2}/.test(x));
  candidates.sort((a, b) => b.length - a.length);
  if (!message || message.length < 3 || GENERIC.has(message.trim().toLowerCase()) ||
      (candidates[0] && candidates[0].length > message.length + 15 && !candidates[0].includes(message))) {
    if (candidates[0]) message = candidates[0].trim();
  }
  let phone = (deepFind(body, ['whatsapp_number', 'wa_id', 'phone_number', 'phone', 'mobile', 'contact_number', 'from', 'sender', 'number', 'msisdn']) || '').replace(/\D/g, '');
  if (!phone) {
    const found = allStrings(body).map((x) => x.replace(/\D/g, '')).find((x) => x.length >= 10 && x.length <= 13);
    if (found) phone = found;
  }
  const name = deepFind(body, ['contact_name', 'customer_name', 'profile_name', 'sender_name', 'push_name', 'name']) || 'WhatsApp Customer';
  const email = deepFind(body, ['from_email', 'email']) || '';
  const messageId = deepFind(body, ['message_id', 'wamid', 'event_id', 'id']) || '';
  return { channel, message, phone, name, email, messageId };
}

export function extractAwb(message, senderPhone = '') {
  if (!message) return '';
  const text = message.toUpperCase();
  // 1. Labelled AWB: "AWB 123...", "airway bill no: ...", "waybill ..."
  const labelled = text.match(/(?:AWB|AIRWAY\s*BILL|WAYBILL|TRACKING\s*(?:ID|NO|NUMBER)?|LR\s*NO)[^A-Z0-9]{0,6}([A-Z]{0,4}\d{6,15})/);
  if (labelled) return labelled[1];
  // 2. Alphanumeric AWB like FRU100002 / DEL123456789
  const alpha = text.match(/\b[A-Z]{2,4}\d{6,12}\b/);
  if (alpha) return alpha[0];
  // 3. Long numeric AWB (11-15 digits)
  const longNum = text.match(/\b\d{11,15}\b/);
  if (longNum) return longNum[0];
  // 4. 9-10 digit number that is not the sender's own phone
  const nums = text.match(/\b\d{9,10}\b/g) || [];
  const own = senderPhone.slice(-10);
  const cand = nums.find((n) => n.slice(-10) !== own);
  return cand || '';
}


const CATEGORY_RULES = [
  ['Damage / Lost', /(damage|broken|toota|tooti|lost|missing|gum ho|chori|leak)/i],
  ['COD / Payment', /(cod|remittance|payment|paisa|paise|amount|refund)/i],
  ['Invoice / Billing', /(invoice|billing|bill|gst|charges|rate list|quotation)/i],
  ['Address Change / Cancellation', /(address change|change address|naya address|cancel|cancellation|band kar)/i],
  ['Pickup', /(pickup|pick up|collect kar|pickup wala|pickup nahi)/i],
  ['RTO / Return', /(rto|return|wapas|reverse pickup)/i],
  ['NDR / Address', /(ndr|address galat|wrong address|reattempt|re-attempt|not available|unavailable|ghar par nahi|phone nahi uthaya|dobara bhejo|dobara delivery|phir se bhejo|address sahi)/i],
  ['Not Delivered', /(not delivered|nahi mila|nahin mila|delivery nahi|undelivered|delivered dikha raha|fake delivery)/i],
  ['Delay / Stuck', /(delay|stuck|late|deri|atka|no update|update nahi|kab milega|kab aayega|bahut din)/i],
  ['Booking / New Shipment', /(new shipment|booking|book kar|parcel bhejna|shipment bhejna|order bhejna)/i],
  ['Tracking / Status', /(track|status|kahan hai|where is|location)/i],
];
function fallbackClassify(message, awb) {
  const hit = CATEGORY_RULES.find(([, re]) => re.test(message));
  const category = hit ? hit[0] : 'General Support';
  const urgent = /(urgent|jaldi|immediately|complaint|angry|legal|consumer|escalat)/i.test(message);
  const tags = CATEGORIES.filter(c => c !== category && CATEGORY_RULES.find(([n]) => n === c)?.[1].test(message)).slice(0, 3);
  return { category, confidence: hit ? 88 : 40, tags, priority: urgent ? 'High' : 'Normal',
    summary: `Customer wants help with ${category.toLowerCase()}${awb ? ' for AWB ' + awb : ' (AWB not given yet)'}.`,
    source: 'rule-fallback' };
}
async function claudeClassify(message, awb) {
  const fallback = fallbackClassify(message, awb);
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { ...fallback, awb };
  try {
    const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.mwapi.dev').replace(/\/$/, '');
    const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(base + '/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 350, thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: `You triage FR U Logistics queries (English/Hindi/Hinglish). Reply JSON only: {"awb":"","category":"","confidence":0,"tags":[],"priority":"Normal|High","summary":"one short sentence: what support the customer wants"}. Category exactly one of: ${CATEGORIES.join(', ')}. Confidence 0-100. Tags: other relevant categories. AWB only if clearly in message; never invent. Message: ${JSON.stringify(message)}` }] }),
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Claude ' + res.status);
    const data = await res.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    const claudeAwb = parsed.awb && message.toUpperCase().includes(String(parsed.awb).toUpperCase()) ? String(parsed.awb).toUpperCase() : '';
    return {
      awb: awb || claudeAwb,
      category: CATEGORIES.includes(parsed.category) ? parsed.category : fallback.category,
      confidence: Math.max(0, Math.min(100, Number(parsed.confidence) || fallback.confidence)),
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter(t => CATEGORIES.includes(t)).slice(0, 3) : fallback.tags,
      priority: parsed.priority === 'High' ? 'High' : 'Normal',
      summary: parsed.summary || fallback.summary,
      source: 'claude',
    };
  } catch { return { ...fallback, awb }; }
}

export const ASK_AWB_TEXT = 'Hello, thank you for contacting FR U Logistics. Please share your airway bill / AWB number so our support team can check your shipment and help you.';
const IGNORED_EVENTS = /(^|_|\b)(sent|delivered|read|failed|deleted|template|phone_?number|account|calls?|outgoing|outbound|status)($|_|\b)/i;

export async function resolveAssignee(category, confidence) {
  if (confidence < 50) return '';
  const settings = await get('settings', 'main');
  const owners = settings?.categoryOwners || DEFAULT_OWNERS;
  let ownerId = owners[category] || '';
  if (!ownerId) return '';
  const owner = await get('users', ownerId);
  if (!owner || owner.active === false) return '';
  if (owner.onLeave) {
    if (owner.backupUserId) {
      const backup = await get('users', owner.backupUserId);
      if (backup && backup.active !== false && !backup.onLeave) return backup.id;
    }
    return '';
  }
  return owner.id;
}

export function canSeeTicket(user, t) {
  if (!user) return false;
  // Proactive Ticket section: preserve existing visibility (admin/manager,
  // unassigned, assignee, accounts category), never all-agent shortcut.
  if (!isProactiveTicket(t) && ['multi-awb','no-awb'].includes(ticketQueueSection(t))) return true; // visible to all agents
  if (user.role === 'admin' || user.role === 'manager') return true;
  if (!t.assigneeId) return true;
  if (t.assigneeId === user.id) return true;
  if (user.role === 'accounts' && ['COD / Payment','Invoice / Billing'].includes(t.category)) return true;
  return false;
}

function stripHtml(html) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').trim();
}
export function cleanEmailBody(text) {
  let t = String(text || '').replace(/\r\n?/g, '\n');
  t = t.replace(/^\s*Get Outlook for (Android|iOS).*$/gim, '');
  const cutPatterns = [
    /\n\s*_{5,}\s*\n/,
    /\n\s*-{2,}\s*Original Message\s*-{2,}/i,
    /\n\s*On .{5,120} wrote:\s*\n/i,
    /\n\s*From:\s*.+\n\s*(Sent|Date):\s*.+/i,
    /\n\s*Caution: This email is from an external sender\./i,
  ];
  let cut = -1;
  for (const re of cutPatterns) {
    const m = t.match(re);
    if (m && (cut < 0 || m.index < cut)) cut = m.index;
  }
  let main = (cut >= 0 ? t.slice(0, cut) : t).trim();
  // Forwarded mail with almost no text before the thread: keep only the
  // first quoted mail body (after its Subject line), drop older thread.
  if (main.replace(/\s/g, '').length < 20 && cut >= 0) {
    const rest = t.slice(cut);
    const subj = rest.match(/\n\s*Subject:\s*.+\n/i);
    if (subj) {
      let first = rest.slice(subj.index + subj[0].length);
      const next = first.search(/\n\s*From:\s*.+\n\s*(Sent|Date):\s*.+/i);
      if (next >= 0) first = first.slice(0, next);
      main = first.trim();
    }
  }
  return main.replace(/\n{3,}/g, '\n\n').trim();
}
function normalizeEmail(body) {
  const fromRaw = String(body.from || body.from_email || body.email || body.sender || '');
  const emailMatch = fromRaw.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
  const email = emailMatch ? emailMatch[0] : '';
  const name = body.name || body.from_name || fromRaw.replace(/<[^>]+>/, '').trim() || email || 'Email Customer';
  const subject = String(body.subject || '').replace(/^(\s*subject\s*:\s*)+/i, '').trim();
  const text = String(body.text || body.body || body.message || body.content || '') || stripHtml(body.html || '');
  return { channel: 'Email', message: cleanEmailBody(text), subject, phone: String(body.phone || '').replace(/\D/g, ''),
    name, email, messageId: String(body.messageId || body.message_id || body.id || ''), threadId: String(body.threadId || body.thread_id || '') };
}

export async function logWebhookAttempt(entry) {
  try { await insert('debug', { id: 'dbg-' + Date.now() + '-' + Math.random().toString(36).slice(2,7), ...entry }); } catch {}
}
export async function loadWebhookDebug() {
  const rows = await list('debug');
  return rows.sort((a,b) => String(b.at).localeCompare(String(a.at))).slice(0, 20);
}


// ---- WhatsApp delivery-status notifications (Chatomatic Channel Events:
// Sent / Delivered / Read / Failed). These are status updates TO the
// dashboard about messages already sent - never create a ticket from them.
const DELIVERY_STATUSES = ['sent', 'delivered', 'read', 'failed'];
const DELIVERY_RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
function normDeliveryStatus(v) {
  const x = String(v || '').toLowerCase().trim();
  if (DELIVERY_STATUSES.includes(x)) return x;
  if (/deliver/.test(x)) return 'delivered';
  if (/read|seen/.test(x)) return 'read';
  if (/fail|error|undeliver/.test(x)) return 'failed';
  if (/sent|send/.test(x)) return 'sent';
  return '';
}
function statusTime(v) {
  if (!v) return new Date().toISOString();
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}
function statusErrorText(errors) {
  const e = Array.isArray(errors) ? errors[0] : errors;
  if (!e) return '';
  if (typeof e === 'string') return e;
  return [e.title, e.message, e.details, e.error_data?.details, e.code ? 'code ' + e.code : '']
    .filter(Boolean).join(' - ') || JSON.stringify(e).slice(0, 200);
}
export function extractDeliveryStatuses(body) {
  const out = [];
  // Meta format: entry[].changes[].value.statuses[]
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      for (const st of change?.value?.statuses || []) {
        const status = normDeliveryStatus(st.status);
        if (status) out.push({ id: String(st.id || ''), status, at: statusTime(st.timestamp),
          recipient: String(st.recipient_id || '').replace(/\D/g, ''), error: statusErrorText(st.errors) });
      }
    }
  }
  if (out.length) return out;
  // Generic shapes: {statuses:[...]}, {status:{...}}, or flat
  // {event:'delivered', message_id, recipient_id/to/phone, timestamp, errors}
  const rows = Array.isArray(body?.statuses) ? body.statuses
    : (body?.status && typeof body.status === 'object') ? [body.status] : null;
  if (rows) {
    for (const st of rows) {
      const status = normDeliveryStatus(st.status || st.event || st.state);
      if (status) out.push({ id: String(st.id || st.message_id || st.wamid || ''), status,
        at: statusTime(st.timestamp || st.at || st.time),
        recipient: String(st.recipient_id || st.recipient || st.to || st.phone || '').replace(/\D/g, ''),
        error: statusErrorText(st.errors || st.error) });
    }
    if (out.length) return out;
  }
  const flat = normDeliveryStatus(body?.status || body?.event || body?.event_type || body?.type);
  const hasMessageText = body?.message?.text || body?.text?.body ||
    (typeof body?.message === 'string' && body.message.length > 3);
  if (flat && !hasMessageText && (body?.message_id || body?.wamid || body?.recipient_id || body?.recipient || body?.to || body?.errors)) {
    out.push({ id: String(body.message_id || body.wamid || body.id || ''), status: flat,
      at: statusTime(body.timestamp || body.at || body.time),
      recipient: String(body.recipient_id || body.recipient || body.to || body.phone || '').replace(/\D/g, ''),
      error: statusErrorText(body.errors || body.error) });
  }
  return out;
}
export async function handleDeliveryStatuses(body) {
  const statuses = extractDeliveryStatuses(body);
  if (!statuses.length) return null;
  await ensureSeed();
  try { await updateConversationDelivery(statuses); } catch {}
  let tickets = await list('tickets');
  let updatedTicket = null, lastStatus = '';
  for (const st of statuses) {
    let ticket = st.id ? tickets.find(t => !t.deletedAt &&
      (t.outgoingMessageId === st.id || t.outgoing_message_id === st.id)) : null;
    if (!ticket && st.recipient) {
      const tail = st.recipient.slice(-10);
      ticket = tickets.filter(t => !t.deletedAt && !t.ignoredAt && t.channel === 'WhatsApp' &&
          String(t.phone || '').replace(/\D/g, '').slice(-10) === tail && t.status === 'Sent')
        .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))[0] || null;
    }
    if (!ticket) continue;
    // Never regress (e.g. late 'sent' after 'read'); failed may override sent/delivered.
    const cur = DELIVERY_RANK[ticket.deliveryStatus] || 0;
    if (cur && DELIVERY_RANK[st.status] < cur && !(st.status === 'failed' && ticket.deliveryStatus !== 'read')) continue;
    if (ticket.deliveryStatus === st.status && ticket.deliveryStatusAt === st.at) { updatedTicket = ticket; lastStatus = st.status; continue; }
    const patch = { deliveryStatus: st.status, deliveryStatusAt: st.at, updatedAt: new Date().toISOString(),
      history: [...(ticket.history || []), { at: st.at, actor: 'system', action: 'delivery-status',
        details: st.status + (st.error ? ': ' + st.error : '') }] };
    if (st.id && !ticket.outgoingMessageId) patch.outgoingMessageId = st.id;
    if (st.status === 'failed') patch.deliveryError = st.error || 'WhatsApp delivery failed';
    else if (ticket.deliveryError) patch.deliveryError = '';
    updatedTicket = await update('tickets', ticket.id, patch);
    tickets = tickets.map(t => t.id === ticket.id ? updatedTicket : t);
    lastStatus = st.status;
    await addAudit('system', 'delivery-status', ticket.id, st.status);
  }
  if (!updatedTicket) return { ok: true, ignored: true, action: 'status_ignored', storage: STORAGE_MODE };
  return { ok: true, action: 'status_update', ticketId: updatedTicket.id, status: updatedTicket.status,
    deliveryStatus: lastStatus || updatedTicket.deliveryStatus, awb: updatedTicket.awb, storage: STORAGE_MODE };
}

// ---- Skipped-mail log (strict single-AWB email filter) ----
// Lightweight record only: sender/subject/reason/AWB count, short snippet,
// no full body. Retained latest 500 so info-mail volume cannot grow forever.
export const SKIPPED_MAIL_RETENTION = 500;
export async function logSkippedMail(incoming, evaluation) {
  const existing = incoming.messageId
    ? (await list('skipped_mails')).find(r => r.messageId === incoming.messageId)
    : null;
  if (existing) return { record: existing, duplicate: true };
  const record = {
    id: 'skip-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    at: new Date().toISOString(),
    from: incoming.email || '',
    name: incoming.name || '',
    subject: incoming.subject || '',
    snippet: String(incoming.message || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    reason: evaluation.reason,
    awbCount: evaluation.awbCount,
    awbs: (evaluation.awbs || []).slice(0, 5),
    messageId: incoming.messageId || '',
  };
  await insert('skipped_mails', record);
  await pruneCollection('skipped_mails', SKIPPED_MAIL_RETENTION, 'at');
  return { record, duplicate: false };
}
export async function loadSkippedMails(limit = 50) {
  const rows = (await list('skipped_mails'))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const today = istDateKey(new Date().toISOString());
  const todayRows = rows.filter(r => istDateKey(r.at) === today);
  return {
    filterEnabled: emailSingleAwbFilterEnabled(),
    totalRetained: rows.length,
    countToday: todayRows.length,
    noAwbToday: todayRows.filter(r => r.reason === 'no_awb').length,
    multipleAwbsToday: todayRows.filter(r => r.reason === 'multiple_awbs').length,
    recent: rows.slice(0, Math.max(0, limit)),
  };
}



export async function whatsappAutoAckSettings() {
  const settings = await get('settings', 'main');
  return { enabled: Boolean(settings?.whatsappAutoAck?.enabled) };
}
export async function whatsappAutoAckStats(now = Date.now()) {
  const date = istDateKey(now);
  const rows = (await list('whatsapp_days')).filter(r => r.dateIst === date);
  const last = rows.flatMap(r => r.autoReplies || []).sort((a,b)=>String(b.at).localeCompare(String(a.at)))[0] || null;
  return { dateIst: date, customersToday: rows.length,
    greetingsToday: rows.filter(r => r.greetedAt).length,
    askAwbToday: rows.filter(r => r.askAwbSentAt).length,
    notedAwbsToday: rows.reduce((n,r)=>n+(r.notedAwbs||[]).length,0),
    pendingToday: rows.filter(r => (r.pendingMessages||[]).length).length,
    lastAutoAt: last?.at || '', lastAutoKind: last?.kind || '', lastAutoStatus: last?.status || '' };
}

async function saveWhatsAppDay(state, isNew) {
  if (isNew) {
    try { await insert('whatsapp_days', state); return state; }
    catch { const existing = await get('whatsapp_days', state.id); if (existing) return existing; throw new Error('WhatsApp day state save failed'); }
  }
  return update('whatsapp_days', state.id, state);
}

async function sendAutoAck({ incoming, state, isNewState, decision, ticketId = '', options }) {
  if (!decision.autoText) return { state, autoAck: null };
  const at = new Date(options.now ? new Date(options.now).getTime() : Date.now()).toISOString();
  // Claim greeting/ask/noted in state before sending so a duplicate webhook
  // cannot send the same acknowledgement again.
  state = { ...state,
    ...(decision.autoKind === 'greeting_noted' ? { greetedAt: state.greetedAt || at } : {}),
    ...(decision.autoKind === 'ask_awb' ? { askAwbSentAt: state.askAwbSentAt || at } : {}),
    notedAwbs: [...new Set([...(state.notedAwbs || []), ...(decision.newAwbs || [])])],
    lastAutoAt: at, lastAutoKind: decision.autoKind };
  state = await saveWhatsAppDay(state, isNewState);
  const sender = options.whatsappSender || (({ to, message }) => sendWhatsAppText({ to, message }));
  let record;
  try {
    const sent = await sender({ to: incoming.phone, message: decision.autoText });
    record = { at, kind: decision.autoKind, text: decision.autoText, status: 'sent',
      outgoingMessageId: sent?.outgoingMessageId || '', ticketId };
  } catch (e) {
    record = { at, kind: decision.autoKind, text: decision.autoText, status: 'failed',
      error: String(e?.message || e).slice(0, 300), ticketId };
  }
  state = await update('whatsapp_days', state.id, {
    autoReplies: [...(state.autoReplies || []), record].slice(-30),
    lastAutoStatus: record.status, lastAutoError: record.error || '',
  }) || state;
  if (ticketId) {
    const ticket = await get('tickets', ticketId);
    if (ticket) await update('tickets', ticketId, {
      ...(record.status === 'sent' ? { deliveryStatus: 'sent', deliveryStatusAt: at,
        ...(record.outgoingMessageId ? { outgoingMessageId: record.outgoingMessageId } : {}) } : {}),
      messages: [...(ticket.messages || []), { from: 'system-auto', source: 'auto', senderLabel: 'Auto reply', text: record.text, at,
        messageId: record.outgoingMessageId || '', ticketId,
        awb: ticket.awb && ticket.awb !== 'AWB pending' ? ticket.awb : '',
        awbs: ticket.awb && ticket.awb !== 'AWB pending' ? [ticket.awb] : [],
        deliveryStatus: record.status }],
      conversationLog: [...(ticket.conversationLog || ticket.messages || []),
        { from: 'system-auto', source: 'auto', senderLabel: 'Auto reply', text: record.text, at,
          messageId: record.outgoingMessageId || '', ticketId,
          awb: ticket.awb && ticket.awb !== 'AWB pending' ? ticket.awb : '',
          awbs: ticket.awb && ticket.awb !== 'AWB pending' ? [ticket.awb] : [],
          deliveryStatus: record.status }],
      history: [...(ticket.history || []), { at, actor: 'system', action: 'whatsapp-auto-ack',
        details: `${record.kind} ${record.status}${record.error ? ': ' + record.error : ''}` }],
      updatedAt: at,
    });
  }
  try { await recordConversationMessage({ phone: incoming.phone, name: incoming.name,
    direction: 'out', text: record.text, at, messageId: record.outgoingMessageId || '',
    status: record.status === 'failed' ? 'failed' : 'sent', ticketId,
    source: 'auto', senderLabel: 'Auto reply', countUnread: false }); } catch {}
  await addAudit('system', 'whatsapp-auto-ack', ticketId,
    `${record.kind} ${record.status} to ${incoming.phone}${record.error ? ': ' + record.error : ''}`);
  return { state, autoAck: record };
}

async function handleWhatsAppAutoAckGate(incoming, options = {}) {
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now();
  const now = new Date(nowMs).toISOString();
  const dateIst = istDateKey(nowMs);
  const id = whatsappDayId(incoming.phone, nowMs);
  let state = await get('whatsapp_days', id);
  const isNewState = !state;
  const tickets = await list('tickets');
  if (incoming.messageId && (state?.messageIds?.includes(incoming.messageId) ||
      tickets.some(t => t.messages?.some(m => m.messageId === incoming.messageId)))) {
    const t = tickets.find(t => t.messages?.some(m => m.messageId === incoming.messageId));
    return { ok: true, duplicate: true, ticketId: t?.id || '', status: t?.status || '',
      awb: t?.awb || '', action: 'duplicate_ignored', storage: STORAGE_MODE };
  }
  const evaluation = evaluateEmailAwbFilter('', incoming.message);
  const decision = decideWhatsAppAutoAck(state, evaluation.awbs);
  const displayText = incoming.message || `[${incoming.messageType || 'media'} message]`;
  const entry = { from: 'customer', text: displayText, at: now, messageId: incoming.messageId || '',
    messageType: incoming.messageType || 'text', awbs: evaluation.awbs || [],
    awb: evaluation.awbs?.[0] || '', ...(incoming.media ? { media: incoming.media } : {}) };
  state = {
    ...(state || {}), id, phone: incoming.phone, name: incoming.name || state?.name || '',
    dateIst, firstMessageAt: state?.firstMessageAt || now, lastMessageAt: now,
    greetedAt: state?.greetedAt || '', askAwbSentAt: state?.askAwbSentAt || '',
    notedAwbs: state?.notedAwbs || [], pendingMessages: state?.pendingMessages || [],
    messageIds: [...new Set([...(state?.messageIds || []), ...(incoming.messageId ? [incoming.messageId] : [])])],
    ticketIds: state?.ticketIds || [], autoReplies: state?.autoReplies || [],
  };

  if (!decision.createTicket) {
    const samePhone = (t) => !t.deletedAt && !t.ignoredAt && !isProactiveTicket(t) &&
      t.channel === 'WhatsApp' &&
      String(t.phone || '').replace(/\D/g,'') === incoming.phone;
    const openTicket = tickets.filter(t => samePhone(t) && !['Sent','Closed'].includes(t.status))
      .sort((a,b)=>String(b.updatedAt||b.createdAt).localeCompare(String(a.updatedAt||a.createdAt)))[0] || null;
    // No AWB in this message: only a Sent/Closed No-AWB ticket reopens
    // (a Sent Main/Multi ticket needs its AWB to reopen, no duplicate).
    const reopenTicket = openTicket ? null : tickets.filter(t => samePhone(t) &&
        ['Sent','Closed'].includes(t.status) && ticketAwbList(t).length === 0)
      .sort((a,b)=>String(b.updatedAt||b.createdAt).localeCompare(String(a.updatedAt||a.createdAt)))[0] || null;
    const targetTicket = openTicket || reopenTicket;
    if (targetTicket) {
      await update('tickets', targetTicket.id, {
        ...(reopenTicket ? reopenPatch(targetTicket, { now, queueSection: 'no-awb' }) : {}),
        messages: [...(targetTicket.messages || []), entry],
        conversationLog: [...(targetTicket.conversationLog || targetTicket.messages || []), entry],
        message: displayText, updatedAt: now,
        replyWindowExpiresAt: new Date(nowMs + 24 * 3600 * 1000).toISOString(),
        history: [...(targetTicket.history || []), { at: now, actor: 'system',
          action: reopenTicket ? 'ticket-reopened' : 'customer-reply',
          details: displayText.slice(0,120) }],
      });
      if (reopenTicket) await addAudit('system', 'ticket-reopened', targetTicket.id,
        'New WhatsApp message reopened No-AWB ticket');
      state.ticketIds = [...new Set([...state.ticketIds, targetTicket.id])];
    } else {
      state.pendingMessages = [...state.pendingMessages, entry].slice(-30);
    }
    state = await saveWhatsAppDay(state, isNewState);
    const sent = await sendAutoAck({ incoming, state, isNewState: false, decision,
      ticketId: targetTicket?.id || '', options });
    return { ok: true, action: reopenTicket ? 'ticket_reopened' : decision.autoKind === 'ask_awb' ? 'whatsapp_ask_awb_no_ticket' : 'whatsapp_no_awb_pending',
      ticketCreated: false, reopened: Boolean(reopenTicket), ticketId: targetTicket?.id || '', awbCount: 0, awbs: [],
      queueSection: reopenTicket ? 'no-awb' : '', autoAck: sent.autoAck, storage: STORAGE_MODE };
  }

  const contextMessages = state.pendingMessages || [];
  const result = await createOrMergeIncoming(
    { ...incoming, message: incoming.message || `Support request for AWB ${evaluation.awbs[0]}` },
    'WhatsApp', { ...options, contextMessages });
  if (result.duplicate) return result;
  try { await attachConversationTicket(incoming.phone,
    [...contextMessages.map(m => m.messageId), incoming.messageId], result.ticketId); } catch {}
  state.pendingMessages = [];
  state.ticketIds = [...new Set([...state.ticketIds, result.ticketId].filter(Boolean))];
  state = await saveWhatsAppDay(state, isNewState);
  const sent = await sendAutoAck({ incoming, state, isNewState: false, decision,
    ticketId: result.ticketId, options });
  return { ...result, autoAck: sent.autoAck,
    action: decision.autoKind ? `whatsapp_auto_${decision.autoKind}` : result.action };
}

export async function handleIncoming(body, channel = 'WhatsApp', options = {}) {
  await ensureSeed();
  if (channel === 'WhatsApp') {
    const statusResult = await handleDeliveryStatuses(body);
    if (statusResult) return statusResult;
  }
  const eventType = String(body?.event || body?.event_type || body?.type || body?.direction || '');
  if (channel === 'WhatsApp' && eventType && IGNORED_EVENTS.test(eventType) && !/incoming|inbound|received/i.test(eventType)) {
    return { ok: true, ignored: true, event: eventType, action: 'ignored_event', storage: STORAGE_MODE };
  }
  const metaValue = body?.entry?.[0]?.changes?.[0]?.value;
  if (metaValue && !metaValue.messages?.length) {
    return { ok: true, ignored: true, action: 'ignored_status_event', storage: STORAGE_MODE };
  }
  const incoming = channel === 'Email' ? normalizeEmail(body) : normalizeIncoming(body, channel);
  let conversationDuplicate = false;
  if (channel === 'WhatsApp' && incoming.phone) {
    try {
      const at = options.now ? new Date(options.now).toISOString()
        : (incoming.timestamp || new Date().toISOString());
      const recorded = await recordConversationMessage({ phone: incoming.phone, name: incoming.name,
        direction: 'in', text: incoming.message || '',
        type: incoming.messageType || 'text', at, messageId: incoming.messageId || '',
        source: 'customer', media: incoming.media || null });
      conversationDuplicate = Boolean(recorded?.duplicate);
    } catch {}
  }
  const recordIncoming = async (result) => {
    if (channel === 'WhatsApp' && incoming.phone && result?.ticketId && incoming.messageId) {
      try { await attachConversationTicket(incoming.phone, [incoming.messageId], result.ticketId); } catch {}
    }
    return result;
  };
  if (channel === 'WhatsApp' && incoming.phone && whatsappEnabled()) {
    const aiEnabled = options.whatsappAiEnabled !== undefined
      ? Boolean(options.whatsappAiEnabled) : (await whatsappAiSettings()).enabled;
    if (aiEnabled) {
      // AI automation supersedes auto-greeting gate: one reply only.
      return recordIncoming(await handleWhatsAppAi(incoming, options));
    }
    const enabled = options.autoAckEnabled !== undefined
      ? Boolean(options.autoAckEnabled) : (await whatsappAutoAckSettings()).enabled;
    if (enabled) return recordIncoming(await handleWhatsAppAutoAckGate(incoming, options));
  }
  return recordIncoming(await createOrMergeIncoming(incoming, channel, options));
}

async function createOrMergeIncoming(incoming, channel, options = {}) {
  // Strict single-AWB email filter (default ON, EMAIL_REQUIRE_SINGLE_AWB=false
  // restores old behaviour): exactly one unique 15/36/D-X AWB in subject+body
  // becomes a ticket; 0 or 2+ unique AWBs is an info mail -> skipped-mail log,
  // HTTP 200 ignored so n8n does not retry. Booking-form and WhatsApp paths
  // never reach this branch.
  // Queue sections (Millie 2026-12-26): exactly 1 AWB -> Main Support Queue;
  // 2+ AWBs -> Multi-AWB Queue; 0 AWB -> No-AWB Queue. All create tickets;
  // multi/no-AWB sections are visible to all agents.
  const emailFilter = evaluateEmailAwbFilter(incoming.subject, incoming.message);
  if (!incoming.message) incoming.message = incoming.subject ||
    (emailFilter.awb ? `Support request for AWB ${emailFilter.awb}` : 'Support request');
  if (!incoming.message) {
    return { ok: false, error: 'No message text found in payload.', receivedKeys: Object.keys(body || {}), storage: STORAGE_MODE };
  }
  const tickets = await list('tickets');
  if (incoming.messageId && tickets.some(t => t.messages?.some(m => m.messageId === incoming.messageId))) {
    const t = tickets.find(t => t.messages?.some(m => m.messageId === incoming.messageId));
    return { ok: true, duplicate: true, ticketId: t.id, status: t.status, awb: t.awb, action: 'duplicate_ignored', storage: STORAGE_MODE };
  }
  const contextMessages = options.contextMessages || [];
  const contextText = contextMessages.map(m => m.text).filter(Boolean).join('\n');
  const classifyText = (incoming.subject ? incoming.subject + '\n' : '') + (contextText ? contextText + '\n' : '') + incoming.message;
  let awb = emailFilter.awbs[0] || extractAwb(classifyText, incoming.phone);
  const ai = await claudeClassify(classifyText, awb);
  // Filtered mail: the one verified AWB wins; AI can never swap it.
  awb = emailFilter.awbs[0] || ai.awb || awb;
  const incomingAwbs = [...new Set((emailFilter.awbs.length ? emailFilter.awbs
    : (awb ? [awb] : [])).map(a => String(a).toUpperCase()))];
  awb = incomingAwbs[0] || '';
  const queueSection = queueSectionForAwbs(incomingAwbs);
  const partner = courierForAwb(awb) || 'Delhivery';
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now();
  const now = new Date(nowMs).toISOString();
  // Same customer identity (phone or email address on the ticket) and,
  // for AWB messages, the same AWB: merge into the active ticket or
  // reopen the Sent/Closed one. Deleted/ignored/trash and proactive
  // tickets never merge or auto-reopen; a fresh ticket is created.
  const sameIdentity = (t) => !t.deletedAt && !t.ignoredAt && !isProactiveTicket(t) &&
    ((incoming.phone && String(t.phone || '').replace(/\D/g, '') ===
        String(incoming.phone).replace(/\D/g, '')) ||
     (incoming.email && String(t.email || '').toLowerCase() ===
        String(incoming.email).toLowerCase()));
  const candidateScore = (t) => {
    if (!sameIdentity(t)) return -1;
    const tAwbs = ticketAwbList(t);
    if (incomingAwbs.length) {
      const intersects = tAwbs.some(a => incomingAwbs.includes(a));
      if (!intersects) {
        // Waiting-for-AWB query from the same customer/channel receives
        // the AWB now (existing behaviour), unless a same-AWB
        // Sent/Closed ticket exists to reopen instead (higher score).
        return t.channel === channel && t.status === 'Waiting for AWB' ? 1 : -1;
      }
      const exact = tAwbs.length === incomingAwbs.length &&
        tAwbs.every(a => incomingAwbs.includes(a));
      return (exact ? 100 : 50) + (isSentOrClosed(t) ? 0 : 10);
    }
    // No-AWB message: only a No-AWB ticket on the same channel merges /
    // reopens; a Main/Multi ticket needs its AWB to reopen.
    if (tAwbs.length || t.channel !== channel) return -1;
    return 100 + (isSentOrClosed(t) ? 0 : 10);
  };
  let ticket = tickets.map(t => ({ t, score: candidateScore(t) }))
    .filter(x => x.score >= 0)
    .sort((a, b) => b.score - a.score ||
      String(b.t.updatedAt || b.t.createdAt).localeCompare(String(a.t.updatedAt || a.t.createdAt)))[0]?.t || null;
  const reopening = Boolean(ticket && isSentOrClosed(ticket));
  // WhatsApp tickets carry the conversation's multi-tags (array + legacy
  // primary clientTag) even on the non-AI path, for display/search.
  const convTags = channel === 'WhatsApp' && incoming.phone
    ? clientTagsFromRecord(await get('whatsapp_conversations',
        String(incoming.phone).replace(/\D/g, '')))
    : [];
  const entry = { from: 'customer', text: incoming.message, at: now, messageId: incoming.messageId || '',
    messageType: incoming.messageType || 'text', awb: awb || '', awbs: incomingAwbs,
    ...(incoming.media ? { media: incoming.media } : {}) };
  const queueTag = queueSection === 'multi-awb' ? ['MULTI-AWB']
    : queueSection === 'no-awb' ? ['NO-AWB'] : [];
  if (ticket) {
    const existingIds = new Set((ticket.messages || []).map(m => m.messageId).filter(Boolean));
    const contextEntries = contextMessages.filter(m => !m.messageId || !existingIds.has(m.messageId));
    const patch = { messages: [...(ticket.messages || []), ...contextEntries, entry],
      // Reply channel follows the customer's latest message channel
      // (same identity + AWB across WhatsApp/Email reopens one ticket).
      channel: channel === 'WhatsApp' && !whatsappEnabled() ? ticket.channel : channel,
      conversationLog: [...(ticket.conversationLog || ticket.messages || []), ...contextEntries, entry],
      message: incoming.message, updatedAt: now, queueSection,
      client: incoming.name || ticket.client,
      phone: ticket.phone || incoming.phone || '',
      email: ticket.email || incoming.email || '',
      subject: ticket.subject || incoming.subject || '',
      threadId: ticket.threadId || incoming.threadId || '',
      ...(incomingAwbs.length ? { awb: incomingAwbs[0], awbs: incomingAwbs,
        awbCount: incomingAwbs.length } : {}),
      ...(channel === 'WhatsApp' ? { clientTags: convTags, clientTag: primaryClientTag(convTags) } : {}),
      replyWindowExpiresAt: new Date(nowMs + 24 * 3600 * 1000).toISOString(),
      history: [...(ticket.history || []), { at: now, actor: 'system',
        action: reopening ? 'ticket-reopened' : 'customer-reply',
        details: incoming.message.slice(0, 120) }] };
    if (awb && courierForAwb(awb)) patch.partner = courierForAwb(awb);
    const finalAwb = patch.awb || ticket.awb;
    const baseTags = (ticket.tags || []).filter(t => !['MULTI-AWB', 'NO-AWB'].includes(t));
    if (finalAwb && finalAwb !== 'AWB pending') {
      patch.status = reopening || ticket.status === 'Waiting for AWB' ? 'Waiting' : ticket.status;
      if (ai.category !== 'General Support' || !ticket.summary) {
        patch.summary = ai.summary; patch.category = ai.category; patch.confidence = ai.confidence;
        patch.tags = [...new Set([...(ai.tags || []),
          ...convTags.map(t => 'Client: ' + t), ...queueTag,
          ...(reopening || baseTags.includes(REOPENED_TAG) ? [REOPENED_TAG] : [])])];
      } else {
        patch.tags = [...new Set([...baseTags, ...queueTag])];
        if (ticket.summary?.includes('AWB not given yet')) {
          patch.summary = `Customer wants help with ${ticket.category.toLowerCase()} for AWB ${finalAwb}.`;
        }
      }
      if (ai.priority === 'High') patch.priority = 'High';
      if (!ticket.assigneeId) patch.assigneeId = await resolveAssignee(patch.category || ticket.category, patch.confidence ?? ticket.confidence ?? 80);
    } else {
      patch.tags = [...new Set([...baseTags, ...queueTag])];
      if (reopening) patch.status = 'Waiting';
      if (!ticket.assigneeId && reopening) {
        patch.assigneeId = await resolveAssignee(ticket.category, ticket.confidence ?? 80);
      }
    }
    if (reopening) {
      // Waiting + Reopened tag + correct queue; closed/sent fields
      // cleared, full logs preserved above.
      const tags = patch.tags;
      Object.assign(patch, reopenPatch(ticket, { now, queueSection,
        ...(incomingAwbs.length ? { awbs: incomingAwbs } : {}) }));
      patch.tags = [...new Set([...(tags || []), REOPENED_TAG])];
      patch.status = 'Waiting';
    }
    ticket = await update('tickets', ticket.id, patch);
    await addAudit('system', reopening ? 'ticket-reopened' : 'ticket-updated', ticket.id,
      reopening ? `New ${channel} message reopened ticket for AWB ${incomingAwbs.join(', ') || 'no AWB'}`
        : 'Customer reply merged');
  } else {
    const assigneeId = await resolveAssignee(ai.category, ai.confidence);
    ticket = { id: 'TKT-' + Date.now().toString().slice(-8), channel, client: incoming.name,
      clientTags: convTags, clientTag: primaryClientTag(convTags),
      phone: incoming.phone, email: incoming.email, subject: incoming.subject || '', threadId: incoming.threadId || '',
      awb: awb || 'AWB pending', awbs: incomingAwbs, awbCount: incomingAwbs.length, queueSection, partner, serviceType: 'C2C', category: ai.category, confidence: ai.confidence, tags: [...(ai.tags || []), ...convTags.map(t => 'Client: ' + t), ...queueTag],
      priority: ai.priority, message: incoming.message, summary: ai.summary, assigneeId: queueSection === 'main' ? assigneeId : '',
      status: awb ? 'Waiting' : 'Waiting for AWB', source: channel === 'WhatsApp' ? 'WhatsApp webhook' : 'Email via n8n',
      messages: [...contextMessages, entry],
      conversationLog: [...contextMessages, entry],
      notes: [], shipment: null, sentMessage: '', sentAt: '', sentBy: '', deletedAt: '', ignoredAt: '', ignoredBy: '', ignoreReason: '', closedAt: '', completedBy: '', closedBy: '',
      reopenedAt: '', reopenCount: 0,
      history: [{ at: now, actor: 'system', action: 'created', details: `Category ${ai.category} (${ai.confidence}%), assignee ${assigneeId || 'unassigned'}` }],
      createdAt: now, updatedAt: now, replyWindowExpiresAt: new Date(nowMs + 24 * 3600 * 1000).toISOString() };
    await insert('tickets', ticket);
    await addAudit('system', 'ticket-created', ticket.id, `${ai.category} -> ${assigneeId || 'unassigned'}`);
  }
  const needAwb = !ticket.awb || ticket.awb === 'AWB pending';
  return { ok: true, ticketId: ticket.id, status: ticket.status, awb: ticket.awb, partner: ticket.partner || partner,
    awbCount: incomingAwbs.length, awbs: incomingAwbs, queueSection, reopened: reopening, category: ticket.category,
    confidence: ticket.confidence, assigneeId: ticket.assigneeId || '', priority: ticket.priority, summary: ticket.summary,
    aiSource: ai.source, storage: STORAGE_MODE,
    action: reopening ? 'ticket_reopened' : needAwb ? 'ask_awb' : 'ticket_ready_for_support',
    replyText: needAwb ? ASK_AWB_TEXT : '' };
}
