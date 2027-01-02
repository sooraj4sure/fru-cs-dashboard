// Ticket reply + close lifecycle (Part A).
// Pure helpers shared by the UI, reply/PATCH routes and incoming-message
// merge paths. No DB/network imports: directly unit-testable.
//
// Rules:
// - Reply only: non-proactive ticket moves to Sent (full logs kept);
//   proactive ticket stays in its Proactive queue until closed.
// - Reply and Close: send first, close only on send success.
// - Close ticket only: allowed only after at least one substantive
//   customer-visible reply (human Agent or Siya AI). Auto greeting /
//   ask-AWB / system entries never count. Proactive tickets are exempt.
// - New customer message for the same AWB reopens a Sent/Closed
//   non-proactive ticket (Waiting + Reopened tag, correct queue, no
//   duplicate). Deleted/ignored/trash and proactive tickets never
//   auto-reopen or merge with customer tickets.
import { isProactiveTicket } from './ticket-sections.js';

export const REOPENED_TAG = 'Reopened';
export const CLOSE_NEEDS_REPLY_MESSAGE =
  'Send a reply first — Close ticket unlocks after a customer-visible Agent or Siya AI reply.';
export const REPLY_CLOSE_ROLES = ['admin', 'manager', 'agent'];

export const canReplyOrClose = (user) =>
  Boolean(user) && REPLY_CLOSE_ROLES.includes(user.role);

// ---- Recipient ("To") line for the Support reply area ----
// WhatsApp: recipient name + phone. Email: recipient name + email address.
// Other channels (Booking Form / AWB Watch): name + email address and/or
// phone, whichever is available. No postal/pickup address.
export function ticketRecipient(ticket = {}) {
  const name = String(ticket.client || ticket.pickup?.client ||
    ticket.pickup?.contact || '').trim();
  const phone = String(ticket.phone || ticket.pickup?.mobile || '').trim();
  const email = String(ticket.email || ticket.pickup?.email || '').trim();
  const channel = String(ticket.channel || '');
  let contact = '';
  if (channel === 'WhatsApp') contact = phone || email;
  else if (channel === 'Email') contact = email || phone;
  else contact = [email, phone].filter(Boolean).join(' · ');
  return { name, phone, email, channel, contact };
}
export function ticketRecipientLine(ticket = {}) {
  const r = ticketRecipient(ticket);
  const parts = [r.name, r.contact].filter(Boolean);
  return 'To: ' + (parts.length ? parts.join(' · ') : 'Recipient not available');
}

// ---- Substantive customer-visible reply detection ----
const AUTO_TEXT_RES = [
  // Ask-AWB texts (manual Ask AWB button + auto gate).
  /please share your (airway bill\s*\/\s*)?awb/i,
  /please share your awb\s*\/\s*tracking number/i,
  // Auto greeting / noted acknowledgements (whatsapp-auto-ack-core).
  /^hello, thank you for contacting fr u logistics\.?\s*(\n|$)/i,
  /^\*?request noted\*?\s*(\n|$)/i,
];
const isAutoText = (text) => {
  const t = String(text || '').trim();
  // A longer message that merely starts with a greeting is substantive;
  // the auto texts are short and end with the noted/ask-AWB wording.
  if (!AUTO_TEXT_RES.some(re => re.test(t))) return false;
  return t.length <= 320 &&
    !/\b(status|delivered|in transit|out for delivery|expected|location)\b/i.test(t);
};

export function isSubstantiveReplyEntry(entry = {}) {
  const text = String(entry.text || entry.media?.caption || '').trim();
  if (!text && !entry.media) return false;
  if (entry.deliveryStatus === 'failed' || entry.status === 'failed') return false;
  const from = String(entry.from || '').toLowerCase();
  const source = String(entry.source || '').toLowerCase();
  const kind = String(entry.kind || '').toLowerCase();
  // System / auto greeting / ask-AWB never count.
  if (['system', 'internal', 'system-auto', 'auto', 'auto-reply',
    'auto_reply', 'ask_awb', 'ask-awb'].includes(from)) return false;
  if (['system', 'auto', 'auto-reply', 'auto_reply', 'ask_awb',
    'ask-awb'].includes(source)) return false;
  if (['ask_awb', 'ask-awb', 'auto', 'greeting', 'greeting_noted',
    'noted', 'system'].includes(kind)) return false;
  if (entry.direction === 'in' ||
      ['customer', 'client', 'user', 'incoming', 'in'].includes(from)) return false;
  const label = String(entry.senderLabel || '').trim();
  const isAgent = ['agent', 'support', 'team', 'staff'].includes(from) ||
    ['agent', 'support', 'team', 'staff'].includes(source) ||
    /^agent\b/i.test(label) || Boolean(entry.agentName || entry.senderName);
  const isSiya = ['siya-ai', 'siya', 'ai'].includes(from) ||
    ['siya-ai', 'siya', 'ai'].includes(source) || label === 'Siya AI';
  if (!isAgent && !isSiya) return false;
  if (isAutoText(text)) return false;
  return true;
}

function mergedLogEntries(ticket = {}) {
  const all = [...(ticket.conversationLog || []), ...(ticket.messages || [])];
  const seen = new Set(); const out = [];
  for (const entry of all) {
    if (!entry) continue;
    const key = entry.messageId
      ? `id:${entry.messageId}:${entry.from || entry.source || ''}`
      : [entry.from || entry.source || '', entry.at || '',
          entry.text || entry.media?.caption || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key); out.push(entry);
  }
  return out;
}

export function hasSubstantiveCustomerReply(ticket = {}) {
  if (mergedLogEntries(ticket).some(isSubstantiveReplyEntry)) return true;
  // Legacy evidence: a recorded sent message with a reply-sent history
  // entry (manual-mode sends before log entries existed), or a ticket
  // Siya AI resolved by sharing status with the customer.
  const sent = String(ticket.sentMessage || '').trim();
  if (sent && !isAutoText(sent) && (ticket.history || []).some(h =>
      ['reply-sent', 'conversation-reply-sent', 'conversation-media-sent',
        'ai-reply-sent', 'reply-and-close'].includes(h.action))) return true;
  if (ticket.aiResolvedBySiya) return true;
  return false;
}

export function canCloseTicket(ticket = {}) {
  if (!ticket || ticket.deletedAt || ticket.ignoredAt) return false;
  if (ticket.status === 'Closed') return false;
  if (isProactiveTicket(ticket)) return true; // proactive exempt
  return hasSubstantiveCustomerReply(ticket);
}
export function closeTicketBlockReason(ticket = {}) {
  if (!ticket) return 'Ticket not found';
  if (ticket.deletedAt) return 'Deleted ticket cannot be closed. Restore it from Trash first.';
  if (ticket.ignoredAt) return 'Ticket is ignored. Restore it from Admin > Ignored tickets first.';
  if (ticket.status === 'Closed') return 'Ticket is already closed.';
  if (!canCloseTicket(ticket)) return CLOSE_NEEDS_REPLY_MESSAGE;
  return '';
}

// Status after a successful manual reply send.
export function replyOutcomeStatus(ticket = {}, { closeAfterReply = false, kind = '' } = {}) {
  if (kind === 'ask_awb') return ticket.status || 'Waiting';
  if (closeAfterReply) return 'Closed';
  if (isProactiveTicket(ticket)) return ticket.status === 'Closed' ? 'Sent' : (ticket.status || 'Waiting');
  return 'Sent';
}

// ---- Reopen on new customer message ----
export function queueSectionForAwbs(awbs = []) {
  const list = [...new Set((awbs || []).filter(a => a && a !== 'AWB pending'))];
  return list.length === 1 ? 'main' : list.length > 1 ? 'multi-awb' : 'no-awb';
}
export const isSentOrClosed = (ticket) =>
  ['Sent', 'Closed'].includes(ticket?.status);
export function isAutoReopenable(ticket) {
  return Boolean(ticket) && !ticket.deletedAt && !ticket.ignoredAt &&
    !isProactiveTicket(ticket) && isSentOrClosed(ticket);
}
export const ticketAwbList = (ticket = {}) =>
  [...new Set([ticket.awb, ...(ticket.awbs || [])]
    .map(a => String(a || '').trim().toUpperCase())
    .filter(a => a && a !== 'AWB PENDING'))];

// Patch fields that reopen a Sent/Closed ticket for a new customer
// message. Caller appends the message/log/history entries.
export function reopenPatch(ticket = {}, { now, queueSection, awbs } = {}) {
  const at = now || new Date().toISOString();
  const tags = [...new Set([...(ticket.tags || [])
    .filter(t => t !== 'Resolved by Siya AI'), REOPENED_TAG])];
  return {
    status: 'Waiting',
    ...(queueSection ? { queueSection } : {}),
    ...(awbs ? { awbs, awbCount: awbs.length,
      awb: awbs[0] || ticket.awb || 'AWB pending' } : {}),
    tags,
    reopenedAt: at,
    lastReopenedAt: at,
    reopenCount: (Number(ticket.reopenCount) || 0) + 1,
    // Clear closed/sent lifecycle fields; full message logs and
    // entry-level delivery ticks stay in messages/conversationLog.
    closedAt: '', completedBy: '', closedBy: '',
    sentAt: '', sentBy: '', sentMessage: '',
    aiResolvedBySiya: false, aiResolvedAt: '',
    updatedAt: at,
  };
}
export const hasReopenedTag = (ticket = {}) =>
  (ticket.tags || []).includes(REOPENED_TAG) || Boolean(ticket.reopenedAt);
