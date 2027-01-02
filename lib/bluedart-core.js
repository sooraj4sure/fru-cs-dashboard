// Pure Blue Dart paste-import + portal-update logic. No DB imports,
// directly unit-testable with node.
//
// Blue Dart has no usable tracking API for FR U (licence mismatch,
// 23 Dec 2026), so AWBs arrive as messy pasted text and details come
// from the logged-in corporate portal via the office-PC agent.
// Blue Dart waybills here are 11-digit numeric (e.g. 53710656720).
import { deriveStage } from './awb-core.js';

export const isBlueDartRow = (r) => Boolean(r) && (
  /blue\s*dart/i.test(String(r.vendor || '')) ||
  r.source === 'Blue Dart paste' ||
  r.trackingCourier === 'Blue Dart');

// Extract 11-digit Blue Dart AWBs from messy text (comma / space /
// newline separated, inside sentences or URLs). A candidate must not be
// part of a longer digit run, so 12-15 digit numbers (Xpressbees B2B,
// order ids) and 10-digit phones are ignored, not truncated.
// Returns { awbs, found, duplicates, duplicateAwbs, invalid, invalidCount }
// - found: total 11-digit occurrences (including repeats)
// - duplicates: repeat occurrences beyond the first
// - invalid: other long digit runs (9-10 or 12-18 digits) that were
//   ignored, capped list for preview.
export function extractBlueDartAwbs(text) {
  const src = String(text || '');
  const awbs = [];
  const seen = new Set();
  const duplicateAwbs = [];
  let found = 0;
  for (const m of src.matchAll(/(?<!\d)\d{11}(?!\d)/g)) {
    found++;
    if (seen.has(m[0])) { if (!duplicateAwbs.includes(m[0])) duplicateAwbs.push(m[0]); continue; }
    seen.add(m[0]);
    awbs.push(m[0]);
  }
  const invalid = [];
  for (const m of src.matchAll(/(?<!\d)\d{9,18}(?!\d)/g)) {
    if (m[0].length === 11) continue;
    // Skip plain dates/years fragments already covered; keep the rest.
    if (!invalid.includes(m[0])) invalid.push(m[0]);
    if (invalid.length >= 50) break;
  }
  return { awbs, found, duplicates: found - awbs.length, duplicateAwbs,
    invalid: invalid.slice(0, 20), invalidCount: invalid.length };
}

const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
// Portal dates look like "28 Dec 2026". Also accept ISO and dd/mm/yyyy.
// Returns yyyy-mm-dd or ''.
export function parsePortalDate(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined) {
    const d = new Date(Date.UTC(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]));
    if (d.getUTCDate() === +m[1]) return d.toISOString().slice(0, 10);
    return '';
  }
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    const d = new Date(Date.UTC(+y, +m[2] - 1, +m[1]));
    return d.getUTCDate() === +m[1] ? d.toISOString().slice(0, 10) : '';
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

const clean = (v, max = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Normalize one agent update item. Returns null when AWB invalid.
export function normalizeBlueDartUpdate(item) {
  const awb = String(item?.awb || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(awb)) return null;
  return {
    awb,
    // Never store a portal label as the client name (2026-12-29 bug).
    clientName: /^(customer name|client name|shipper name|customer|status|waybill no\.?)$/i
      .test(clean(item.clientName || item.customerName || item.client))
      ? '' : clean(item.clientName || item.customerName || item.client),
    referenceNo: clean(item.referenceNo || item.reference || item.orderNo, 100),
    service: clean(item.service, 100),
    pickupDate: parsePortalDate(item.pickupDate || item.bookingDate),
    from: clean(item.from || item.origin, 100),
    to: clean(item.to || item.destination, 100),
    productType: clean(item.productType, 100),
    weight: clean(item.weight, 30),
    status: clean(item.status),
    expectedDate: parsePortalDate(item.expectedDate || item.expectedDeliveryDate),
    deliveredDate: parsePortalDate(item.deliveredDate || item.dateOfDelivery),
    location: clean(item.location, 100),
    scanTime: clean(item.scanTime, 60),
    notFound: Boolean(item.notFound),
    error: clean(item.error),
  };
}

// Webhook payload sent to BLUEDART_AGENT_WEBHOOK (n8n) immediately on
// paste-import and on hourly trigger. Contains no secrets.
// Bulk-tracking AWBs ride in pendingAwbs (so the existing Agent Hub
// agent fetches them with no code change) and are also listed in
// bulkAwbs for visibility.
export function blueDartWebhookPayload({ pendingAwbs = [], statusAwbs = [], bulkAwbs = [], reason = 'paste-import', at = new Date().toISOString() } = {}) {
  const pending = [...new Set([...pendingAwbs, ...bulkAwbs])];
  return {
    event: 'bluedart-agent-run',
    reason, // paste-import | manual | hourly | bulk-tracking | refresh | whatsapp-ai
    at,
    pendingAwbs: pending,
    statusAwbs,
    bulkAwbs,
    pendingCount: pending.length,
    statusCount: statusAwbs.length,
    bulkCount: bulkAwbs.length,
    callback: {
      pending: '/api/agent/bluedart/pending',
      update: '/api/agent/bluedart/update',
      authHeader: 'x-agent-secret',
    },
  };
}

// ---- Blue Dart Bulk Tracking (temporary job, no tickets, no Master) ----
// A bulk job only ever shows AWBs whose REAL status has arrived from the
// agent. Pending AWBs stay in queued/checking counts (never an Unknown
// placeholder row); agent errors/not-found go to `errors` for retry.
export function blueDartBulkResultRow(u, masterRow = null, at = new Date().toISOString()) {
  if (!u || !u.status) return null; // no real status -> not a result
  const row = {
    awb: u.awb,
    clientName: masterRow?.clientName || masterRow?.client || u.clientName || '',
    client: masterRow?.client || masterRow?.clientName || u.clientName || '',
    referenceNo: u.referenceNo || masterRow?.referenceNo || '',
    orderNo: masterRow?.orderNo || u.referenceNo || '',
    vendor: 'Blue Dart', trackingCourier: 'Blue Dart',
    trackingAccount: 'Corporate portal (agent)',
    trackingSource: 'bluedart-portal-agent',
    service: u.service || masterRow?.bdService || '',
    bdService: u.service || masterRow?.bdService || '',
    serviceType: masterRow?.serviceType || 'C2C',
    bookingDate: u.pickupDate || masterRow?.bookingDate || '',
    from: u.from || masterRow?.from || '',
    to: u.to || masterRow?.to || '',
    destination: u.to || masterRow?.destination || masterRow?.to || '',
    productType: u.productType || masterRow?.productType || '',
    weight: u.weight || masterRow?.weight || '',
    status: u.status,
    location: u.location || '',
    lastScanAt: u.scanTime || u.deliveredDate || '',
    scanTime: u.scanTime || '',
    expectedDate: u.expectedDate || masterRow?.expectedDate || '',
    deliveredDate: u.deliveredDate || '',
    trackingOutcome: 'found',
    receivedAt: at, lastCheckedAt: at,
  };
  row.stage = deriveStage(row);
  return row;
}

// Counts + ordered received rows for the UI / API. queued = not yet
// handed to the agent, checking = handed out, awaiting its update.
export function summarizeBlueDartBulkJob(job) {
  if (!job) return null;
  const awbs = job.awbs || [];
  const results = job.results || {};
  const errors = job.errors || {};
  const served = job.servedAt || {};
  const receivedRows = awbs.filter(a => results[a]?.status).map(a => results[a]);
  const failed = awbs.filter(a => !results[a]?.status && errors[a])
    .map(a => ({ awb: a, error: errors[a].error || 'Agent error', at: errors[a].at || '' }));
  const pendingAwbs = awbs.filter(a => !results[a]?.status && !errors[a]);
  const checkingAwbs = pendingAwbs.filter(a => served[a]);
  const queuedAwbs = pendingAwbs.filter(a => !served[a]);
  const total = awbs.length;
  const received = receivedRows.length;
  return {
    id: job.id, createdAt: job.createdAt, updatedAt: job.updatedAt || job.createdAt,
    createdBy: job.createdBy || '',
    total, received, failed: failed.length,
    queued: queuedAwbs.length, checking: checkingAwbs.length,
    pending: pendingAwbs.length,
    complete: total > 0 && received === total,
    found: job.found ?? total, duplicates: job.duplicates || 0,
    duplicateAwbs: job.duplicateAwbs || [],
    invalid: job.invalid || [], invalidCount: job.invalidCount || 0,
    lastUpdateAt: job.lastUpdateAt || '', lastServedAt: job.lastServedAt || '',
    agentTrigger: job.agentTrigger || null,
    attempts: job.attempts || {},
    results: receivedRows, failedRows: failed,
    pendingAwbs, queuedAwbs, checkingAwbs,
  };
}
