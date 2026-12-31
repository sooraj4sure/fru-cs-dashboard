// Ticket conversation-log classification + AWB-scoped filtering.
// Conversations tab shows the full chat; a ticket shows only its AWB thread.
import { outgoingSenderLabel } from './sender-label.js';
export const normalizeLogAwb = (v) => String(v || '').trim().toUpperCase().replace(/[\s-]/g, '');
const validAwb = (v) => {
  const a = normalizeLogAwb(v);
  return a && a !== 'AWBPENDING' && /^[A-Z]{0,4}\d{9,18}$/.test(a) ? a : '';
};
export function ticketTargetAwbs(ticket = {}) {
  return [...new Set([ticket.awb, ...(ticket.awbs || []), ticket.proactiveAwb]
    .map(validAwb).filter(Boolean))];
}
export function extractLogAwbs(text = '') {
  const out = [];
  for (const m of String(text || '').toUpperCase()
    .matchAll(/(?<![A-Z0-9])[A-Z]{0,4}\d{9,18}(?![A-Z0-9])/g)) {
    const a = validAwb(m[0]);
    // 10-digit phone-like numbers are not AWBs in a log unless explicit.
    if (a && a.length !== 10 && !out.includes(a)) out.push(a);
  }
  return out;
}
export function entryLinkedAwbs(entry = {}) {
  const explicit = [entry.awb, ...(entry.awbs || [])].map(validAwb).filter(Boolean);
  return [...new Set(explicit.length ? explicit : extractLogAwbs(entry.text || entry.media?.caption || ''))];
}
export function isOwnershipMismatchTag(tag = '') {
  const t = String(tag || '');
  return /^ownership mismatch$/i.test(t.trim()) ||
    /\basking\b.+\bAWB\b/i.test(t) && /\basking\b/i.test(t) && !/^client:/i.test(t);
}
export function ticketHasOwnershipMismatch(ticket = {}) {
  return (ticket.tags || []).some(isOwnershipMismatchTag);
}
const SYSTEM_TEXT_RE = /^(status fetched|status check pending|ownership decision|ownership mismatch|escalated to team|ticket (raised|created|forwarded)|client tag (changed|assigned|removed)|tag (changed|assigned|removed)|ai (paused|resumed)|human takeover)\b/i;
export function classifyTicketLogEntry(entry = {}, ticket = {}) {
  const from = String(entry.from || entry.source || entry.role || '').toLowerCase();
  const text = String(entry.text || entry.media?.caption || '');
  if (from === 'system' || from === 'internal' || SYSTEM_TEXT_RE.test(text.trim())) {
    return { kind: 'system', side: 'center', label: 'System' };
  }
  if (['siya-ai', 'siya', 'ai'].includes(from)) {
    return { kind: 'siya', side: 'right', label: 'Siya AI' };
  }
  if (['system-auto', 'auto', 'auto-reply', 'auto_reply'].includes(from)) {
    return { kind: 'auto', side: 'right', label: 'Auto reply' };
  }
  if (['agent', 'support', 'team', 'staff', 'ask_awb', 'ask-awb'].includes(from) ||
      entry.agentName || entry.senderName || entry.byName) {
    return { kind: 'agent', side: 'right',
      label: outgoingSenderLabel({ ...entry, direction: 'out', source: from || 'agent' }) };
  }
  if (['customer', 'client', 'user', 'incoming', 'in'].includes(from) ||
      entry.direction === 'in') {
    return { kind: 'customer', side: 'left',
      label: [ticket.client, ticket.phone].filter(Boolean).join(' · ') || 'Customer' };
  }
  if (entry.direction === 'out') {
    return { kind: 'agent', side: 'right', label: outgoingSenderLabel(entry) || 'Agent' };
  }
  // Backfill inference: an unknown sender matching the customer is left;
  // anything else in an old ticket log was an outgoing/support entry.
  if (from && ticket.client && from === String(ticket.client).toLowerCase()) {
    return { kind: 'customer', side: 'left',
      label: [ticket.client, ticket.phone].filter(Boolean).join(' · ') };
  }
  return { kind: 'agent', side: 'right', label: outgoingSenderLabel({ ...entry, direction: 'out' }) || 'Agent' };
}
function mergedEntries(ticket = {}) {
  const all = [...(ticket.conversationLog || []), ...(ticket.messages || [])];
  const seen = new Set(); const out = [];
  all.forEach((entry, index) => {
    if (!entry || (!entry.text && !entry.media)) return;
    const key = entry.messageId
      ? `id:${entry.messageId}:${entry.from || ''}`
      : [entry.from || '', entry.at || '', entry.text || ''].join('|');
    if (seen.has(key)) return;
    seen.add(key); out.push({ ...entry, _index: index });
  });
  return out.sort((a, b) =>
    String(a.at || '').localeCompare(String(b.at || '')) || a._index - b._index);
}
const SUPPORT_CONTEXT_RE = /\b(hi+|hello|hey|namaste|good\s+(morning|afternoon|evening)|help|support|shipment|parcel|order|tracking|status|delivery|query|complaint|awb)\b/i;
export function filterTicketLogEntries(ticket = {}) {
  const entries = mergedEntries(ticket);
  const targets = ticketTargetAwbs(ticket);
  if (!targets.length) {
    // No-AWB / walk-in ticket: show its query context only, not AWB threads.
    return entries.filter(entry => {
      if (entry.ticketId && ticket.id && entry.ticketId !== ticket.id) return false;
      return entryLinkedAwbs(entry).length === 0;
    }).map(({ _index, ...e }) => e);
  }
  const targetSet = new Set(targets);
  // Pre-AWB context is related only in the segment immediately before the
  // first target-AWB entry, after any other-AWB entry.
  let firstTargetIndex = entries.findIndex(e =>
    entryLinkedAwbs(e).some(a => targetSet.has(a)) || e.ticketId === ticket.id);
  if (firstTargetIndex < 0) firstTargetIndex = entries.length;
  let segmentStart = 0;
  for (let i = firstTargetIndex - 1; i >= 0; i--) {
    if (entryLinkedAwbs(entries[i]).length) { segmentStart = i + 1; break; }
  }
  let active = new Set();
  const out = [];
  entries.forEach((entry, index) => {
    const linked = entryLinkedAwbs(entry);
    const intersects = linked.some(a => targetSet.has(a));
    const otherOnly = linked.length > 0 && !intersects;
    let include = false;
    if (entry.ticketId && ticket.id && entry.ticketId !== ticket.id && !intersects) {
      include = false;
    } else if (intersects) {
      include = true;
    } else if (otherOnly) {
      include = false;
    } else if (entry.ticketId && entry.ticketId === ticket.id) {
      include = true;
    } else if (index < firstTargetIndex) {
      include = index >= segmentStart && SUPPORT_CONTEXT_RE.test(entry.text || '');
    } else {
      // Generic follow-up: related only while this AWB is the sole active
      // context. A later other-AWB message switches context away.
      include = active.size === 1 && [...active].every(a => targetSet.has(a));
    }
    if (include) out.push(entry);
    if (linked.length) active = new Set(linked);
  });
  return out.map(({ _index, ...e }) => e);
}
