import { list, insert, update, addAudit, ensureIndex } from './db';
import { ensureSeed } from './seed';
import { resolveAssignee } from './tickets';
import { trackShipmentsBulk } from './courier';
import { deriveStage, detectAnomalies, dailyUploadState, ANOMALY, istNowParts } from './awb-core';

export const isAwbManager = (user) => Boolean(user && ['admin', 'manager'].includes(user.role));
export const cutoffHour = () => {
  const n = Number(process.env.AWB_UPLOAD_CUTOFF_HOUR);
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : 12;
};

let indexTried = false;
async function ensureAwbIndex() {
  if (indexTried) return; indexTried = true;
  try { await ensureIndex('awb_master', { awb: 1 }, { unique: true }); } catch {}
}

const isProactive = (t) => t && !t.deletedAt && (t.source === 'AWB Watch' || (t.tags || []).includes('PROACTIVE'));
const ticketOpen = (t) => !['Closed', 'Sent'].includes(t.status);

export async function awbOverview() {
  await ensureSeed(); await ensureAwbIndex();
  const [rows, batches, tickets, users] = await Promise.all([
    list('awb_master'), list('awb_uploads'), list('tickets'), list('users')]);
  const nameOf = (id) => users.find(u => u.id === id)?.name || (id ? id : 'Unassigned');
  const proactive = tickets.filter(isProactive);
  const byAwb = {};
  for (const t of proactive) (byAwb[t.proactiveAwb || t.awb] ||= []).push(t);
  const enriched = rows.map(r => {
    const linked = (byAwb[r.awb] || []).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const open = linked.find(t => ticketOpen(t) && !t.ignoredAt);
    const ignoredOpen = linked.find(t => ticketOpen(t) && t.ignoredAt);
    const latest = open || ignoredOpen || linked[0] || null;
    return { ...r,
      ticketState: open ? 'unsolved' : ignoredOpen ? 'ignored' : latest ? 'resolved' : 'none',
      ticketId: (open || latest)?.id || '',
      ticketAnomaly: (open || latest)?.anomalyType || '',
      ticketAssignee: (open || latest) ? nameOf((open || latest).assigneeId) : '',
      ticketStatus: (open || latest)?.status || '',
      ticketResolvedAt: !open && !ignoredOpen && latest ? (latest.closedAt || latest.updatedAt || '') : '',
      ticketResolvedBy: !open && latest ? nameOf(latest.completedBy) : '',
    };
  }).sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
  const stageCounts = {};
  for (const r of enriched) stageCounts[r.stage || 'Unknown'] = (stageCounts[r.stage || 'Unknown'] || 0) + 1;
  const ticketView = (t) => ({ id: t.id, awb: t.proactiveAwb || t.awb, anomalyType: t.anomalyType || '',
    category: t.category, status: t.status, priority: t.priority, assignee: nameOf(t.assigneeId),
    client: t.client, createdAt: t.createdAt, closedAt: t.closedAt || '', completedBy: t.completedBy ? nameOf(t.completedBy) : '' });
  const unsolved = proactive.filter(t => ticketOpen(t) && !t.ignoredAt).map(ticketView)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const resolved = proactive.filter(t => !ticketOpen(t) && !t.ignoredAt).map(ticketView)
    .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
  return { rows: enriched, batches: batches.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 30),
    stageCounts, alert: dailyUploadState(batches, Date.now(), cutoffHour()),
    proactive: { unsolved, resolved, unsolvedCount: unsolved.length, resolvedCount: resolved.length } };
}

export async function importAwbRecords(records, parseErrors, { fileName = 'paste', user }) {
  await ensureSeed(); await ensureAwbIndex();
  const existing = new Set((await list('awb_master')).map(r => r.awb));
  const seenInFile = new Set();
  let inserted = 0, duplicates = 0;
  const errors = [...(parseErrors || [])];
  const now = new Date().toISOString();
  const newRows = [];
  for (const rec of records) {
    if (existing.has(rec.awb) || seenInFile.has(rec.awb)) { duplicates++; continue; }
    seenInFile.add(rec.awb);
    const { _row, ...fields } = rec;
    const row = { id: 'awb-' + rec.awb, ...fields,
      status: '', stage: 'Unknown', location: '', instruction: '',
      lastScanAt: '', lastCheckedAt: '', trackingDemo: false, trackingNote: '',
      history: [], createdAt: now, updatedAt: now, uploadedBy: user?.email || '' };
    row.stage = deriveStage(row);
    try { await insert('awb_master', row); inserted++; newRows.push(row); }
    catch { duplicates++; } // unique index race = duplicate
  }
  const batch = { id: 'upl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    fileName, at: now, dateIst: istNowParts().date, uploadedBy: user?.email || '',
    totalRows: records.length + (parseErrors?.length || 0), inserted, duplicates, errorCount: errors.length };
  await insert('awb_uploads', batch);
  await addAudit(user, 'awb-import', '', `${fileName}: ${inserted} inserted, ${duplicates} duplicates, ${errors.length} errors`);
  // Anomaly check on fresh rows too (e.g. expected date already passed).
  let ticketsCreated = 0;
  for (const row of newRows) ticketsCreated += (await raiseAnomalies(row)).length;
  return { inserted, duplicates, errors, batch, ticketsCreated };
}

export async function raiseAnomalies(row, now = Date.now()) {
  const types = detectAnomalies(row, now);
  if (!types.length) return [];
  const tickets = await list('tickets');
  const created = [];
  for (const type of types) {
    const open = tickets.find(t => isProactive(t) && (t.proactiveAwb || t.awb) === row.awb
      && t.anomalyType === type && ticketOpen(t));
    if (open) continue;
    const meta = ANOMALY[type];
    const assigneeId = await resolveAssignee(meta.category, 95);
    const at = new Date(now).toISOString();
    const reason = {
      delayed: `Expected delivery date ${row.expectedDate} has passed and parcel is not delivered (stage: ${row.stage}).`,
      stuck: `No courier scan movement for over 48 hours. Last scan: ${row.lastScanAt || row.bookingDate || 'unknown'}.`,
      ndr: `Courier reported NDR: ${row.status || 'delivery attempt failed'}.`,
      rto: `Courier reported RTO / return: ${row.status || ''}.`,
      exception: `Courier reported exception: ${row.status || ''}.`,
    }[type];
    const message = `PROACTIVE AWB WATCH (${meta.label})\nAWB: ${row.awb}\nClient: ${row.client || '-'}\nVendor: ${row.vendor || '-'} (${row.serviceType || 'C2C'})${row.trackingAccount ? ' | Answered by: ' + row.trackingAccount : ''}\nStage: ${row.stage} | Status: ${row.status || 'not tracked yet'}\nLast scan: ${row.lastScanAt || '-'} ${row.location ? 'at ' + row.location : ''}\nExpected delivery: ${row.expectedDate || '-'}\nDestination: ${row.destination || '-'} ${row.destinationPincode || ''}\nReason: ${reason}\nSuggested action: ${meta.action}`;
    const ticket = {
      id: 'TKT-' + Date.now().toString().slice(-8) + Math.floor(Math.random() * 90 + 10),
      channel: 'AWB Watch', source: 'AWB Watch', proactive: true, proactiveAwb: row.awb, anomalyType: type,
      client: row.client || row.consignee || 'AWB Watch', phone: row.phone || '', email: row.email || '',
      subject: `AWB Watch ${meta.label}: ${row.awb}`, threadId: '',
      awb: row.awb, partner: row.trackingCourier || row.vendor || 'Delhivery', serviceType: row.serviceType || 'C2C',
      category: meta.category, confidence: 95, tags: ['PROACTIVE', 'AWB WATCH', meta.label.toUpperCase()],
      priority: meta.priority, message, summary: `Proactive ${meta.label} alert for AWB ${row.awb} (${row.client || 'client unknown'}). ${reason}`,
      suggestedAction: meta.action, assigneeId, status: 'Waiting',
      messages: [{ from: 'system', text: message, at, messageId: '' }],
      notes: [{ at, by: 'AWB Watch', email: '', text: 'Internal proactive alert. Nothing has been sent to the customer. ' + meta.action }],
      shipment: row.status ? { status: row.status, location: row.location || '', instruction: row.instruction || '',
        scanTime: row.lastScanAt || '', expectedDate: row.expectedDate || '', demo: Boolean(row.trackingDemo), note: row.trackingNote || '',
        courierPartner: row.trackingCourier || '', accountLabel: row.trackingAccount || '', sourceApi: row.trackingSource || '' } : null,
      sentMessage: '', deletedAt: '', ignoredAt: '', ignoredBy: '', ignoreReason: '', closedAt: '', completedBy: '',
      history: [{ at, actor: 'system', action: 'proactive-created', details: `${meta.label} -> ${assigneeId || 'unassigned'}` }],
      createdAt: at, updatedAt: at, replyWindowExpiresAt: '',
    };
    await insert('tickets', ticket);
    tickets.push(ticket);
    created.push(ticket.id);
    await addAudit('system', 'proactive-ticket-created', ticket.id, `${row.awb} ${type}`);
  }
  return created;
}

export async function refreshAwbRows({ awb = '', limit = 300, actor = 'system' } = {}) {
  await ensureSeed(); await ensureAwbIndex();
  let rows = await list('awb_master');
  if (awb) rows = rows.filter(r => r.awb === String(awb).toUpperCase());
  else rows = rows.filter(r => r.stage !== 'Delivered')
    .sort((a, b) => String(a.lastCheckedAt || '').localeCompare(String(b.lastCheckedAt || ''))).slice(0, limit);
  let checked = 0, updated = 0, ticketsCreated = 0, demo = 0, failed = 0, notFound = 0;
  // One shared multi-courier service: pattern routing (36 Delhivery first,
  // 15 Xpressbees 1/2 first, D1/X1 DTDC first, Xpressbees B2B by
  // vendor/type hint or 11/15-digit length, never 91/95 prefix) with
  // fallback across every configured account.
  // Xpressbees refresh uses the verified per-AWB audit log (bulk endpoint
  // shape unverified); concurrency 3 inside trackShipmentsBulk.
  const results = await trackShipmentsBulk(rows.map(r => ({
    awb: r.awb, vendor: r.vendor || '', partnerHint: r.vendor || '', serviceType: r.serviceType || 'C2C',
  })));
  for (const row of rows) {
    checked++;
    try {
      const s = results.get(String(row.awb).toUpperCase().replace(/[\s-]/g, ''));
      if (!s || s.error) { failed++; continue; }
      const nowIso = new Date().toISOString();
      let patch;
      if (s.demo) {
        demo++;
        patch = { trackingDemo: true, trackingNote: s.note || '', trackingOutcome: 'demo',
          lastCheckedAt: nowIso, updatedAt: nowIso };
      } else if (!s.found) {
        // Not found / all accounts errored: keep last known status, never
        // raise anomaly tickets from this.
        if (s.outcome === 'not_found') notFound++; else failed++;
        patch = { trackingDemo: false, trackingNote: s.note || '', trackingOutcome: s.outcome || 'error',
          trackingAttempts: s.attempts || [], lastCheckedAt: nowIso, updatedAt: nowIso };
      } else {
        patch = {
          status: s.status,
          location: s.location || '',
          instruction: s.instruction || '',
          lastScanAt: s.scanTime || row.lastScanAt || '',
          expectedDate: s.expectedDate ? String(s.expectedDate).slice(0, 10) : row.expectedDate || '',
          trackingDemo: false, trackingNote: s.note || '', trackingOutcome: 'found',
          ...(Array.isArray(s.scanHistory) && s.scanHistory.length ? { scanHistory: s.scanHistory.slice(-30) } : {}),
          trackingCourier: s.courierPartner || '', trackingAccount: s.accountLabel || '',
          trackingSource: s.sourceApi || '', trackingAttempts: s.attempts || [],
          lastCheckedAt: nowIso, updatedAt: nowIso,
        };
        if (s.status && s.status !== row.status) {
          patch.history = [...(row.history || []), { at: nowIso, status: s.status,
            location: s.location || '', scanTime: s.scanTime || '',
            courier: s.courierPartner || '', account: s.accountLabel || '' }].slice(-30);
          updated++;
        }
      }
      patch.stage = deriveStage({ ...row, ...patch });
      // Courier-supplied stage (e.g. DTDC strAction/strCode mapping) wins,
      // except Delayed (expected date passed) which deriveStage owns.
      if (s?.found && s.stage && patch.stage !== 'Delayed') patch.stage = s.stage;
      const saved = await update('awb_master', row.id, patch);
      if (saved && s.found && !saved.trackingDemo) ticketsCreated += (await raiseAnomalies(saved)).length;
    } catch { failed++; }
  }
  await addAudit(actor, 'awb-refresh', '', `${checked} checked, ${updated} status changes, ${notFound} not found, ${ticketsCreated} proactive tickets`);
  return { checked, updated, ticketsCreated, demo, failed, notFound,
    note: demo ? 'Some rows returned demo status because no courier API is configured; no anomaly tickets were raised from demo data.'
      : notFound ? `${notFound} AWB(s) not found on any configured courier account; no anomaly tickets raised for those.` : '' };
}
