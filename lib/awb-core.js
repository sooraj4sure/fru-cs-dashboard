// Pure AWB Master logic: column mapping, row validation, stage derivation,
// anomaly rules and daily-upload alert state. No DB imports so it is
// directly unit-testable with node.
import zlib from 'zlib';

export const AWB_STAGES = ['Booked','In Transit','Out for Delivery','Delivered','NDR','RTO','Delayed','Exception','Unknown'];

const normKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const ALIASES = {
  awb: ['awb','awbno','awbnumber','waybill','waybillno','waybillnumber','airwaybill','trackingid','trackingno','trackingnumber','lrno','docketno'],
  orderNo: ['orderno','ordernumber','orderid','order','invoice','invoiceno'],
  client: ['client','clientname','merchant','merchantname','customer','customername','seller','sellername','company','companyname'],
  vendor: ['vendor','vendorname','courier','couriername','partner','carrier','logisticspartner'],
  serviceType: ['servicetype','service','type','shipmenttype','b2bb2c','mode'],
  bookingDate: ['bookingdate','bookeddate','bookedat','dispatchdate','shippeddate','date','createddate','orderdate'],
  destination: ['destination','destinationcity','city','deliverycity','tocity','consigneecity','state'],
  destinationPincode: ['destinationpincode','pincode','pin','zip','postalcode','deliverypincode','consigneepincode'],
  consignee: ['consignee','consigneename','receiver','receivername','buyer','buyername'],
  phone: ['phone','mobile','contact','contactnumber','consigneephone','customerphone','mobileno','phonenumber','callingnumber'],
  email: ['email','consigneeemail','customeremail','mail'],
  // Explicit client/merchant email only (evening MIS mail). Consignee
  // email above is never used as the client contact.
  clientEmail: ['clientemail','merchantemail','selleremail','clientmail','merchantmail'],
  codAmount: ['cod','codamount','codvalue','collectamount','amounttocollect'],
  value: ['value','declaredvalue','ordervalue','invoicevalue','shipmentvalue','amount','totalamount'],
  expectedDate: ['expecteddate','expecteddelivery','expecteddeliverydate','edd','deliverydate'],
};
const FIELD_BY_ALIAS = {};
for (const [field, aliases] of Object.entries(ALIASES)) for (const a of aliases) FIELD_BY_ALIAS[a] = field;

export function mapHeaders(headerRow) {
  const map = {};
  (headerRow || []).forEach((h, i) => {
    const field = FIELD_BY_ALIAS[normKey(h)];
    if (field && map[field] === undefined) map[field] = i;
  });
  return map;
}

function parseNumber(v) {
  if (v === '' || v == null) return { value: null };
  const n = Number(String(v).replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? { value: n } : { error: 'not a valid amount' };
}
function parseDate(v) {
  if (v === '' || v == null) return { value: '' };
  if (typeof v === 'number' && v > 20000 && v < 80000) { // Excel serial
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return { value: d.toISOString().slice(0, 10) };
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { value: `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}` };
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3];
    const d = new Date(Date.UTC(+y, +m[2] - 1, +m[1]));
    if (d.getUTCDate() === +m[1]) return { value: d.toISOString().slice(0, 10) };
    return { error: 'invalid date' }; }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? { error: 'invalid date' } : { value: d.toISOString().slice(0, 10) };
}

// rows: array of arrays, first row = header. Returns {records, errors}
// records carry _row (1-based sheet row number).
export function parseImportRows(rows) {
  const clean = (rows || []).filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
  if (!clean.length) return { records: [], errors: [{ row: 1, reason: 'File is empty' }] };
  let map = mapHeaders(clean[0]);
  let dataRows = clean.slice(1);
  if (map.awb === undefined) {
    // Headerless file (e.g. only AWBs in column A): detect the column where
    // most values look like AWBs and treat every row as data.
    const awbLike = v => /^[A-Z0-9][A-Z0-9-]{5,24}$/.test(String(v ?? '').trim().toUpperCase().replace(/\.0$/, ''))
      && /\d/.test(String(v ?? ''));
    const width = Math.max(...clean.map(r => r.length));
    let bestCol = -1, bestCount = 0;
    for (let c = 0; c < width; c++) {
      const count = clean.filter(r => awbLike(r[c])).length;
      if (count > bestCount) { bestCount = count; bestCol = c; }
    }
    if (bestCol < 0 || bestCount < Math.ceil(clean.length / 2)) {
      return { records: [], errors: [{ row: 1, reason: 'AWB column not found. Header must include AWB / AWB_NO / Waybill, or file must contain only AWBs.' }] };
    }
    map = { awb: bestCol };
    dataRows = clean;
  }
  const records = [], errors = [];
  const get = (r, f) => map[f] === undefined ? '' : (r[map[f]] ?? '');
  dataRows.forEach((r, idx) => {
    const rowNo = idx + (dataRows === clean ? 1 : 2);
    const awb = String(get(r, 'awb')).trim().toUpperCase().replace(/\.0$/, '');
    if (!awb) { errors.push({ row: rowNo, reason: 'Missing AWB' }); return; }
    if (!/^[A-Z0-9][A-Z0-9\-]{5,24}$/.test(awb)) { errors.push({ row: rowNo, awb, reason: 'Invalid AWB format' }); return; }
    const booking = parseDate(get(r, 'bookingDate'));
    if (booking.error) { errors.push({ row: rowNo, awb, reason: 'Booking date: ' + booking.error }); return; }
    const expected = parseDate(get(r, 'expectedDate'));
    if (expected.error) { errors.push({ row: rowNo, awb, reason: 'Expected date: ' + expected.error }); return; }
    const cod = parseNumber(get(r, 'codAmount'));
    if (cod.error) { errors.push({ row: rowNo, awb, reason: 'COD amount: ' + cod.error }); return; }
    const val = parseNumber(get(r, 'value'));
    if (val.error) { errors.push({ row: rowNo, awb, reason: 'Value: ' + val.error }); return; }
    const svcRaw = String(get(r, 'serviceType')).trim().toUpperCase();
    const serviceType = ['B2B','B2C','C2C'].includes(svcRaw) ? svcRaw : 'C2C';
    const phone = String(get(r, 'phone')).replace(/\D/g, '');
    records.push({
      _row: rowNo, awb,
      orderNo: String(get(r, 'orderNo')).trim(),
      client: String(get(r, 'client')).trim(),
      vendor: String(get(r, 'vendor')).trim() || 'Delhivery',
      serviceType,
      bookingDate: booking.value,
      destination: String(get(r, 'destination')).trim(),
      destinationPincode: String(get(r, 'destinationPincode')).trim(),
      consignee: String(get(r, 'consignee')).trim(),
      phone, email: String(get(r, 'email')).trim(),
      clientEmail: String(get(r, 'clientEmail')).trim(),
      codAmount: cod.value, value: val.value,
      expectedDate: expected.value,
    });
  });
  return { records, errors };
}

// ---- AWB Master strict import (file upload + general paste-rows only) ----
// Exact headers, exact spelling/case; only surrounding spaces are trimmed.
// Extra columns are ignored and only these three fields are imported.
// Bulk Status (parseImportRows above) and Blue Dart paste-import are
// separate features and deliberately do NOT use this strict rule.
export const AWB_MASTER_REQUIRED_HEADERS = ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO'];
export const AWB_MASTER_FORMAT_ERROR = 'File format is wrong. Please upload correct file.';
const AWB_MASTER_HEADER_SEARCH_ROWS = 10;

export function parseAwbMasterImportRows(rows) {
  const all = Array.isArray(rows) ? rows : [];
  // Find the header row within the first 10 rows (title rows may precede
  // it). The candidate with the most exact required headers wins; row
  // numbers stay 1-based against the original sheet/paste.
  let headerIdx = -1, headerMap = null, bestCount = -1;
  for (let i = 0; i < Math.min(all.length, AWB_MASTER_HEADER_SEARCH_ROWS); i++) {
    const row = Array.isArray(all[i]) ? all[i] : [];
    const map = {};
    row.forEach((cell, col) => {
      const name = String(cell ?? '').trim();
      if (AWB_MASTER_REQUIRED_HEADERS.includes(name) && map[name] === undefined) map[name] = col;
    });
    const count = Object.keys(map).length;
    if (count > bestCount) { bestCount = count; headerIdx = i; headerMap = map; }
    if (count === AWB_MASTER_REQUIRED_HEADERS.length) break;
  }
  const missingHeaders = AWB_MASTER_REQUIRED_HEADERS.filter(h => !headerMap || headerMap[h] === undefined);
  if (missingHeaders.length) {
    const reason = `${AWB_MASTER_FORMAT_ERROR} Missing: ${missingHeaders.join(', ')}`;
    return { records: [], missingHeaders, formatError: reason,
      errors: [{ row: headerIdx >= 0 && bestCount > 0 ? headerIdx + 1 : 1, reason }] };
  }
  const records = [], errors = [];
  for (let i = headerIdx + 1; i < all.length; i++) {
    const row = Array.isArray(all[i]) ? all[i] : [];
    if (!row.some(c => String(c ?? '').trim() !== '')) continue; // blank row
    const rowNo = i + 1;
    const cell = (h) => row[headerMap[h]] ?? '';
    const awb = String(cell('AWB_NO')).trim().toUpperCase().replace(/\.0$/, '');
    if (!awb) { errors.push({ row: rowNo, reason: 'Missing AWB' }); continue; }
    if (!/^[A-Z0-9][A-Z0-9\-]{5,24}$/.test(awb)) {
      errors.push({ row: rowNo, awb, reason: 'Invalid AWB format' }); continue;
    }
    const client = String(cell('CLIENT_NAME')).trim();
    // Only the three imported fields. No vendor/status/email/etc defaults
    // here, so re-upload can never overwrite existing tracking data;
    // new-row defaults are applied in lib/awb.js importAwbRecords.
    records.push({ _row: rowNo, awb, client, clientName: client,
      orderNo: String(cell('ORDER_NO')).trim() });
  }
  return { records, errors, missingHeaders: [], formatError: '', headerRow: headerIdx + 1 };
}

// CSV/TSV paste parser with quoted-field support.
export function parseDelimited(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!src) return [];
  // Delimiter from the first 10 non-empty lines, not just line 1, so a
  // title row above a tab-separated header (AWB Master paste) still
  // parses as TSV, while a normal CSV stays comma-separated.
  const sample = src.split('\n').filter(l => l.trim() !== '').slice(0, 10);
  const tabs = sample.reduce((n, l) => n + (l.split('\t').length - 1), 0);
  const commas = sample.reduce((n, l) => n + (l.split(',').length - 1), 0);
  const delim = tabs > 0 && tabs >= commas ? '\t' : ',';
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell); rows.push(row);
  return rows;
}

// ---- Minimal .xlsx reader (zip + sheet XML), no dependency. ----
function unzipEntries(buf) {
  // Find End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid .xlsx file');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    entries[name] = method === 0 ? Buffer.from(comp) : zlib.inflateRawSync(comp);
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
const xmlUnescape = (s) => String(s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&amp;/g, '&');
function colIndex(ref) {
  const letters = String(ref).match(/^[A-Z]+/)?.[0] || 'A';
  let n = 0; for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
export function parseXlsx(buffer) {
  const entries = unzipEntries(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const xml = entries['xl/sharedStrings.xml'].toString('utf8');
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) || []) {
      shared.push([...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => xmlUnescape(m[1])).join(''));
    }
  }
  const sheetName = Object.keys(entries).find(k => /^xl\/worksheets\/sheet1\.xml$/.test(k))
    || Object.keys(entries).find(k => /^xl\/worksheets\/.+\.xml$/.test(k));
  if (!sheetName) throw new Error('No worksheet found in .xlsx');
  const xml = entries[sheetName].toString('utf8');
  const rows = [];
  for (const rowMatch of xml.matchAll(/<row([^>]*)>([\s\S]*?)<\/row>|<row([^>]*)\/>/g)) {
    const cells = [];
    for (const c of (rowMatch[2] || '').matchAll(/<c\s+([^>]*)>([\s\S]*?)<\/c>|<c\s+([^>]*)\/>/g)) {
      const attrs = c[1] || c[3] || '';
      const inner = c[2] || '';
      const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1] || '';
      const type = attrs.match(/t="(\w+)"/)?.[1] || '';
      let value = '';
      if (type === 'inlineStr') value = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => xmlUnescape(m[1])).join('');
      else {
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
        if (type === 's') value = shared[Number(v)] ?? '';
        else if (type === 'str' || type === 'e') value = xmlUnescape(v);
        else value = v === '' ? '' : (Number.isFinite(Number(v)) ? Number(v) : xmlUnescape(v));
      }
      const idx = ref ? colIndex(ref) : cells.length;
      while (cells.length < idx) cells.push('');
      cells[idx] = value;
    }
    // Respect the sheet row number (r="N") so blank/title rows omitted
    // from the XML do not shift reported row numbers.
    const sheetRow = Number((rowMatch[1] || rowMatch[3] || '').match(/\br="(\d+)"/)?.[1]);
    if (Number.isFinite(sheetRow) && sheetRow >= 1) {
      while (rows.length < sheetRow - 1) rows.push([]);
      rows[sheetRow - 1] = cells;
    } else rows.push(cells);
  }
  return rows;
}

// ---- Stages + anomalies ----
// Expected date is a calendar date (IST): parcel is Delayed only after
// that day ends in IST, not from midnight UTC of the expected day.
export function expectedEndMs(expectedDate) {
  if (!expectedDate) return 0;
  const s = String(expectedDate).slice(0, 10);
  const t = new Date(s + 'T00:00:00Z').getTime();
  return Number.isNaN(t) ? 0 : t + 18.5 * 3600000; // 23:59 IST
}
// Stage rules (single source for Master / Bulk / ticket / evening):
// - "Office Closed", "Unable To Deliver", undelivered, consignee/customer
//   unavailable and friends are NDR-equivalent delivery failures.
// - Network Issues / exception wording is Exception; explicit delay
//   wording (or a passed expected date) is Delayed.
// - Broad delivered / RTO / OFD / picked / reached / departed / arrived /
//   in-transit wording maps to its stage.
// - Any other fetched non-empty status is In Transit, never Unknown.
//   Unknown is only for "no status at all" (empty / not-found text, or
//   demo data that was never really fetched).
const NO_STATUS_RE = /^(awb\s+)?(not found|no record|no data|no status|invalid awb|no information|status not available|not tracked( yet)?)\b/;
export function deriveStage(row, now = Date.now()) {
  const st = String(row?.status || '').trim().toLowerCase();
  if (row?.trackingDemo) return 'Unknown';
  if (!st || NO_STATUS_RE.test(st)) {
    const exp = expectedEndMs(row?.expectedDate);
    return exp && exp < now && !st ? 'Delayed' : 'Unknown';
  }
  // Instruction/remarks often carry the failure reason (e.g. status
  // "Undelivered", instruction "Office Closed"), so failure patterns
  // also look there. Delivered/OFD are read from the status only.
  const fail = st + ' ' + String(row?.instruction || '').toLowerCase();
  if (/\brto\b|\bdto\b|return(ed|ing)? to origin|return initiated|returned to (seller|shipper|origin)|rto delivered/.test(fail)) return 'RTO';
  if (/\bndr\b|undelivered|unable to deliver|office closed|premises closed|shop closed|door (was )?locked|consignee (is )?(unavailable|not available|absent|unreachable)|customer (is )?(unavailable|not available|absent|unreachable)|receiver (is )?(unavailable|not available|absent)|delivery attempt|attempted delivery|attempt failed|not available|refused|rejected by (customer|consignee)|address.*(issue|wrong|incorrect|incomplete|not found|untraceable)|customer.*unreachable|consignee.*not|out of delivery area|oda\b|future delivery|delivery rescheduled|rescheduled by/.test(fail)) return 'NDR';
  if (/lost|damage|exception|network issues?|misroute|misrouted|destroyed|seized|shipment hold|on hold|\bhold\b|wrong pincode|long pincode|route deviation|operational issue|technical issue|vehicle breakdown|weather|strike|embargo/.test(fail)) return 'Exception';
  if (/\bdlvd\b|\bdelivered\b|delivery (successful|completed|done)|successfully delivered|\bpod\b|proof of delivery/.test(st)) return 'Delivered';
  if (/\bofd\b|out for delivery|out for del\b|on (the )?vehicle for delivery|delivery boy|with delivery (agent|executive|partner)/.test(st)) return 'Out for Delivery';
  if (/\bdelay(ed|s)?\b|delay in|running late|late delivery|expected delay/.test(st)) return 'Delayed';
  const expected = expectedEndMs(row.expectedDate);
  if (expected && expected < now) return 'Delayed';
  if (/booked|\bpcaw\b|pickup awaited|pickup requested|waybill generated|data received|pickup scheduled|out for pickup|shipment created|label|order placed|booking confirmed|consignment booked/.test(st)) return 'Booked';
  // Picked / reached / departed / arrived / in-transit and every other
  // real fetched status: the parcel is moving, so In Transit.
  return 'In Transit';
}

// Read-time correction: a stored stage of Unknown (or missing) with a
// real status is recomputed, so old rows display correctly without a
// migration. Any other stored stage (Delayed, courier-supplied, ...)
// is preserved as-is.
export function correctedStage(row, now = Date.now()) {
  const stored = String(row?.stage || '').trim();
  if (stored && stored !== 'Unknown') return stored;
  return deriveStage(row, now);
}

export const ANOMALY = {
  delayed:  { label: 'Delayed',  category: 'Delay / Stuck', priority: 'High',
    action: 'Check with courier why expected date passed, update client/consignee with revised date.' },
  stuck:    { label: 'Stuck 48h', category: 'Delay / Stuck', priority: 'Normal',
    action: 'No scan for 48h. Raise courier query / check hub movement, then update client.' },
  ndr:      { label: 'NDR', category: 'NDR / Address', priority: 'High',
    action: 'Confirm consignee address and calling number, request reattempt with courier.' },
  rto:      { label: 'RTO', category: 'RTO / Return', priority: 'High',
    action: 'Inform client RTO initiated, confirm return address / redelivery decision.' },
  exception:{ label: 'Exception', category: 'Damage / Lost', priority: 'High',
    action: 'Check courier exception detail, start claim/escalation if lost or damaged.' },
};

export function detectAnomalies(row, now = Date.now()) {
  const out = [];
  const stage = correctedStage(row, now);
  if (stage === 'Delivered') return out;
  if (stage === 'NDR') out.push('ndr');
  if (stage === 'RTO') out.push('rto');
  if (stage === 'Exception') out.push('exception');
  const expected = expectedEndMs(row.expectedDate);
  if (expected && expected < now && !['NDR','RTO','Exception'].includes(stage)) out.push('delayed');
  const lastMove = row.lastScanAt ? new Date(row.lastScanAt).getTime()
    : row.bookingDate ? new Date(row.bookingDate).getTime() : 0;
  if (lastMove && now - lastMove > 48 * 3600000 && !['NDR','RTO','Exception'].includes(stage)
      && row.status && !row.trackingDemo) out.push('stuck');
  return out;
}

// IST helpers + daily upload alert.
export function istNowParts(now = Date.now()) {
  const ist = new Date(now + 5.5 * 3600000);
  return { date: ist.toISOString().slice(0, 10), hour: ist.getUTCHours() };
}
export function dailyUploadState(batches, now = Date.now(), cutoffHour = 12) {
  const { date, hour } = istNowParts(now);
  const todays = (batches || []).filter(b => b.dateIst === date);
  const last = [...(batches || [])].sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null;
  if (todays.length) return { state: 'received', date, cutoffHour, lastUploadAt: last?.at || '', todayCount: todays.length };
  return { state: hour >= cutoffHour ? 'alert' : 'pending', date, cutoffHour,
    lastUploadAt: last?.at || '', todayCount: 0 };
}
