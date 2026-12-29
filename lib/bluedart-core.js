// Pure Blue Dart paste-import + portal-update logic. No DB imports,
// directly unit-testable with node.
//
// Blue Dart has no usable tracking API for FR U (licence mismatch,
// 23 Dec 2026), so AWBs arrive as messy pasted text and details come
// from the logged-in corporate portal via the office-PC agent.
// Blue Dart waybills here are 11-digit numeric (e.g. 53710656720).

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
export function blueDartWebhookPayload({ pendingAwbs = [], statusAwbs = [], reason = 'paste-import', at = new Date().toISOString() } = {}) {
  return {
    event: 'bluedart-agent-run',
    reason, // paste-import | manual | hourly
    at,
    pendingAwbs,
    statusAwbs,
    pendingCount: pendingAwbs.length,
    statusCount: statusAwbs.length,
    callback: {
      pending: '/api/agent/bluedart/pending',
      update: '/api/agent/bluedart/update',
      authHeader: 'x-agent-secret',
    },
  };
}
