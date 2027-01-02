// Pure evening-mails logic (no DB/SMTP imports, unit-testable with node).
// DB + sending wrapper: lib/evening-mails.js
// Evening 5 PM IST mails (AWB Master):
//  1. Client MIS mail  - one HTML mail per client with ONLY the AWBs that
//     have an open customer-raised ticket for that client (proactive-only
//     AWBs excluded), still limited to active AWBs + delivered today IST.
//  2. Courier chasing mail - one HTML mail per courier partner/account
//     listing only anomaly/late AWBs, asking reason + resolution.
//
// Safety: live sending is OFF by default (settings.main.eveningMails.enabled
// must be true, or an admin/manager explicitly sends live from the UI).
// Contacts are never guessed: client/courier email comes ONLY from saved
// evening-mail contacts (row.clientEmail / row.email are never used here;
// row.email is the CONSIGNEE email). Duplicate guard: one successful mail
// per IST date + type + group + recipient, recorded in mail_runs.
import crypto from 'crypto';
import { ANOMALY, correctedStage, detectAnomalies, istNowParts } from './awb-core.js';
import { isProactiveTicket } from './ticket-sections.js';

export const EVENING_MAILS_DEFAULTS = {
  enabled: false, testEmail: '', cc: '', clientContacts: {}, courierContacts: {},
};

export const normalizeName = (s) => String(s ?? '').toLowerCase()
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;
export function parseEmails(value) {
  const parts = String(value ?? '').split(/[,;\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const valid = [...new Set(parts.filter(p => EMAIL_RE.test(p)))];
  const invalid = parts.filter(p => !EMAIL_RE.test(p));
  return { valid, invalid, text: valid.join(', ') };
}

function normalizeContacts(input) {
  const out = {};
  const entries = Array.isArray(input)
    ? input.map(c => [c?.name || c?.key || '', c])
    : Object.entries(input || {});
  for (const [rawKey, c] of entries) {
    const name = String(c?.name || rawKey || '').trim();
    const key = normalizeName(c?.key || name);
    if (!key) continue;
    const { valid } = parseEmails(c?.email || c?.emails || '');
    out[key] = { name: name || key, email: valid.join(', '), enabled: c?.enabled !== false };
  }
  return out;
}

export function normalizeEveningSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: s.enabled === true,
    testEmail: parseEmails(s.testEmail).text,
    cc: parseEmails(s.cc).text,
    clientContacts: normalizeContacts(s.clientContacts),
    courierContacts: normalizeContacts(s.courierContacts),
  };
}



// ---- row helpers ----
export const clientNameOf = (row) => String(row?.clientName || row?.client || '').trim() || 'Unknown client';
export const courierNameOf = (row) => String(row?.trackingCourier || row?.vendor || '').trim() || 'Unknown courier';
export function courierGroupNameOf(row) {
  const partner = courierNameOf(row);
  const account = String(row?.trackingAccount || '').trim();
  return account && normalizeName(account) !== normalizeName(partner)
    ? `${partner} — ${account}` : partner;
}
// Stored Unknown with a real status is recomputed (Office Closed -> NDR,
// Network Issues -> Exception, unmatched -> In Transit).
const stageOf = (row, now) => correctedStage(row, now);

function istDateOf(value) {
  if (!value) return '';
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? '' : istNowParts(t).date;
}
export function deliveredTodayIst(row, now = Date.now()) {
  if (stageOf(row, now) !== 'Delivered') return false;
  const today = istNowParts(now).date;
  if (istDateOf(row.lastScanAt) === today) return true;
  return (row.history || []).some(h => /delivered/i.test(h.status || '')
    && (istDateOf(h.scanTime) === today || istDateOf(h.at) === today));
}
export const isClientMailRow = (row, now = Date.now()) =>
  stageOf(row, now) !== 'Delivered' || deliveredTodayIst(row, now);

// Anomaly issues for the courier chasing mail. detectAnomalies covers
// delayed/stuck/NDR/RTO/exception; a checked-but-not-found AWB is added
// with a clear label (never demo rows, never guessed).
export function courierIssues(row, now = Date.now()) {
  if (row?.trackingDemo) return [];
  const issues = detectAnomalies({ ...row, stage: stageOf(row, now) }, now)
    .map(type => ({ type, label: ANOMALY[type].label }));
  if (!issues.length && row?.trackingOutcome === 'not_found' && stageOf(row, now) !== 'Delivered') {
    issues.push({ type: 'not_found', label: 'Not found / no status on courier' });
  }
  return issues;
}

const DAY = 86400000;
export function ageDays(row, now = Date.now()) {
  const booked = row?.bookingDate ? new Date(row.bookingDate + 'T00:00:00+05:30').getTime() : NaN;
  if (!Number.isNaN(booked)) return Math.max(0, Math.floor((now - booked) / DAY));
  const created = row?.createdAt ? new Date(row.createdAt).getTime() : NaN;
  return Number.isNaN(created) ? null : Math.max(0, Math.floor((now - created) / DAY));
}
export function overdueDays(row, now = Date.now()) {
  if (!row?.expectedDate) return null;
  const exp = new Date(String(row.expectedDate).slice(0, 10) + 'T23:59:59+05:30').getTime();
  return Number.isNaN(exp) || exp >= now ? 0 : Math.ceil((now - exp) / DAY);
}

function contactFor(contacts, names) {
  for (const name of names) {
    const c = contacts[normalizeName(name)];
    if (c) return c;
  }
  return null;
}
// ---- open customer-ticket scope for the client MIS ----
// An AWB is in a client's evening MIS only when an OPEN, customer-raised
// (non-proactive) ticket for that AWB reliably belongs to that client:
//  - explicit client tag(s): ticket.clientTags[] / ticket.clientTag /
//    a "Client: <name>" entry in ticket.tags, matching the AWB owner; or
//  - "Master Access" in ticket.tags/clientTags (may see every client, so
//    the AWB is included under its owner's summary); or
//  - with no explicit tag, a ticket client/company identity field
//    (clientCompany/company/companyName/clientName) matching the owner.
// ticket.client is the sender/person name (email/WhatsApp display name) and
// consignee fields are never identity, so they never match on their own.
// A ticket explicitly tagged for a different client never qualifies the
// AWB for the owner, even if a company field happens to match.
const MASTER_ACCESS = 'master access';
const CLOSED_STATUSES = new Set(['closed', 'sent', 'trash', 'deleted', 'ignored']);
export const isOpenCustomerTicket = (t) => Boolean(t) && !isProactiveTicket(t)
  && !t.deletedAt && !t.ignoredAt && t.deleted !== true && t.ignored !== true
  && !CLOSED_STATUSES.has(normalizeName(t.status));
// Note: "Resolved by Siya AI" (tag or status) is still open until a human
// closes it, so it is deliberately not in CLOSED_STATUSES.

const asList = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);
export function ticketClientTags(ticket) {
  const tags = [...asList(ticket?.clientTags), ...asList(ticket?.clientTag)];
  for (const tag of asList(ticket?.tags)) {
    const m = String(tag || '').match(/^\s*client\s*:\s*(.+)$/i);
    if (m) tags.push(m[1]);
  }
  return tags.map(s => String(s || '').trim()).filter(Boolean);
}
const hasMasterAccess = (ticket) =>
  [...ticketClientTags(ticket), ...asList(ticket?.tags)]
    .some(s => normalizeName(s) === MASTER_ACCESS);
const ticketCompanyIdentity = (ticket) => [
  ticket?.clientCompany, ticket?.company, ticket?.companyName, ticket?.clientName,
].map(s => String(s || '').trim()).filter(Boolean);

export function ticketMatchesClient(ticket, ownerName) {
  const owner = normalizeName(ownerName);
  if (!owner) return false;
  if (hasMasterAccess(ticket)) return true;
  const tags = ticketClientTags(ticket).filter(s => normalizeName(s) !== MASTER_ACCESS);
  if (tags.length) return tags.some(s => normalizeName(s) === owner);
  return ticketCompanyIdentity(ticket).some(s => normalizeName(s) === owner);
}

const awbKey = (v) => String(v ?? '').trim().toUpperCase();
// Map AWB -> open customer-raised tickets mentioning it (ticket.awb/awbs).
export function openCustomerTicketsByAwb(tickets) {
  const byAwb = new Map();
  for (const t of tickets || []) {
    if (!isOpenCustomerTicket(t)) continue;
    const awbs = [...asList(t.awb), ...asList(t.awbs)];
    for (const awb of new Set(awbs.map(awbKey).filter(a => a && a !== 'AWB PENDING'))) {
      if (!byAwb.has(awb)) byAwb.set(awb, []);
      byAwb.get(awb).push(t);
    }
  }
  return byAwb;
}

const fmtIstDate = (dateIst) => new Date(dateIst + 'T12:00:00+05:30')
  .toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

// Build the full plan (groups + rows) without sending anything.
// Signature: buildEveningPlan(rows, settings, now, { tickets }) — the 4th
// argument is optional for call compatibility (a bare tickets array is
// also accepted), but the client MIS is fail-closed: without tickets no
// AWB has an open customer ticket, so no client group is produced.
// Courier chasing does not depend on tickets.
export function buildEveningPlan(rows, settingsInput, now = Date.now(), options = {}) {
  const tickets = Array.isArray(options) ? options : (options?.tickets || []);
  const settings = normalizeEveningSettings(settingsInput);
  const dateIst = istNowParts(now).date;
  const all = (rows || []).filter(r => r && r.awb);
  const ticketsByAwb = openCustomerTicketsByAwb(tickets);

  const clientMap = new Map();
  for (const row of all.filter(r => isClientMailRow(r, now))) {
    const name = clientNameOf(row);
    const qualifying = (ticketsByAwb.get(awbKey(row.awb)) || [])
      .filter(t => ticketMatchesClient(t, name));
    if (!qualifying.length) continue; // proactive-only / other client / no ticket
    const key = normalizeName(name);
    if (!clientMap.has(key)) clientMap.set(key, { key, name, rows: [], seenAwbs: new Set() });
    const group = clientMap.get(key);
    if (group.seenAwbs.has(awbKey(row.awb))) continue; // each AWB once
    group.seenAwbs.add(awbKey(row.awb));
    group.rows.push(row);
  }
  const clientGroups = [...clientMap.values()].map(({ seenAwbs, ...g }) => {
    // Saved evening-mail contacts only; row.clientEmail is never used.
    const contact = contactFor(settings.clientContacts, [g.name]);
    const email = contact?.email || '';
    const counts = {};
    for (const r of g.rows) counts[stageOf(r, now)] = (counts[stageOf(r, now)] || 0) + 1;
    return {
      ...g, type: 'client', scope: 'open-customer-ticket-awbs',
      awbCount: g.rows.length, counts,
      email, emailSource: contact?.email ? 'saved contact' : '',
      enabled: contact ? contact.enabled : true,
      missing: !email,
      subject: `FR U Logistics — Shipment status MIS for ${g.name}: your ticket AWB(s) (${fmtIstDate(dateIst)})`,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  const courierMap = new Map();
  for (const row of all) {
    const issues = courierIssues(row, now);
    if (!issues.length) continue;
    const name = courierGroupNameOf(row);
    const key = normalizeName(name);
    if (!courierMap.has(key)) {
      courierMap.set(key, { key, name, partner: courierNameOf(row), rows: [] });
    }
    courierMap.get(key).rows.push({ ...row, _issues: issues });
  }
  const courierGroups = [...courierMap.values()].map(g => {
    // Contact saved for the partner covers all its accounts; a contact
    // saved for "Partner — Account" covers only that account group.
    const contact = contactFor(settings.courierContacts, [g.name, g.partner]);
    const issueCounts = {};
    for (const r of g.rows) for (const i of r._issues) issueCounts[i.label] = (issueCounts[i.label] || 0) + 1;
    return {
      ...g, type: 'courier', awbCount: g.rows.length, issueCounts,
      email: contact?.email || '', emailSource: contact?.email ? 'saved contact' : '',
      enabled: contact ? contact.enabled : true,
      missing: !contact?.email,
      subject: `FR U Logistics — Action required: ${g.rows.length} delayed / anomaly AWB(s) with ${g.name} (${fmtIstDate(dateIst)})`,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  const staleRows = all.filter(r => stageOf(r, now) !== 'Delivered' && !r.trackingDemo
    && (!r.lastCheckedAt || now - new Date(r.lastCheckedAt).getTime() > 26 * 3600000));
  return {
    dateIst, settings, clientGroups, courierGroups,
    missingClients: clientGroups.filter(g => g.missing).map(g => g.name),
    missingCouriers: courierGroups.filter(g => g.missing).map(g => g.name),
    disabledClients: clientGroups.filter(g => !g.enabled).map(g => g.name),
    disabledCouriers: courierGroups.filter(g => !g.enabled).map(g => g.name),
    stale: { count: staleRows.length, awbs: staleRows.slice(0, 50).map(r => r.awb) },
    totals: {
      clientMails: clientGroups.length,
      clientAwbs: clientGroups.reduce((n, g) => n + g.awbCount, 0),
      courierMails: courierGroups.length,
      courierAwbs: courierGroups.reduce((n, g) => n + g.awbCount, 0),
    },
  };
}

// Preview = plan without full rows (safe to return to the UI).
export function previewFromPlan(plan) {
  const strip = (g) => ({
    key: g.key, name: g.name, partner: g.partner || '', scope: g.scope || '',
    awbCount: g.awbCount,
    counts: g.counts || g.issueCounts || {}, email: g.email, emailSource: g.emailSource,
    enabled: g.enabled, missing: g.missing, subject: g.subject,
    awbs: g.rows.slice(0, 20).map(r => r.awb),
  });
  return {
    dateIst: plan.dateIst, enabled: plan.settings.enabled,
    clientScope: 'Client MIS includes only AWBs with an open customer-raised ticket for that client (active + delivered today).',
    testEmail: plan.settings.testEmail, cc: plan.settings.cc,
    totals: plan.totals,
    clientGroups: plan.clientGroups.map(strip),
    courierGroups: plan.courierGroups.map(strip),
    missingClients: plan.missingClients, missingCouriers: plan.missingCouriers,
    disabledClients: plan.disabledClients, disabledCouriers: plan.disabledCouriers,
    stale: plan.stale,
    warnings: [
      ...(plan.stale.count ? [`${plan.stale.count} active AWB(s) have no tracking check in the last 26 hours — refresh tracking before sending so statuses are not stale.`] : []),
      ...(plan.missingClients.length ? [`${plan.missingClients.length} client(s) have no saved email contact and will be skipped.`] : []),
      ...(plan.missingCouriers.length ? [`${plan.missingCouriers.length} courier partner(s) have no saved email contact and will be skipped.`] : []),
    ],
  };
}


// ---- mail content ----
export const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const fmtDate = (v) => {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v)
    : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};
const fmtDateTime = (v) => {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v)
    : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
};
const destinationOf = (r) => [r.to || r.destination, r.destinationPincode].filter(Boolean).join(' ') || '-';
const refOf = (r) => r.referenceNo || r.orderNo || '-';

const STAGE_BG = {
  Delivered: '#e3f0e6', 'Out for Delivery': '#e6eef5', 'In Transit': '#eef1f4',
  Booked: '#f1efe9', Delayed: '#f6e8e4', NDR: '#f7ecd9', RTO: '#f3e6ee',
  Exception: '#f6e3e3', Unknown: '#eeeeee',
};
function htmlShell({ title, subtitle, intro, summaryHtml, tableHtml, footer }) {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#eef1f4;font-family:Arial,Helvetica,sans-serif;color:#26313d;">
<div style="max-width:980px;margin:0 auto;background:#ffffff;border:1px solid #d7dee6;border-radius:10px;overflow:hidden;">
  <div style="background:#334155;padding:20px 24px;">
    <div style="color:#ffffff;font-size:20px;font-weight:bold;">FR U Logistics</div>
    <div style="color:#cbd5e1;font-size:13px;margin-top:4px;">${escapeHtml(title)}</div>
  </div>
  <div style="padding:20px 24px;">
    <p style="margin:0 0 6px;font-size:14px;">${escapeHtml(subtitle)}</p>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.55;">${intro}</p>
    ${summaryHtml}
    <div style="overflow-x:auto;">${tableHtml}</div>
    <p style="margin:16px 0 0;font-size:13px;line-height:1.55;color:#526273;">${footer}</p>
  </div>
  <div style="background:#f4f6f8;border-top:1px solid #d7dee6;padding:12px 24px;font-size:12px;color:#6b7a8a;">
    FR U Logistics · Support: care@frulogistics.com · This is an automated evening status mail.
  </div>
</div></body></html>`;
}
function summaryChips(items) {
  const chips = items.filter(([, n]) => n > 0).map(([label, n]) =>
    `<span style="display:inline-block;background:#eef1f4;border:1px solid #d7dee6;border-radius:999px;padding:4px 10px;margin:0 6px 8px 0;font-size:12px;"><b>${escapeHtml(n)}</b> ${escapeHtml(label)}</span>`).join('');
  return chips ? `<div style="margin-bottom:12px;">${chips}</div>` : '';
}
function tableHtml(headers, rowsHtml) {
  return `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:12.5px;">
<thead><tr>${headers.map(h => `<th align="left" style="background:#475569;color:#ffffff;padding:8px;border:1px solid #475569;white-space:nowrap;">${escapeHtml(h)}</th>`).join('')}</tr></thead>
<tbody>${rowsHtml.join('')}</tbody></table>`;
}
const td = (v, extra = '') => `<td style="padding:7px 8px;border:1px solid #d7dee6;vertical-align:top;${extra}">${escapeHtml(v)}</td>`;

export function buildClientMail(group, { dateIst, now = Date.now(), testNote = '' } = {}) {
  const rows = [...group.rows].sort((a, b) => String(a.awb).localeCompare(String(b.awb)));
  const bodyRows = rows.map((r, i) => {
    const stage = stageOf(r, now);
    return `<tr style="background:${i % 2 ? '#f7f9fb' : '#ffffff'};">
      ${td(r.awb, 'font-weight:bold;white-space:nowrap;')}${td(refOf(r))}${td(courierGroupNameOf(r))}
      ${td(destinationOf(r))}
      <td style="padding:7px 8px;border:1px solid #d7dee6;background:${STAGE_BG[stage] || '#eeeeee'};white-space:nowrap;"><b>${escapeHtml(stage)}</b></td>
      ${td(r.status || 'Status awaited')}${td(r.location || '-')}${td(fmtDateTime(r.lastScanAt))}${td(fmtDate(r.expectedDate))}
    </tr>`;
  });
  const counts = group.counts || {};
  const html = htmlShell({
    title: `Shipment status MIS — ${group.name}`,
    subtitle: `Dear ${group.name} team,`,
    intro: `Please find below the evening shipment status for your <b>${rows.length} ticket AWB(s)</b> — the AWBs with an open support ticket raised by your team — as on <b>${escapeHtml(fmtIstDate(dateIst))}</b> (active shipments, plus shipments delivered today).${testNote ? `<br/><b>${escapeHtml(testNote)}</b>` : ''}`,
    summaryHtml: summaryChips([['Total AWBs', rows.length], ...Object.entries(counts)]),
    tableHtml: tableHtml(['AWB', 'Order / Ref', 'Courier', 'Destination', 'Stage', 'Status', 'Location', 'Last scan', 'Expected delivery'], bodyRows),
    footer: 'For any shipment query, please reply to this mail with the AWB number and our support team will update you.',
  });
  const text = [
    `FR U Logistics — Shipment status MIS for ${group.name}: your ticket AWB(s) (${fmtIstDate(dateIst)})`,
    'AWBs with an open support ticket raised by your team (active, plus delivered today).',
    ...(testNote ? [testNote] : []),
    `Total AWBs: ${rows.length} (${Object.entries(counts).map(([k, n]) => `${k}: ${n}`).join(', ')})`,
    '',
    'AWB | Order/Ref | Courier | Destination | Stage | Status | Location | Last scan | Expected',
    ...rows.map(r => [r.awb, refOf(r), courierGroupNameOf(r), destinationOf(r), stageOf(r, now),
      r.status || 'Status awaited', r.location || '-', fmtDateTime(r.lastScanAt), fmtDate(r.expectedDate)].join(' | ')),
    '',
    'For any shipment query, please reply with the AWB number.',
    'FR U Logistics · care@frulogistics.com',
  ].join('\n');
  return { subject: group.subject, html, text };
}

export function buildCourierMail(group, { dateIst, now = Date.now(), testNote = '' } = {}) {
  const rows = [...group.rows].sort((a, b) =>
    (overdueDays(b, now) || 0) - (overdueDays(a, now) || 0) || String(a.awb).localeCompare(String(b.awb)));
  const bodyRows = rows.map((r, i) => {
    const issue = (r._issues || courierIssues(r, now)).map(x => x.label).join(', ');
    const overdue = overdueDays(r, now);
    const age = ageDays(r, now);
    return `<tr style="background:${i % 2 ? '#f7f9fb' : '#ffffff'};">
      ${td(r.awb, 'font-weight:bold;white-space:nowrap;')}${td(clientNameOf(r))}${td(refOf(r))}
      ${td(destinationOf(r))}
      <td style="padding:7px 8px;border:1px solid #d7dee6;background:#f7ecd9;"><b>${escapeHtml(issue)}</b></td>
      ${td(r.status || 'No status')}${td(r.location || '-')}${td(fmtDateTime(r.lastScanAt))}
      ${td(fmtDate(r.expectedDate))}
      ${td([age != null ? `${age}d old` : '', overdue ? `${overdue}d overdue` : ''].filter(Boolean).join(' · ') || '-')}
    </tr>`;
  });
  const html = htmlShell({
    title: `Action required — delayed / anomaly AWBs with ${group.name}`,
    subtitle: `Dear ${group.name} team,`,
    intro: `The following <b>${rows.length} AWB(s)</b> booked through FR U Logistics need your urgent attention as on <b>${escapeHtml(fmtIstDate(dateIst))}</b>. Please check each AWB, <b>share the reason for the delay / issue</b>, and confirm the <b>corrective action and resolution timeline</b> by replying to this mail.${testNote ? `<br/><b>${escapeHtml(testNote)}</b>` : ''}`,
    summaryHtml: summaryChips([['Total AWBs', rows.length], ...Object.entries(group.issueCounts || {})]),
    tableHtml: tableHtml(['AWB', 'Client', 'Order / Ref', 'Destination', 'Issue', 'Status', 'Location', 'Last scan', 'Expected delivery', 'Age'], bodyRows),
    footer: 'Please prioritise NDR reattempts, RTO decisions and exception cases, and update the latest scan/status for every AWB listed above. If any AWB is already resolved, please confirm the current status in your reply.',
  });
  const text = [
    `FR U Logistics — Action required: ${rows.length} delayed / anomaly AWB(s) with ${group.name} (${fmtIstDate(dateIst)})`,
    ...(testNote ? [testNote] : []),
    'Please check each AWB, share the reason for the delay / issue, and confirm corrective action and resolution timeline by replying to this mail.',
    '',
    'AWB | Client | Order/Ref | Destination | Issue | Status | Location | Last scan | Expected | Age',
    ...rows.map(r => {
      const overdue = overdueDays(r, now); const age = ageDays(r, now);
      return [r.awb, clientNameOf(r), refOf(r), destinationOf(r),
        (r._issues || courierIssues(r, now)).map(x => x.label).join(', '),
        r.status || 'No status', r.location || '-', fmtDateTime(r.lastScanAt), fmtDate(r.expectedDate),
        [age != null ? `${age}d old` : '', overdue ? `${overdue}d overdue` : ''].filter(Boolean).join(' · ') || '-'].join(' | ');
    }),
    '',
    'Please prioritise NDR reattempts, RTO decisions and exception cases, and update the latest scan/status for every AWB above.',
    'FR U Logistics · care@frulogistics.com',
  ].join('\n');
  return { subject: group.subject, html, text };
}

// ---- sending with duplicate guard ----
export function mailRunKey({ dateIst, type, groupKey, recipient }) {
  return [dateIst, type, groupKey, normalizeName(recipient)].join('|');
}
const runIdFor = (key, force) => 'em-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)
  + (force ? '-' + Date.now().toString(36) : '');

// Core executor with injectable sender/recorder so tests never send mail.
export async function executeEveningPlan(plan, {
  mode = 'test', force = false, forceLive = false, now = Date.now(),
  sendOne, findRun, recordRun,
} = {}) {
  const settings = plan.settings;
  const result = {
    ok: true, mode, dateIst: plan.dateIst, blocked: false, reason: '',
    sent: [], failed: [], skipped: [], duplicates: [],
    totals: plan.totals, missingClients: plan.missingClients, missingCouriers: plan.missingCouriers,
  };
  if (mode === 'live' && !settings.enabled && !forceLive) {
    return { ...result, ok: false, blocked: true,
      reason: 'Evening mails are OFF. Enable them in AWB Master > Evening Mails after a successful test, or use Send live now.' };
  }
  if (mode === 'test' && !parseEmails(settings.testEmail).valid.length) {
    return { ...result, ok: false, blocked: true, reason: 'Set a valid test email first (AWB Master > Evening Mails).' };
  }
  const groups = [
    ...plan.clientGroups.map(g => ({ ...g, build: buildClientMail })),
    ...plan.courierGroups.map(g => ({ ...g, build: buildCourierMail })),
  ];
  for (const group of groups) {
    if (!group.enabled) { result.skipped.push({ type: group.type, name: group.name, reason: 'contact disabled' }); continue; }
    if (mode === 'live' && group.missing) {
      result.skipped.push({ type: group.type, name: group.name, reason: 'no email contact saved' }); continue;
    }
    const intended = group.email || '(no contact saved yet)';
    const recipient = mode === 'test' ? settings.testEmail : group.email;
    const key = mailRunKey({ dateIst: plan.dateIst, type: group.type, groupKey: group.key, recipient });
    const existing = !force && findRun ? await findRun(key) : null;
    if (existing && existing.status === 'sent') {
      result.duplicates.push({ type: group.type, name: group.name, recipient, reason: 'already sent today' });
      continue;
    }
    const testNote = mode === 'test'
      ? `TEST MAIL — intended recipient: ${intended} (${group.type === 'client' ? 'client MIS' : 'courier chasing'} for ${group.name}). Not sent to them.` : '';
    const mail = group.build(group, { dateIst: plan.dateIst, now, testNote });
    const run = {
      id: runIdFor(key, force), key, dateIst: plan.dateIst, type: group.type, mode,
      groupKey: group.key, groupName: group.name, recipient, intendedRecipient: intended,
      subject: (mode === 'test' ? '[TEST] ' : '') + mail.subject,
      awbCount: group.awbCount, status: 'sending', error: '', at: new Date(now).toISOString(),
    };
    try {
      await sendOne({
        to: recipient,
        cc: mode === 'live' ? settings.cc : '',
        subject: run.subject, text: mail.text, html: mail.html,
      });
      run.status = 'sent';
      result.sent.push({ type: group.type, name: group.name, recipient, awbCount: group.awbCount });
    } catch (e) {
      run.status = 'failed'; run.error = String(e?.message || e).slice(0, 300);
      result.failed.push({ type: group.type, name: group.name, recipient, error: run.error });
    }
    if (recordRun) await recordRun(run, existing);
  }
  result.ok = result.failed.length === 0;
  return result;
}


