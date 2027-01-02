import { list, insert, update, removeMany, addAudit, ensureIndex } from './db.js';
import { ensureSeed } from './seed.js';
import { resolveAssignee } from './tickets.js';
import { trackShipmentsBulk } from './courier.js';
import { correctedStage, deriveStage, detectAnomalies, dailyUploadState, ANOMALY, istNowParts } from './awb-core.js';
import { extractBlueDartAwbs, normalizeBlueDartUpdate, isBlueDartRow, blueDartWebhookPayload,
  blueDartBulkResultRow, summarizeBlueDartBulkJob } from './bluedart-core.js';
import crypto from 'crypto';
import { isProactiveTicket, PROACTIVE_QUEUE_SECTION } from './ticket-sections.js';
import { courierForAwb } from './email-filter.js';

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

const isProactive = (t) => t && !t.deletedAt && isProactiveTicket(t);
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
    return { ...r, stage: correctedStage(r),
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
  for (const r of enriched) stageCounts[r.stage] = (stageCounts[r.stage] || 0) + 1;
  const ticketView = (t) => ({ id: t.id, awb: t.proactiveAwb || t.awb, anomalyType: t.anomalyType || '',
    category: t.category, status: t.status, priority: t.priority, assignee: nameOf(t.assigneeId),
    client: t.client, createdAt: t.createdAt, closedAt: t.closedAt || '', completedBy: t.completedBy ? nameOf(t.completedBy) : '' });
  const unsolved = proactive.filter(t => ticketOpen(t) && !t.ignoredAt).map(ticketView)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const resolved = proactive.filter(t => !ticketOpen(t) && !t.ignoredAt).map(ticketView)
    .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')));
  const bdRows = enriched.filter(isBlueDartRow);
  const bdPending = bdRows.filter(r => r.detailsPending);
  const bluedart = {
    total: bdRows.length,
    pending: bdPending.length,
    pendingAwbs: bdPending.map(r => r.awb).slice(0, 100),
    stalePending: bdPending.filter(r => Date.now() - new Date(r.createdAt || 0).getTime() > 3600000).length,
    agentWebhookConfigured: Boolean(process.env.BLUEDART_AGENT_WEBHOOK),
    agentSecretConfigured: Boolean(process.env.BLUEDART_AGENT_SECRET),
    lastAgentUpdateAt: bdRows.map(r => r.agentUpdatedAt || '').sort().pop() || '',
  };
  return { rows: enriched, bluedart, batches: batches.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 30),
    stageCounts, alert: dailyUploadState(batches, Date.now(), cutoffHour()),
    proactive: { unsolved, resolved, unsolvedCount: unsolved.length, resolvedCount: resolved.length } };
}

export async function importAwbRecords(records, parseErrors, { fileName = 'paste', user }) {
  await ensureSeed(); await ensureAwbIndex();
  const existingRows = await list('awb_master');
  const existing = new Set(existingRows.map(r => r.awb));
  const existingByAwb = new Map(existingRows.map(r => [r.awb, r]));
  let updatedExisting = 0;
  const seenInFile = new Set();
  let inserted = 0, duplicates = 0;
  const errors = [...(parseErrors || [])];
  const now = new Date().toISOString();
  const newRows = [];
  const batchId = 'upl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  for (const rec of records) {
    if (existing.has(rec.awb) || seenInFile.has(rec.awb)) {
      duplicates++;
      // Master file is primary ownership source: refresh client/orderNo
      // on the existing row (e.g. Blue Dart paste row later in master
      // file, client name comes from the file). The strict 3-column
      // import carries no vendor/status/tracking/lot fields, and those
      // are never overwritten here even if a caller passes defaults:
      // status, stage, location, scan/check times, history, proactive
      // ticket links, batch/lot and vendor all stay as they were.
      const cur = existingByAwb.get(rec.awb);
      if (cur && !seenInFile.has(rec.awb)) {
        const patch = {};
        for (const k of ['client', 'clientName', 'orderNo']) {
          const v = rec[k];
          if (v !== '' && v != null) patch[k] = v;
        }
        if (patch.client && !patch.clientName) patch.clientName = patch.client;
        if (patch.clientName && !patch.client) patch.client = patch.clientName;
        if (Object.keys(patch).length) {
          const saved = await update('awb_master', cur.id, { ...patch, masterFileName: fileName,
            updatedAt: new Date().toISOString() });
          if (saved) existingByAwb.set(rec.awb, saved);
          updatedExisting++;
        }
      }
      seenInFile.add(rec.awb);
      continue;
    }
    seenInFile.add(rec.awb);
    const { _row, ...fields } = rec;
    // New rows only: defaults for everything the strict 3-column file
    // does not import. Vendor is inferred from the AWB pattern (36
    // Delhivery, 15 Xpressbees, D1/X1 DTDC, 9-digit Delhivery LR),
    // falling back to the previous Delhivery default. Existing rows
    // above never receive these defaults. Client email is not imported
    // from new files (extra columns ignored); evening-mail contacts
    // live in saved settings and are untouched.
    const row = { id: 'awb-' + rec.awb,
      orderNo: '', client: '', clientName: '',
      vendor: courierForAwb(rec.awb) || 'Delhivery', serviceType: 'C2C',
      bookingDate: '', destination: '', destinationPincode: '',
      consignee: '', phone: '', email: '', clientEmail: '',
      codAmount: null, value: null, expectedDate: '',
      ...fields,
      clientName: fields.clientName || fields.client || '',
      client: fields.client || fields.clientName || '',
      status: '', stage: 'Unknown', location: '', instruction: '',
      lastScanAt: '', lastCheckedAt: '', trackingDemo: false, trackingNote: '',
      history: [], createdAt: now, updatedAt: now, uploadedBy: user?.email || '', batchId, batchFileName: fileName };
    row.stage = deriveStage(row);
    try { await insert('awb_master', row); inserted++; newRows.push(row); }
    catch { duplicates++; } // unique index race = duplicate
  }
  const batch = { id: batchId,
    fileName, at: now, dateIst: istNowParts().date, uploadedBy: user?.email || '',
    totalRows: records.length + (parseErrors?.length || 0), inserted, duplicates, errorCount: errors.length,
    awbs: newRows.map(r => r.awb) };
  await insert('awb_uploads', batch);
  await addAudit(user, 'awb-import', '', `${fileName}: ${inserted} inserted, ${duplicates} duplicates, ${errors.length} errors`);
  // Anomaly check on fresh rows too (e.g. expected date already passed).
  let ticketsCreated = 0;
  for (const row of newRows) ticketsCreated += (await raiseAnomalies(row)).length;
  return { inserted, duplicates, updatedExisting, errors, batch, ticketsCreated };
}

// ---- Lot deletion: PERMANENT (Admin/Manager only, route-enforced) ----
// Preview + confirm deletes the lot's AWB Master rows (all lot AWBs) and
// PERMANENTLY deletes every ticket whose AWBs are solely from this lot —
// customer + proactive, any status, including Sent / Closed / ignored /
// already in Trash. They do not go to Trash and cannot be restored, and
// they can never appear in a future evening MIS (master row + ticket are
// both gone). A ticket that also contains another lot's AWB is kept: the
// deleted lot's AWBs are stripped from its awbs[] / log association and
// its primary AWB is moved to a remaining AWB. WhatsApp conversation
// history is NOT deleted, and mail_runs history is kept untouched.
export const normalizeAwb = (v) => String(v || '').trim().toUpperCase().replace(/[\s-]/g, '');
export function ticketAwbs(t) {
  const raw = [t?.proactiveAwb, t?.awb, ...(Array.isArray(t?.awbs) ? t.awbs : [])];
  return [...new Set(raw.map(normalizeAwb).filter(a => a && a !== 'AWBPENDING'))];
}
export function classifyLotTickets(tickets, lotAwbs) {
  const lot = new Set((lotAwbs || []).map(normalizeAwb).filter(Boolean));
  const toDelete = [], keptMultiLot = [], alreadyTrashed = [];
  for (const t of tickets || []) {
    const awbs = ticketAwbs(t);
    if (!awbs.length || !awbs.some(a => lot.has(a))) continue;
    if (!awbs.every(a => lot.has(a))) { keptMultiLot.push(t); continue; }
    toDelete.push(t);
    if (t.deletedAt) alreadyTrashed.push(t);
  }
  return { toDelete, keptMultiLot, alreadyTrashed };
}
// Strip lot AWBs from a kept multi-lot ticket. Message text/history is
// conversation history and stays; only the AWB association is removed.
export function stripLotAwbsFromTicket(t, lotAwbs, now = new Date().toISOString(), actor = '') {
  const lot = new Set((lotAwbs || []).map(normalizeAwb).filter(Boolean));
  const remaining = ticketAwbs(t).filter(a => !lot.has(a));
  const stripEntry = (e) => {
    if (!e || typeof e !== 'object') return e;
    const entryAwbs = [e.awb, ...(Array.isArray(e.awbs) ? e.awbs : [])]
      .map(normalizeAwb).filter(a => a && a !== 'AWBPENDING');
    if (!entryAwbs.some(a => lot.has(a))) return e;
    const kept = entryAwbs.filter(a => !lot.has(a));
    return { ...e, awb: kept[0] || '', awbs: kept };
  };
  const proactive = isProactiveTicket(t);
  const patch = {
    awbs: remaining,
    awb: remaining[0] || 'AWB pending',
    awbCount: remaining.length,
    queueSection: proactive ? PROACTIVE_QUEUE_SECTION
      : remaining.length >= 2 ? 'multi-awb' : remaining.length === 1 ? 'main' : 'no-awb',
    updatedAt: now,
  };
  if (t.proactiveAwb) patch.proactiveAwb = remaining.includes(normalizeAwb(t.proactiveAwb))
    ? t.proactiveAwb : (remaining[0] || '');
  if (Array.isArray(t.tags) && remaining.length < 2) {
    patch.tags = t.tags.filter(tag => String(tag).toUpperCase() !== 'MULTI-AWB');
  }
  if (Array.isArray(t.messages)) patch.messages = t.messages.map(stripEntry);
  if (Array.isArray(t.conversationLog)) patch.conversationLog = t.conversationLog.map(stripEntry);
  patch.history = [...(t.history || []), { at: now, actor: actor || 'system',
    action: 'lot-awbs-removed',
    details: `AWB lot deleted permanently; removed lot AWB(s) from this ticket, kept for: ${remaining.join(', ') || 'none'}` }];
  return patch;
}
async function lotContext(batchId) {
  await ensureSeed();
  const [batches, rows, tickets] = await Promise.all([
    list('awb_uploads'), list('awb_master'), list('tickets')]);
  const batch = batches.find(b => b.id === batchId);
  if (!batch) return { error: 'Lot not found' };
  const batchAwbs = (batch.awbs || []).map(normalizeAwb).filter(Boolean);
  const target = rows.filter(r => r.batchId === batchId ||
    batchAwbs.includes(normalizeAwb(r.awb)));
  const lotAwbs = [...new Set([...batchAwbs, ...target.map(r => normalizeAwb(r.awb))])];
  const classified = classifyLotTickets(tickets, lotAwbs);
  return { batch, rows, target, lotAwbs, ...classified,
    limitation: lotAwbs.length ? '' :
      'Old lot has no saved AWB list and no matching AWB Master rows, so linked tickets cannot be identified and were not guessed.' };
}
export async function previewRemoveAwbLot(batchId) {
  const ctx = await lotContext(batchId);
  if (ctx.error) return { error: ctx.error };
  return { fileName: ctx.batch.fileName, lotAwbCount: ctx.lotAwbs.length,
    rowsToRemove: ctx.target.length,
    ticketsToDelete: ctx.toDelete.length,
    customerTicketsToDelete: ctx.toDelete.filter(t => !isProactiveTicket(t)).length,
    proactiveTicketsToDelete: ctx.toDelete.filter(t => isProactiveTicket(t)).length,
    ticketsKeptMultiLot: ctx.keptMultiLot.length,
    ticketsAlreadyTrashed: ctx.alreadyTrashed.length,
    permanent: true,
    limitation: ctx.limitation };
}
export async function removeAwbLot(batchId, user) {
  const ctx = await lotContext(batchId);
  if (ctx.error) return { removedRows: 0, removedBatch: 0, error: ctx.error };
  const now = new Date().toISOString();
  // Kept multi-lot tickets: strip this lot's AWBs, keep the ticket.
  let multiLotUpdated = 0;
  for (const t of ctx.keptMultiLot) {
    await update('tickets', t.id,
      stripLotAwbsFromTicket(t, ctx.lotAwbs, now, user?.email || ''));
    multiLotUpdated++;
  }
  // Solely-lot tickets: permanently deleted (not Trash), any status.
  const ticketsDeleted = await removeMany('tickets', ctx.toDelete.map(t => t.id));
  // Clean stale proactive/day state pointing at deleted tickets.
  // Conversation history (whatsapp_conversations) and mail_runs stay.
  if (ctx.toDelete.length) {
    const gone = new Set(ctx.toDelete.map(t => t.id));
    for (const day of await list('whatsapp_days')) {
      const ids = Array.isArray(day.ticketIds) ? day.ticketIds : [];
      if (ids.some(id => gone.has(id))) {
        await update('whatsapp_days', day.id,
          { ticketIds: ids.filter(id => !gone.has(id)) });
      }
    }
  }
  const removedRows = await removeMany('awb_master', ctx.target.map(r => r.id));
  const removedBatch = await removeMany('awb_uploads', [batchId]);
  await addAudit(user, 'awb-lot-deleted-permanent', '',
    `${ctx.batch.fileName}: ${removedRows} AWB rows permanently deleted, ` +
    `${ticketsDeleted} solely-lot tickets permanently deleted ` +
    `(${ctx.alreadyTrashed.length} were in Trash), ` +
    `${ctx.keptMultiLot.length} multi-lot tickets kept (lot AWBs removed), ` +
    'conversation history and mail_runs kept');
  return { removedRows, removedBatch, fileName: ctx.batch.fileName,
    lotAwbCount: ctx.lotAwbs.length, ticketsDeleted,
    ticketsKeptMultiLot: ctx.keptMultiLot.length, multiLotUpdated,
    ticketsAlreadyTrashed: ctx.alreadyTrashed.length,
    permanent: true,
    limitation: ctx.limitation };
}

// Permanently delete every ticket currently in Trash (deletedAt set).
// Admin/Manager only. Ignored / active tickets are never touched.
export async function clearTrash(user) {
  if (!isAwbManager(user)) return { error: 'Only admin/manager can clear Trash', status: 403 };
  await ensureSeed();
  const tickets = await list('tickets');
  const trashed = tickets.filter(t => t.deletedAt);
  const cleared = await removeMany('tickets', trashed.map(t => t.id));
  await addAudit(user, 'trash-cleared', '', `${cleared} trashed tickets permanently deleted`);
  return { cleared };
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
    const clientLabel = row.clientName || row.client || '-';
    const message = `PROACTIVE AWB WATCH (${meta.label})\nAWB: ${row.awb}\nClient: ${clientLabel}\nVendor: ${row.vendor || '-'} (${row.serviceType || 'C2C'})${row.trackingAccount ? ' | Answered by: ' + row.trackingAccount : ''}${row.referenceNo ? '\nReference No: ' + row.referenceNo : ''}${row.from || row.to ? '\nRoute: ' + (row.from || '-') + ' -> ' + (row.to || row.destination || '-') : ''}\nStage: ${row.stage} | Status: ${row.status || 'not tracked yet'}\nLast scan: ${row.lastScanAt || '-'} ${row.location ? 'at ' + row.location : ''}\nExpected delivery: ${row.expectedDate || '-'}\nDestination: ${row.destination || row.to || '-'} ${row.destinationPincode || ''}\nReason: ${reason}\nSuggested action: ${meta.action}`;
    const ticket = {
      id: 'TKT-' + Date.now().toString().slice(-8) + Math.floor(Math.random() * 90 + 10),
      channel: 'AWB Watch', source: 'AWB Watch', proactive: true, proactiveAwb: row.awb, anomalyType: type,
      queueSection: PROACTIVE_QUEUE_SECTION, awbs: [row.awb], awbCount: 1,
      client: row.clientName || row.client || row.consignee || 'AWB Watch', phone: row.phone || '', email: row.email || '',
      subject: `AWB Watch ${meta.label}: ${row.awb}`, threadId: '',
      awb: row.awb, partner: row.trackingCourier || row.vendor || 'Delhivery', serviceType: row.serviceType || 'C2C',
      category: meta.category, confidence: 95, tags: ['PROACTIVE', 'AWB WATCH', meta.label.toUpperCase()],
      priority: meta.priority, message, summary: `Proactive ${meta.label} alert for AWB ${row.awb} (${row.clientName || row.client || 'client unknown'}${isBlueDartRow(row) ? ', Blue Dart' : ''}). ${reason}`,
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
  let bluedartSkipped = 0, bluedartTrigger = null;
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
  // Blue Dart rows are refreshed by the office-PC portal agent, never by
  // courier APIs (11-digit would otherwise misroute to Xpressbees B2B).
  const bdInScope = rows.filter(isBlueDartRow);
  if (bdInScope.length) {
    bluedartSkipped = bdInScope.length;
    rows = rows.filter(r => !isBlueDartRow(r));
    bluedartTrigger = await triggerBlueDartAgent('refresh');
  }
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
          ...(s.clientName ? { courierClientName: s.clientName } : {}),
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
      // except Delayed (expected date passed) which deriveStage owns, and
      // except a courier Unknown for a real status (deriveStage maps any
      // fetched non-empty status to a real stage, never Unknown).
      if (s?.found && s.stage && s.stage !== 'Unknown' && patch.stage !== 'Delayed') patch.stage = s.stage;
      const saved = await update('awb_master', row.id, patch);
      if (saved && s.found && !saved.trackingDemo) ticketsCreated += (await raiseAnomalies(saved)).length;
    } catch { failed++; }
  }
  await addAudit(actor, 'awb-refresh', '', `${checked} checked, ${updated} status changes, ${notFound} not found, ${ticketsCreated} proactive tickets`);
  return { checked, updated, ticketsCreated, demo, failed, notFound, bluedartSkipped, bluedartTrigger,
    note: demo ? 'Some rows returned demo status because no courier API is configured; no anomaly tickets were raised from demo data.'
      : notFound ? `${notFound} AWB(s) not found on any configured courier account; no anomaly tickets raised for those.` : '' };
}


// ---- Blue Dart paste-import + office-PC agent flow ----
// No usable Blue Dart API (licence mismatch). Manager pastes messy text,
// AWBs are extracted and added with detailsPending=true, the agent is
// triggered IMMEDIATELY (webhook to n8n if configured; the office-PC
// agent also polls the pending endpoint every ~90s, so paste -> pickup
// is ~2 min even without n8n), then hourly via n8n Workflow 06.

export function blueDartAgentAuthorized(req) {
  const secret = process.env.BLUEDART_AGENT_SECRET || '';
  if (!secret) return false;
  const given = req.headers.get('x-agent-secret') || '';
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// A parser bug once stored the label itself ('Customer Name') as the
// client name and cleared detailsPending, stranding the row: Delivered
// rows are never status-due and paste re-import only requeues empty
// clientName. Treat label values as missing so the agent refetches.
const BD_LABEL_VALUES = /^(customer name|client name|shipper name|customer|status|waybill no\.?)$/i;
export function blueDartClientMissing(row) {
  const name = String(row?.clientName || '').trim();
  return !name || BD_LABEL_VALUES.test(name);
}

async function blueDartWork(rows = null) {
  const all = rows || await list('awb_master');
  const bd = all.filter(isBlueDartRow);
  const pending = bd.filter(r => r.detailsPending || blueDartClientMissing(r));
  const hourAgo = Date.now() - 55 * 60000;
  const statusDue = bd.filter(r => !r.detailsPending && !blueDartClientMissing(r) && correctedStage(r) !== 'Delivered'
    && (!r.lastCheckedAt || new Date(r.lastCheckedAt).getTime() < hourAgo));
  return { bd, pending, statusDue };
}


// ---- Blue Dart Bulk Tracking: temporary job queue ----
// Separate from AWB Master paste-import: a bulk job NEVER creates
// tickets and NEVER saves new AWB Master rows. Its AWBs ride the
// existing agent pending/update contract (pending includes them, the
// Agent Hub agent fetches with no code change, update stores results
// on the job). If an AWB already exists in Master its status may be
// updated, but no proactive ticket is raised from bulk. Jobs are
// temporary (24h) and can be removed/cleared from the Bulk Status tab.
export const BLUE_DART_BULK_MAX = 1000;
const BLUE_DART_BULK_TTL_MS = 24 * 3600000;

async function loadBlueDartBulkJobs() {
  const jobs = await list('bluedart_bulk_jobs');
  const expired = jobs.filter(j =>
    Date.now() - new Date(j.createdAt || 0).getTime() > BLUE_DART_BULK_TTL_MS);
  if (expired.length) await removeMany('bluedart_bulk_jobs', expired.map(j => j.id));
  return jobs.filter(j => !expired.includes(j));
}
// Map awb -> [jobs still waiting for that AWB's real status]
function bulkWaitingByAwb(jobs) {
  const map = new Map();
  for (const job of jobs) {
    for (const awb of job.awbs || []) {
      if (job.results?.[awb]?.status || job.errors?.[awb]) continue;
      if (!map.has(awb)) map.set(awb, []);
      map.get(awb).push(job);
    }
  }
  return map;
}
function blueDartMasterState(row) {
  if (!row) return 'none';
  const hourAgo = Date.now() - 55 * 60000;
  const due = isBlueDartRow(row) && (row.detailsPending || blueDartClientMissing(row) ||
    (correctedStage(row) !== 'Delivered' &&
      (!row.lastCheckedAt || new Date(row.lastCheckedAt).getTime() < hourAgo)));
  return due ? 'existing-due' : 'existing-not-due';
}

export async function createBlueDartBulkJob(text, { user, trigger = true, fetchImpl } = {}) {
  await ensureSeed();
  const ext = extractBlueDartAwbs(text);
  if (!ext.awbs.length) {
    return { error: 'No valid 11-digit Blue Dart AWBs found', ...ext };
  }
  if (ext.awbs.length > BLUE_DART_BULK_MAX) {
    return { error: `Max ${BLUE_DART_BULK_MAX} Blue Dart AWBs per bulk job`, ...ext };
  }
  await loadBlueDartBulkJobs(); // prune expired temporary jobs
  const byAwb = new Map((await list('awb_master')).map(r => [r.awb, r]));
  const now = new Date().toISOString();
  const job = {
    id: 'bd-bulk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    kind: 'bluedart-bulk', awbs: ext.awbs,
    found: ext.found, duplicates: ext.duplicates, duplicateAwbs: ext.duplicateAwbs,
    invalid: ext.invalid, invalidCount: ext.invalidCount,
    masterState: Object.fromEntries(ext.awbs.map(a => [a, blueDartMasterState(byAwb.get(a))])),
    results: {}, errors: {}, attempts: {}, servedAt: {},
    createdAt: now, updatedAt: now, lastUpdateAt: '', lastServedAt: '',
    createdBy: user?.email || '', agentTrigger: null,
  };
  await insert('bluedart_bulk_jobs', job);
  await addAudit(user, 'bluedart-bulk-created', '',
    `${ext.awbs.length} AWBs queued (${ext.duplicates} duplicates removed, ${ext.invalidCount} invalid ignored); no tickets, no AWB Master rows`);
  let agentTrigger = null;
  if (trigger) {
    agentTrigger = await triggerBlueDartAgent('bulk-tracking', fetchImpl);
    job.agentTrigger = agentTrigger;
    await update('bluedart_bulk_jobs', job.id, { agentTrigger, updatedAt: new Date().toISOString() });
  }
  return { job: summarizeBlueDartBulkJob(job), agentTrigger };
}

export async function getBlueDartBulkJob(jobId) {
  await ensureSeed();
  const job = (await loadBlueDartBulkJobs()).find(j => j.id === jobId);
  return job ? { job: summarizeBlueDartBulkJob(job) } : { error: 'Bulk job not found (it may have been cleared or expired)' };
}

export async function latestBlueDartBulkJob() {
  await ensureSeed();
  const jobs = (await loadBlueDartBulkJobs())
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { job: jobs.length ? summarizeBlueDartBulkJob(jobs[0]) : null };
}

export async function retryBlueDartBulkJob(jobId, { user, fetchImpl } = {}) {
  await ensureSeed();
  const job = (await loadBlueDartBulkJobs()).find(j => j.id === jobId);
  if (!job) return { error: 'Bulk job not found (it may have been cleared or expired)' };
  // Requeue failed AWBs; received results stay. Nothing is fabricated:
  // retried AWBs go back to queued/checking until a real status arrives.
  const errors = { ...(job.errors || {}) };
  const servedAt = { ...(job.servedAt || {}) };
  let requeued = 0;
  for (const awb of Object.keys(errors)) { delete errors[awb]; delete servedAt[awb]; requeued++; }
  const agentTrigger = await triggerBlueDartAgent('bulk-tracking', fetchImpl);
  const patch = { errors, servedAt, agentTrigger, updatedAt: new Date().toISOString() };
  await update('bluedart_bulk_jobs', job.id, patch);
  await addAudit(user, 'bluedart-bulk-retry', '', `${job.id}: ${requeued} failed AWB(s) requeued`);
  return { job: summarizeBlueDartBulkJob({ ...job, ...patch }), agentTrigger, requeued };
}

export async function clearBlueDartBulkJob(jobId, { user } = {}) {
  await ensureSeed();
  const removed = await removeMany('bluedart_bulk_jobs', [jobId]);
  if (removed) await addAudit(user, 'bluedart-bulk-cleared', '', `${jobId} removed`);
  return { cleared: removed };
}

export async function triggerBlueDartAgent(reason = 'manual', fetchImpl = fetch) {
  const { pending, statusDue } = await blueDartWork();
  const bulkAwbs = [...bulkWaitingByAwb(await loadBlueDartBulkJobs()).keys()];
  const payload = blueDartWebhookPayload({
    pendingAwbs: pending.map(r => r.awb),
    statusAwbs: statusDue.map(r => r.awb),
    bulkAwbs,
    reason,
  });
  const url = process.env.BLUEDART_AGENT_WEBHOOK || '';
  if (!url) {
    return { triggered: false, configured: false, pendingCount: payload.pendingCount, bulkCount: payload.bulkCount,
      statusCount: payload.statusCount,
      note: 'BLUEDART_AGENT_WEBHOOK not configured. Office-PC agent polling will still pick this up within ~2 minutes.' };
  }
  try {
    const res = await fetchImpl(url, { method: 'POST',
      headers: { 'content-type': 'application/json',
        ...(process.env.BLUEDART_AGENT_SECRET ? { 'x-agent-secret': process.env.BLUEDART_AGENT_SECRET } : {}) },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) });
    return { triggered: res.ok, configured: true, httpStatus: res.status,
      pendingCount: payload.pendingCount, bulkCount: payload.bulkCount, statusCount: payload.statusCount,
      note: res.ok ? 'Agent triggered immediately via n8n webhook.'
        : `Agent webhook returned HTTP ${res.status}; office-PC agent polling will still pick this up.` };
  } catch (e) {
    return { triggered: false, configured: true, pendingCount: payload.pendingCount, bulkCount: payload.bulkCount,
      statusCount: payload.statusCount,
      note: 'Agent webhook call failed (' + e.message + '); office-PC agent polling will still pick this up.' };
  }
}

export async function blueDartPreview(text) {
  await ensureSeed();
  const ext = extractBlueDartAwbs(text);
  const existing = new Map((await list('awb_master')).map(r => [r.awb, r]));
  const fresh = ext.awbs.filter(a => !existing.has(a));
  const already = ext.awbs.filter(a => existing.has(a));
  return { ...ext, newAwbs: fresh, existingAwbs: already,
    newCount: fresh.length, existingCount: already.length };
}

export async function importBlueDartPaste(text, { user } = {}) {
  await ensureSeed(); await ensureAwbIndex();
  const ext = extractBlueDartAwbs(text);
  const rows = await list('awb_master');
  const byAwb = new Map(rows.map(r => [r.awb, r]));
  const now = new Date().toISOString();
  let inserted = 0, existing = 0, requeued = 0;
  const insertedAwbs = [];
  for (const awb of ext.awbs) {
    const cur = byAwb.get(awb);
    if (cur) {
      existing++;
      // Existing row without client name: (re)queue for agent details.
      if (blueDartClientMissing(cur) && !cur.detailsPending) {
        await update('awb_master', cur.id, { vendor: 'Blue Dart', source: cur.source || 'Blue Dart paste',
          detailsPending: true, updatedAt: now });
        requeued++;
      } else if (!isBlueDartRow(cur)) {
        await update('awb_master', cur.id, { vendor: 'Blue Dart', updatedAt: now });
      }
      continue;
    }
    const row = { id: 'awb-' + awb, awb, orderNo: '', client: '', clientName: '',
      vendor: 'Blue Dart', serviceType: 'C2C', bookingDate: '', destination: '',
      destinationPincode: '', consignee: '', phone: '', email: '', codAmount: null,
      value: null, expectedDate: '', source: 'Blue Dart paste', detailsPending: true,
      referenceNo: '', from: '', to: '', bdService: '', productType: '', weight: '',
      status: '', stage: 'Unknown', location: '', instruction: '', lastScanAt: '',
      lastCheckedAt: '', trackingDemo: false, trackingNote: 'Blue Dart details pending - agent queued',
      trackingCourier: 'Blue Dart', trackingAccount: 'Corporate portal (agent)',
      trackingSource: 'bluedart-portal-agent', history: [],
      createdAt: now, updatedAt: now, uploadedBy: user?.email || '' };
    try { await insert('awb_master', row); inserted++; insertedAwbs.push(awb); byAwb.set(awb, row); }
    catch { existing++; }
  }
  const batch = { id: 'upl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    fileName: 'Blue Dart paste', at: now, dateIst: istNowParts().date,
    uploadedBy: user?.email || '', totalRows: ext.found, inserted,
    duplicates: ext.duplicates + existing, errorCount: ext.invalidCount };
  await insert('awb_uploads', batch);
  await addAudit(user, 'bluedart-paste-import', '',
    `${ext.found} found, ${inserted} inserted, ${existing} existing, ${ext.duplicates} repeat duplicates, ${ext.invalidCount} ignored numbers`);
  // IMMEDIATE agent trigger (Millie requirement: run as soon as pasted).
  const agentTrigger = await triggerBlueDartAgent('paste-import');
  return { found: ext.found, inserted, insertedAwbs, existing, requeued,
    duplicates: ext.duplicates, duplicateAwbs: ext.duplicateAwbs,
    invalid: ext.invalid, invalidCount: ext.invalidCount, batch, agentTrigger };
}

export async function blueDartPendingForAgent() {
  await ensureSeed();
  const { pending, statusDue } = await blueDartWork();
  const view = (r, mode) => ({ awb: r.awb, mode, clientName: r.clientName || '',
    status: r.status || '', stage: correctedStage(r),
    lastCheckedAt: r.lastCheckedAt || '', createdAt: r.createdAt || '' });
  // Bulk-tracking AWBs join the same pending list (mode 'full') so the
  // existing Agent Hub agent fetches them with no code change. Serving
  // marks them checking on their job; they stay in pending until a real
  // status (or an error) comes back through update.
  const jobs = await loadBlueDartBulkJobs();
  const waiting = bulkWaitingByAwb(jobs);
  const nowIso = new Date().toISOString();
  const touched = new Set();
  for (const [awb, awbJobs] of waiting) {
    for (const job of awbJobs) {
      job.servedAt = { ...(job.servedAt || {}), [awb]: nowIso };
      job.lastServedAt = nowIso;
      touched.add(job);
    }
  }
  for (const job of touched) {
    await update('bluedart_bulk_jobs', job.id,
      { servedAt: job.servedAt, lastServedAt: nowIso, updatedAt: nowIso });
  }
  const pendingViews = pending.map(r => view(r, 'full'));
  const seen = new Set(pendingViews.map(v => v.awb));
  let bulkPendingCount = 0;
  for (const [awb, awbJobs] of waiting) {
    bulkPendingCount++;
    if (seen.has(awb)) {
      const v = pendingViews.find(x => x.awb === awb);
      v.bulk = true; v.bulkJobIds = awbJobs.map(j => j.id);
      continue;
    }
    seen.add(awb);
    pendingViews.push({ awb, mode: 'full', clientName: '', status: '',
      stage: 'Unknown', lastCheckedAt: '', createdAt: awbJobs[0].createdAt,
      bulk: true, bulkJobIds: awbJobs.map(j => j.id) });
  }
  return {
    serverTime: nowIso,
    pending: pendingViews,
    statusDue: statusDue.map(r => view(r, 'status')),
    pendingCount: pendingViews.length, statusDueCount: statusDue.length,
    bulkPendingCount,
    stalePending: pending.filter(r => Date.now() - new Date(r.createdAt || 0).getTime() > 3600000).length,
  };
}

export async function applyBlueDartUpdates(items, { actor = 'bluedart-agent' } = {}) {
  await ensureSeed(); await ensureAwbIndex();
  const rows = await list('awb_master');
  const byAwb = new Map(rows.map(r => [r.awb, r]));
  const jobs = await loadBlueDartBulkJobs();
  const jobsByAwb = new Map();
  for (const job of jobs) {
    for (const awb of job.awbs || []) {
      if (!jobsByAwb.has(awb)) jobsByAwb.set(awb, []);
      jobsByAwb.get(awb).push(job);
    }
  }
  // Persist a bulk outcome on every job waiting for this AWB.
  async function storeBulkOutcome(awbJobs, u, masterRow, nowIso) {
    let stored = 0;
    for (const job of awbJobs) {
      if (job.results?.[u.awb]?.status) continue;
      const patch = { updatedAt: nowIso, lastUpdateAt: nowIso };
      if (u.notFound || u.error) {
        patch.errors = { ...(job.errors || {}),
          [u.awb]: { error: u.error || 'Blue Dart portal: AWB not found', at: nowIso } };
        job.errors = patch.errors;
      } else if (u.status) {
        const resultRow = blueDartBulkResultRow(u, masterRow, nowIso);
        patch.results = { ...(job.results || {}), [u.awb]: resultRow };
        patch.errors = { ...(job.errors || {}) };
        delete patch.errors[u.awb];
        job.results = patch.results; job.errors = patch.errors;
        stored++;
      } else {
        // Agent answered without a status: keep waiting, no placeholder.
        patch.attempts = { ...(job.attempts || {}),
          [u.awb]: { at: nowIso, note: 'Agent returned no status yet' } };
        job.attempts = patch.attempts;
      }
      await update('bluedart_bulk_jobs', job.id, patch);
    }
    return stored;
  }
  let updated = 0, created = 0, notFound = 0, invalid = 0, ticketsCreated = 0;
  let bulkResults = 0, bulkErrors = 0, bulkSuppressedTickets = 0;
  const results = [];
  for (const raw of (Array.isArray(items) ? items : []).slice(0, 500)) {
    const u = normalizeBlueDartUpdate(raw);
    if (!u) { invalid++; results.push({ awb: String(raw?.awb || ''), ok: false, reason: 'invalid AWB' }); continue; }
    const nowIso = new Date().toISOString();
    let row = byAwb.get(u.awb);
    const awbJobs = jobsByAwb.get(u.awb) || [];
    const bulk = awbJobs.length > 0;
    // Bulk never creates tickets: while an AWB is in an active bulk
    // job, its update may refresh an existing Master row's status but
    // raises no proactive ticket. Normal master anomaly handling picks
    // it up on the next regular agent/refresh cycle after the job.
    const suppressTicket = bulk;
    if (!row && bulk) {
      // Bulk-only AWB: route to the job only. No AWB Master row is
      // created and no anomaly/ticket is raised.
      if (u.notFound || u.error) {
        bulkErrors++; notFound++;
        await storeBulkOutcome(awbJobs, u, null, nowIso);
        results.push({ awb: u.awb, ok: false, bulk: true, reason: u.error || 'not found on portal' });
      } else if (u.status) {
        bulkResults += await storeBulkOutcome(awbJobs, u, null, nowIso) ? 1 : 0;
        if (detectAnomalies({ status: u.status, expectedDate: u.expectedDate }).length) bulkSuppressedTickets++;
        const stage = deriveStage({ status: u.status, expectedDate: u.expectedDate });
        results.push({ awb: u.awb, ok: true, bulk: true, clientName: u.clientName || '', stage });
      } else {
        await storeBulkOutcome(awbJobs, u, null, nowIso);
        results.push({ awb: u.awb, ok: false, bulk: true, reason: 'no status returned yet' });
      }
      continue;
    }
    if (!row) {
      // Agent found an AWB not in master (e.g. pasted before deploy): create it.
      row = { id: 'awb-' + u.awb, awb: u.awb, orderNo: '', client: '', clientName: '',
        vendor: 'Blue Dart', serviceType: 'C2C', bookingDate: '', destination: '',
        destinationPincode: '', consignee: '', phone: '', email: '', codAmount: null,
        value: null, expectedDate: '', source: 'Blue Dart paste', detailsPending: true,
        referenceNo: '', from: '', to: '', bdService: '', productType: '', weight: '',
        status: '', stage: 'Unknown', location: '', instruction: '', lastScanAt: '',
        lastCheckedAt: '', trackingDemo: false, trackingNote: '', history: [],
        createdAt: nowIso, updatedAt: nowIso, uploadedBy: 'bluedart-agent' };
      await insert('awb_master', row); created++; byAwb.set(u.awb, row);
    }
    if (u.notFound || u.error) {
      notFound++;
      if (bulk) { bulkErrors++; await storeBulkOutcome(awbJobs, u, row, nowIso); }
      if (!suppressTicket) {
        await update('awb_master', row.id, { lastCheckedAt: nowIso, updatedAt: nowIso,
          trackingNote: u.error || 'Blue Dart portal: AWB not found', agentUpdatedAt: nowIso });
      }
      results.push({ awb: u.awb, ok: false, bulk, reason: u.error || 'not found on portal' });
      continue;
    }
    if (bulk) {
      if (u.status) bulkResults += await storeBulkOutcome(awbJobs, u, row, nowIso) ? 1 : 0;
      else await storeBulkOutcome(awbJobs, u, row, nowIso);
    }
    const patch = {
      vendor: 'Blue Dart', trackingCourier: 'Blue Dart',
      trackingAccount: 'Corporate portal (agent)', trackingSource: 'bluedart-portal-agent',
      trackingDemo: false, trackingOutcome: 'found',
      lastCheckedAt: nowIso, agentUpdatedAt: nowIso, updatedAt: nowIso,
      trackingNote: 'Blue Dart portal via office-PC agent',
    };
    if (u.clientName) {
      patch.portalClientName = u.clientName; // secondary only
      if (!row.client && !row.clientName) { patch.clientName = u.clientName; patch.client = u.clientName; }
      patch.detailsPending = false;
    }
    if (u.referenceNo) { patch.referenceNo = u.referenceNo; patch.orderNo = row.orderNo || u.referenceNo; }
    if (u.service) patch.bdService = u.service;
    if (u.pickupDate) patch.bookingDate = u.pickupDate;
    if (u.from) patch.from = u.from;
    if (u.to) { patch.to = u.to; patch.destination = u.to; }
    if (u.productType) patch.productType = u.productType;
    if (u.weight) patch.weight = u.weight;
    if (u.status) patch.status = u.status;
    if (u.expectedDate) patch.expectedDate = u.expectedDate;
    if (u.location) patch.location = u.location;
    if (u.scanTime) patch.lastScanAt = u.scanTime;
    if (u.deliveredDate && /delivered/i.test(u.status || '')) patch.lastScanAt = patch.lastScanAt || u.deliveredDate;
    if (u.status && u.status !== row.status) {
      patch.history = [...(row.history || []), { at: nowIso, status: u.status,
        location: u.location || '', scanTime: u.scanTime || '', courier: 'Blue Dart',
        account: 'Corporate portal (agent)' }].slice(-30);
    }
    patch.stage = deriveStage({ ...row, ...patch });
    const saved = await update('awb_master', row.id, patch);
    if (saved) byAwb.set(u.awb, saved);
    updated++;
    if (saved && suppressTicket) {
      if (detectAnomalies(saved).length) bulkSuppressedTickets++;
    } else if (saved) {
      ticketsCreated += (await raiseAnomalies(saved)).length;
    }
    results.push({ awb: u.awb, ok: true, bulk, clientName: saved?.clientName || '', stage: saved?.stage || '' });
  }
  await addAudit(actor, 'bluedart-agent-update', '',
    `${updated} updated, ${created} created, ${notFound} not found, ${invalid} invalid, ${ticketsCreated} proactive tickets, ${bulkResults} bulk results, ${bulkErrors} bulk errors`);
  return { updated, created, notFound, invalid, ticketsCreated,
    bulkResults, bulkErrors, bulkSuppressedTickets, results };
}
