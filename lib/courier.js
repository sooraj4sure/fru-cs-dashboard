// Shared multi-courier tracking service for the whole dashboard:
// AWB Master refresh, ticket tracking refresh and AI-draft shipment facts
// all go through trackShipment()/trackShipmentsBulk() here. No other code
// should call a courier API directly.
//
// Routing (Millie's rule):
//   AWB starts 36 -> Delhivery accounts first, then Xpressbees accounts
//   AWB starts 15 -> Xpressbees accounts first, then Delhivery accounts
//   other prefix  -> vendor/service hint first, then every configured account
// A "not found" answer (or an auth/config error) on one account moves on to
// the next account/courier. One bad account never blocks the others.
//
// Delhivery accounts are the configured tokens (C2C/B2B/B2C client tokens,
// DELHIVERY_API_TOKEN_2 second account, DELHIVERY_API_TOKEN default).
// Xpressbees accounts 1 and 2 come from XPRESSBEES_<n>_* env vars
// (username/password/secret key/XB key), Auth Type New: a token is
// generated from userauthapis.xbees.in and cached, then tracking is read
// from apishipmenttracking.xbees.in (summary + bulk endpoints).
//
// IMPORTANT: Xpressbees did not share an exact sample request/response, so
// the Xpressbees adapter is defensive (standard payload variants, flexible
// response parsing) and its live behaviour is UNVERIFIED until tested with
// real env values via the Manager/Admin "Test courier APIs" diagnostic in
// AWB Master. Errors returned here are sanitized: never tokens/secrets.
export const SERVICE_TYPES = ['C2C', 'B2B', 'B2C'];
export const DEFAULT_SERVICE_TYPE = 'C2C';
export const DELHIVERY_TOKEN_ENV = {
  C2C: 'DELHIVERY_API_TOKEN_C2C',
  B2B: 'DELHIVERY_API_TOKEN_B2B',
  B2C: 'DELHIVERY_API_TOKEN_B2C',
};
export const XPRESSBEES_DEFAULT_URLS = {
  token: 'https://userauthapis.xbees.in/api/auth/generateToken',
  tracking: 'https://apishipmenttracking.xbees.in/GetShipmentAuditLog',
  bulkTracking: 'https://apishipmenttracking.xbees.in/GetCurrentShipmentStatus',
};

export function normalizeServiceType(value) {
  const v = String(value || '').trim().toUpperCase();
  return SERVICE_TYPES.includes(v) ? v : DEFAULT_SERVICE_TYPE;
}
const clean = (v) => String(v ?? '').trim();
export const normalizeAwb = (awb) => clean(awb).toUpperCase().replace(/[\s-]/g, '');

// Back-compat helper (older code/tests): first Delhivery token for a service.
export function selectDelhiveryToken(serviceType, env = process.env) {
  const service = normalizeServiceType(serviceType);
  const envName = DELHIVERY_TOKEN_ENV[service];
  const serviceToken = clean(env?.[envName]);
  if (serviceToken) return { token: serviceToken, envName, serviceType: service, source: 'service' };
  const fallbackToken = clean(env?.DELHIVERY_API_TOKEN);
  if (fallbackToken) return { token: fallbackToken, envName: 'DELHIVERY_API_TOKEN', serviceType: service, source: 'fallback' };
  return { token: '', envName, serviceType: service, source: 'missing' };
}

// ---- Account discovery from env (no secret values ever leave this module
// except inside outbound courier requests). ----
export function delhiveryAccounts(env = process.env) {
  const defs = [
    { id: 'delhivery-c2c', label: 'Delhivery C2C', serviceType: 'C2C', envName: 'DELHIVERY_API_TOKEN_C2C' },
    { id: 'delhivery-b2b', label: 'Delhivery B2B', serviceType: 'B2B', envName: 'DELHIVERY_API_TOKEN_B2B' },
    { id: 'delhivery-b2c', label: 'Delhivery B2C', serviceType: 'B2C', envName: 'DELHIVERY_API_TOKEN_B2C' },
    { id: 'delhivery-2', label: 'Delhivery Account 2', serviceType: '', envName: 'DELHIVERY_API_TOKEN_2' },
    { id: 'delhivery-default', label: 'Delhivery Default', serviceType: '', envName: 'DELHIVERY_API_TOKEN' },
  ];
  const seenTokens = new Set();
  const out = [];
  for (const d of defs) {
    const token = clean(env?.[d.envName]);
    if (!token || seenTokens.has(token)) continue;
    seenTokens.add(token);
    out.push({ courier: 'Delhivery', ...d, token });
  }
  return out;
}

export function xpressbeesAccounts(env = process.env) {
  const out = [];
  for (const n of [1, 2]) {
    const p = `XPRESSBEES_${n}_`;
    const account = {
      courier: 'Xpressbees', id: `xpressbees-${n}`, label: `Xpressbees Account ${n}`,
      username: clean(env?.[p + 'USERNAME']),
      password: clean(env?.[p + 'PASSWORD']),
      secretKey: clean(env?.[p + 'SECRET_KEY']),
      xbKey: clean(env?.[p + 'XB_KEY']),
      envNames: [p + 'USERNAME', p + 'PASSWORD', p + 'SECRET_KEY', p + 'XB_KEY'],
    };
    account.missingEnv = account.envNames.filter((name) => !clean(env?.[name]));
    account.configured = account.missingEnv.length === 0;
    account.partiallyConfigured = !account.configured && account.missingEnv.length < 4;
    if (account.configured || account.partiallyConfigured) out.push(account);
  }
  return out;
}

export function courierAccountSummary(env = process.env) {
  const delhivery = delhiveryAccounts(env).map((a) => ({
    courier: a.courier, id: a.id, label: a.label, configured: true, envName: a.envName, serviceType: a.serviceType || '',
  }));
  const xb = [1, 2].map((n) => {
    const found = xpressbeesAccounts(env).find((a) => a.id === `xpressbees-${n}`);
    return {
      courier: 'Xpressbees', id: `xpressbees-${n}`, label: `Xpressbees Account ${n}`,
      configured: Boolean(found?.configured),
      partiallyConfigured: Boolean(found?.partiallyConfigured),
      missingEnv: found ? found.missingEnv
        : [`XPRESSBEES_${n}_USERNAME`, `XPRESSBEES_${n}_PASSWORD`, `XPRESSBEES_${n}_SECRET_KEY`, `XPRESSBEES_${n}_XB_KEY`],
    };
  });
  return [...delhivery, ...xb];
}

// Ordered account list for one AWB. Exported for tests/diagnostic.
export function routingOrder(awb, { partnerHint = '', serviceType = DEFAULT_SERVICE_TYPE, env = process.env } = {}) {
  const a = normalizeAwb(awb);
  const service = normalizeServiceType(serviceType);
  const delhivery = delhiveryAccounts(env).sort((x, y) => {
    const rank = (acc) => acc.serviceType === service ? 0 : acc.serviceType ? 1 : 2;
    return rank(x) - rank(y);
  });
  const xb = xpressbeesAccounts(env);
  const hint = clean(partnerHint).toLowerCase();
  let ordered;
  if (a.startsWith('36')) ordered = [...delhivery, ...xb];
  else if (a.startsWith('15')) ordered = [...xb, ...delhivery];
  else if (hint.includes('xpress') || hint.includes('xbees')) ordered = [...xb, ...delhivery];
  else if (hint.includes('delhivery')) ordered = [...delhivery, ...xb];
  else ordered = [...delhivery, ...xb];
  return ordered;
}

async function fetchWithTimeout(fetchImpl, url, options = {}, ms = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetchImpl(url, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
async function readJsonSafe(res) {
  try { return await res.json(); }
  catch {
    try { const t = await res.text(); return t ? { message: t.slice(0, 300) } : null; }
    catch { return null; }
  }
}
// Sanitized short error text from a courier response (no secrets echoed:
// we only take message-like fields and truncate).
function errorText(data, fallback) {
  const raw = data?.message || data?.Message || data?.error || data?.Error || data?.errorMessage || data?.ErrorMessage || '';
  const s = clean(typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 180);
  return s || fallback;
}
const NOT_FOUND_RE = /not\s*found|no\s*(data|record|shipment)|invalid\s*(awb|waybill)|does\s*not\s*exist|no\s*such/i;

// ---- Delhivery ----
function parseDelhivery(data, awb, account) {
  const list = data?.ShipmentData;
  if (Array.isArray(list) && list.length === 0) return null;
  const shipment = list?.[0]?.Shipment || data?.shipment || null;
  if (!shipment) {
    if (NOT_FOUND_RE.test(JSON.stringify(data || {}))) return null;
    return null;
  }
  const statusObj = shipment.Status || shipment.status || {};
  const scans = shipment.Scans || shipment.scans || [];
  const lastScan = scans[scans.length - 1]?.ScanDetail || scans[scans.length - 1] || {};
  const status = clean(statusObj.Status || statusObj.status || (typeof shipment.status === 'string' ? shipment.status : ''));
  if (!status || NOT_FOUND_RE.test(status)) return null;
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'Delhivery', partner: 'Delhivery',
    accountLabel: account.label, accountId: account.id, sourceApi: 'Delhivery tracking API',
    serviceType: account.serviceType || '',
    status,
    location: clean(lastScan.ScannedLocation || lastScan.location || statusObj.StatusLocation),
    instruction: clean(statusObj.Instructions || lastScan.Instructions),
    scanTime: clean(statusObj.StatusDateTime || lastScan.ScanDateTime || lastScan.date),
    expectedDate: clean(shipment.ExpectedDeliveryDate || shipment.expected_delivery_date),
    demo: false, tokenEnv: account.envName,
    note: `Live from ${account.label} (${account.envName})`,
  };
}

async function trackDelhiveryAccount(awb, account, fetchImpl) {
  const url = 'https://track.delhivery.com/api/v1/packages/json/?waybill=' + encodeURIComponent(awb);
  let res;
  try {
    res = await fetchWithTimeout(fetchImpl, url, { headers: { Authorization: 'Token ' + account.token, Accept: 'application/json' } });
  } catch (e) {
    return { outcome: 'error', error: `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})` };
  }
  const data = await readJsonSafe(res);
  if (res.status === 404) return { outcome: 'not_found' };
  if (res.status === 401 || res.status === 403) {
    return { outcome: 'error', error: `${account.label}: auth failed HTTP ${res.status} - check ${account.envName}` };
  }
  if (!res.ok) return { outcome: 'error', error: `${account.label}: HTTP ${res.status} ${errorText(data, '')}`.trim() };
  const parsed = parseDelhivery(data, awb, account);
  return parsed ? { outcome: 'found', result: parsed } : { outcome: 'not_found' };
}

// ---- Xpressbees (defensive; live format UNVERIFIED) ----
const xbTokenCache = new Map(); // accountId -> {token, expiresAt}
export function clearXpressbeesTokenCache() { xbTokenCache.clear(); }

function xbUrls(env) {
  return {
    token: clean(env?.XPRESSBEES_TOKEN_URL) || XPRESSBEES_DEFAULT_URLS.token,
    tracking: clean(env?.XPRESSBEES_TRACKING_URL) || XPRESSBEES_DEFAULT_URLS.tracking,
    bulkTracking: clean(env?.XPRESSBEES_BULK_TRACKING_URL) || XPRESSBEES_DEFAULT_URLS.bulkTracking,
  };
}
function findTokenValue(data) {
  if (!data || typeof data !== 'object') return '';
  const direct = data.token || data.Token || data.accessToken || data.AccessToken || data.access_token
    || data.authToken || data.AuthToken || data.jwtToken || data.JwtToken;
  if (typeof direct === 'string' && direct.length > 10) return direct;
  for (const v of Object.values(data)) {
    if (v && typeof v === 'object') { const t = findTokenValue(v); if (t) return t; }
  }
  return '';
}
function tokenExpiryMs(data) {
  const raw = data?.expiresIn ?? data?.ExpiresIn ?? data?.expiry ?? data?.Expiry ?? data?.expires_in;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(n > 100000 ? n : n * 1000, 12 * 3600000);
  return 50 * 60000; // conservative default cache
}

// Tries the most standard token payload shapes in order. Returns
// {ok, token?, httpStatus?, error?} with sanitized errors only.
export async function generateXpressbeesToken(account, { env = process.env, fetchImpl = fetch, force = false } = {}) {
  const cached = xbTokenCache.get(account.id);
  if (!force && cached && cached.expiresAt > Date.now() + 30000) {
    return { ok: true, token: cached.token, cached: true };
  }
  if (!account.username || !account.password) {
    return { ok: false, error: `${account.label}: username/password env missing (${account.missingEnv.join(', ')})` };
  }
  const url = xbUrls(env).token;
  const bodies = [
    { username: account.username, password: account.password, secretKey: account.secretKey },
    { userName: account.username, password: account.password, secretKey: account.secretKey },
    { UserName: account.username, Password: account.password, SecretKey: account.secretKey },
    { email: account.username, password: account.password, secret_key: account.secretKey },
    { username: account.username, password: account.password },
  ];
  let lastError = 'token generation failed';
  let lastStatus = 0;
  for (const body of bodies) {
    let res;
    try {
      res = await fetchWithTimeout(fetchImpl, url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Accept: 'application/json',
          ...(account.xbKey ? { XBKey: account.xbKey, 'X-XB-Key': account.xbKey } : {}),
          ...(account.secretKey ? { SecretKey: account.secretKey } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      lastError = `network/timeout (${clean(e.message).slice(0, 80)})`;
      continue;
    }
    lastStatus = res.status;
    const data = await readJsonSafe(res);
    const token = findTokenValue(data);
    if (res.ok && token) {
      xbTokenCache.set(account.id, { token, expiresAt: Date.now() + tokenExpiryMs(data) });
      return { ok: true, token, httpStatus: res.status };
    }
    lastError = errorText(data, `HTTP ${res.status}`);
    // Definitive credential rejection: other field-name variants won't help
    // much, but they are cheap and format is unverified, so keep trying.
  }
  xbTokenCache.delete(account.id);
  return { ok: false, httpStatus: lastStatus, error: `${account.label}: token generation failed${lastStatus ? ' HTTP ' + lastStatus : ''} - ${lastError}` };
}

const STATUS_KEYS = ['status', 'Status', 'shipmentStatus', 'ShipmentStatus', 'currentStatus', 'CurrentStatus',
  'statusDescription', 'StatusDescription', 'event', 'Event', 'activity', 'Activity', 'scanType', 'ScanType',
  'milestone', 'Milestone', 'remarks', 'Remarks', 'description', 'Description'];
const LOCATION_KEYS = ['location', 'Location', 'currentLocation', 'CurrentLocation', 'hub', 'Hub', 'city', 'City',
  'scanLocation', 'ScanLocation', 'facility', 'Facility', 'branch', 'Branch'];
const TIME_KEYS = ['scanTime', 'ScanTime', 'scanDateTime', 'ScanDateTime', 'dateTime', 'DateTime', 'timestamp',
  'Timestamp', 'eventTime', 'EventTime', 'updatedAt', 'UpdatedAt', 'date', 'Date', 'time', 'Time', 'createdAt'];
const EDD_KEYS = ['expectedDeliveryDate', 'ExpectedDeliveryDate', 'edd', 'EDD', 'expectedDate', 'ExpectedDate',
  'deliveryDate', 'DeliveryDate', 'promisedDate', 'PromisedDate'];
const AWB_KEYS = ['awb', 'AWB', 'awbNumber', 'AWBNumber', 'awbNo', 'AWBNo', 'waybill', 'Waybill', 'airWayBillNo', 'AirWayBillNO'];
const pick = (obj, keys) => {
  for (const k of keys) if (obj && obj[k] != null && clean(obj[k])) return clean(obj[k]);
  return '';
};

// Recursively collect shipment/event objects that carry a status.
function collectStatusObjects(node, out = [], depth = 0) {
  if (!node || depth > 6) return out;
  if (Array.isArray(node)) { for (const item of node) collectStatusObjects(item, out, depth + 1); return out; }
  if (typeof node === 'object') {
    if (pick(node, STATUS_KEYS)) out.push(node);
    for (const v of Object.values(node)) if (v && typeof v === 'object') collectStatusObjects(v, out, depth + 1);
  }
  return out;
}
function parseXpressbees(data, awb, account, sourceApi) {
  if (!data || NOT_FOUND_RE.test(clean(data?.message || data?.Message || data?.error || ''))) {
    // A message-only not-found; still try objects below if present.
    if (!collectStatusObjects(data).length) return null;
  }
  const objects = collectStatusObjects(data)
    .filter((o) => { const a = pick(o, AWB_KEYS); return !a || normalizeAwb(a) === awb; });
  if (!objects.length) return null;
  // Latest event by parseable time; otherwise last object (audit logs are
  // usually chronological) / first summary object.
  let best = objects[objects.length - 1];
  let bestTime = -Infinity;
  for (const o of objects) {
    const t = new Date(pick(o, TIME_KEYS)).getTime();
    if (Number.isFinite(t) && t > bestTime) { bestTime = t; best = o; }
  }
  const status = pick(best, STATUS_KEYS);
  if (!status || NOT_FOUND_RE.test(status)) return null;
  const expected = pick(best, EDD_KEYS) || objects.map((o) => pick(o, EDD_KEYS)).find(Boolean) || '';
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'Xpressbees', partner: 'Xpressbees',
    accountLabel: account.label, accountId: account.id, sourceApi,
    serviceType: '',
    status,
    location: pick(best, LOCATION_KEYS),
    instruction: pick(best, ['instruction', 'Instruction', 'instructions', 'Instructions', 'remarks', 'Remarks']),
    scanTime: pick(best, TIME_KEYS),
    expectedDate: expected,
    demo: false,
    note: `Live from ${account.label} via ${sourceApi} (Xpressbees format unverified - confirm in diagnostic)`,
  };
}

function xbHeaders(account, token) {
  return {
    'Content-Type': 'application/json', Accept: 'application/json',
    Authorization: 'Bearer ' + token,
    ...(account.xbKey ? { XBKey: account.xbKey, 'X-XB-Key': account.xbKey } : {}),
    ...(account.secretKey ? { SecretKey: account.secretKey } : {}),
    ...(account.username ? { Username: account.username } : {}),
  };
}

async function xbPost(account, url, body, { env, fetchImpl }) {
  let tokenRes = await generateXpressbeesToken(account, { env, fetchImpl });
  if (!tokenRes.ok) return { outcome: 'error', error: tokenRes.error, httpStatus: tokenRes.httpStatus || 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(fetchImpl, url, {
        method: 'POST', headers: xbHeaders(account, tokenRes.token), body: JSON.stringify(body),
      });
    } catch (e) {
      return { outcome: 'error', error: `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})` };
    }
    const data = await readJsonSafe(res);
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      xbTokenCache.delete(account.id);
      tokenRes = await generateXpressbeesToken(account, { env, fetchImpl, force: true });
      if (!tokenRes.ok) return { outcome: 'error', error: tokenRes.error, httpStatus: tokenRes.httpStatus || 0 };
      continue;
    }
    return { outcome: 'response', httpStatus: res.status, data };
  }
  return { outcome: 'error', error: `${account.label}: auth retry failed` };
}

async function trackXpressbeesAccount(awb, account, { env, fetchImpl }) {
  const url = xbUrls(env).tracking;
  const bodies = [
    { awb }, { AWB: awb }, { awbNumber: awb }, { awbNumbers: [awb] }, { AWBNumbers: [awb] },
  ];
  let lastError = '';
  let sawNotFound = false;
  for (const body of bodies) {
    const r = await xbPost(account, url, body, { env, fetchImpl });
    if (r.outcome === 'error') { lastError = r.error; break; } // auth/network: variants won't fix
    if (r.httpStatus === 404) { sawNotFound = true; continue; }
    if (r.httpStatus >= 400) {
      lastError = `${account.label}: HTTP ${r.httpStatus} ${errorText(r.data, '')}`.trim();
      continue; // maybe wrong field name; try next variant
    }
    const parsed = parseXpressbees(r.data, awb, account, 'Xpressbees tracking summary API');
    if (parsed) return { outcome: 'found', result: parsed };
    sawNotFound = true;
  }
  if (sawNotFound && !lastError) return { outcome: 'not_found' };
  if (sawNotFound && lastError) return { outcome: 'not_found', warning: lastError };
  return { outcome: 'error', error: lastError || `${account.label}: tracking failed` };
}

// Bulk: returns Map awb -> result for AWBs found on this account.
async function trackXpressbeesBulkAccount(awbs, account, { env, fetchImpl }) {
  const url = xbUrls(env).bulkTracking;
  const bodies = [
    { awbNumbers: awbs }, { AWBNumbers: awbs }, { awbs }, { awbList: awbs }, { AWB: awbs },
  ];
  const found = new Map();
  for (const body of bodies) {
    const r = await xbPost(account, url, body, { env, fetchImpl });
    if (r.outcome === 'error') return { found, error: r.error };
    if (r.httpStatus >= 400) continue;
    for (const awb of awbs) {
      const parsed = parseXpressbees(r.data, awb, account, 'Xpressbees bulk tracking API');
      // Bulk parse must match the AWB explicitly to avoid cross-assigning.
      const objects = collectStatusObjects(r.data);
      const explicit = objects.some((o) => normalizeAwb(pick(o, AWB_KEYS)) === awb);
      if (parsed && (explicit || awbs.length === 1)) found.set(awb, parsed);
    }
    if (found.size) break;
  }
  return { found };
}

// ---- Demo / terminal results ----
function demoStatus(awb, partner, serviceType, note) {
  const statuses = [
    { status: 'In Transit', location: 'Jaipur Hub', instruction: 'Shipment is moving towards destination' },
    { status: 'Out for Delivery', location: 'Destination city', instruction: 'Delivery attempt expected today' },
    { status: 'NDR - Customer Not Available', location: 'Destination hub', instruction: 'Reattempt will be scheduled' },
  ];
  const n = String(awb).split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const s = statuses[n % statuses.length];
  return {
    found: false, outcome: 'demo', courierPartner: partner, partner, accountLabel: '', sourceApi: 'demo',
    serviceType, awb, ...s, scanTime: new Date(Date.now() - 5 * 3600000).toISOString(), expectedDate: '',
    demo: true, attempts: [],
    note: note || 'Demo status - no courier API configured. Set Delhivery/Xpressbees env vars for live data.',
  };
}

// Main entry. partnerHint/serviceType are hints only; prefix routing +
// fallback across every configured account always applies.
export async function trackShipment(awbInput, partnerHint = 'Delhivery', serviceType = DEFAULT_SERVICE_TYPE, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const awb = normalizeAwb(awbInput);
  if (!awb || awb === 'AWBPENDING') return { error: 'AWB not given yet' };
  const service = normalizeServiceType(serviceType);
  const accounts = routingOrder(awb, { partnerHint, serviceType: service, env });
  if (!accounts.length) {
    const hinted = /xpress|xbees/i.test(clean(partnerHint)) || awb.startsWith('15') ? 'Xpressbees' : 'Delhivery';
    return demoStatus(awb, hinted, service,
      'Demo status - no courier API configured. Set DELHIVERY_API_TOKEN_C2C / DELHIVERY_API_TOKEN_2 and/or XPRESSBEES_1_* / XPRESSBEES_2_* env vars for live tracking.');
  }
  const attempts = [];
  let sawNotFound = false;
  for (const account of accounts) {
    const r = account.courier === 'Delhivery'
      ? await trackDelhiveryAccount(awb, account, fetchImpl)
      : await trackXpressbeesAccount(awb, account, { env, fetchImpl });
    attempts.push({ courier: account.courier, accountLabel: account.label, outcome: r.outcome,
      ...(r.error ? { error: r.error } : {}), ...(r.warning ? { warning: r.warning } : {}) });
    if (r.outcome === 'found') return { ...r.result, attempts };
    if (r.outcome === 'not_found') sawNotFound = true;
  }
  const tried = attempts.map((a) => a.accountLabel).join(', ');
  if (sawNotFound) {
    return {
      found: false, outcome: 'not_found', demo: false, awb,
      courierPartner: '', partner: clean(partnerHint) || 'Delhivery', accountLabel: '', sourceApi: '',
      serviceType: service, status: 'Status not found', location: '', instruction: '',
      scanTime: '', expectedDate: '', attempts,
      note: `AWB not found on any configured courier account (tried: ${tried}). Check AWB number / account mapping.`,
    };
  }
  return {
    found: false, outcome: 'error', demo: false, awb,
    courierPartner: '', partner: clean(partnerHint) || 'Delhivery', accountLabel: '', sourceApi: '',
    serviceType: service, status: 'Tracking unavailable', location: '', instruction: '',
    scanTime: '', expectedDate: '', attempts,
    note: 'All configured courier accounts returned errors: ' + attempts.map((a) => a.error || a.accountLabel).join(' | '),
  };
}

// Bulk refresh helper. items: [{awb, partnerHint/vendor, serviceType}].
// Xpressbees-looking AWBs go through the bulk endpoint per account first;
// anything still missing falls back to full per-AWB routing.
export async function trackShipmentsBulk(items, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const results = new Map();
  const list = (items || []).map((i) => ({ ...i, awb: normalizeAwb(i.awb) })).filter((i) => i.awb && i.awb !== 'AWBPENDING');
  const xbAccounts = xpressbeesAccounts(env);
  const xbCandidates = list.filter((i) => i.awb.startsWith('15') || /xpress|xbees/i.test(clean(i.partnerHint || i.vendor)));
  if (xbAccounts.length && xbCandidates.length) {
    let remaining = xbCandidates.map((i) => i.awb);
    for (const account of xbAccounts) {
      if (!remaining.length) break;
      // Chunk politely.
      for (let s = 0; s < remaining.length; s += 50) {
        const chunk = remaining.slice(s, s + 50);
        const { found } = await trackXpressbeesBulkAccount(chunk, account, { env, fetchImpl });
        for (const [awb, result] of found) {
          results.set(awb, { ...result, attempts: [{ courier: 'Xpressbees', accountLabel: account.label, outcome: 'found', via: 'bulk' }] });
        }
      }
      remaining = remaining.filter((awb) => !results.has(awb));
    }
  }
  const queue = list.filter((i) => !results.has(i.awb));
  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      const r = await trackShipment(item.awb, item.partnerHint || item.vendor || 'Delhivery',
        item.serviceType || DEFAULT_SERVICE_TYPE, { env, fetchImpl });
      results.set(item.awb, r);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return results;
}

// Manager/Admin diagnostic: configured state + Xpressbees token test per
// account + one AWB tracked through full routing. Secret-free output.
export async function courierDiagnostic(awbInput = '', options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const accounts = courierAccountSummary(env);
  const tokenTests = [];
  for (const account of xpressbeesAccounts(env)) {
    const r = await generateXpressbeesToken(account, { env, fetchImpl, force: true });
    tokenTests.push({
      accountLabel: account.label, ok: r.ok,
      httpStatus: r.httpStatus || null,
      message: r.ok ? 'Token generation succeeded' : r.error,
    });
  }
  let tracking = null;
  const awb = normalizeAwb(awbInput);
  if (awb) {
    const r = await trackShipment(awb, '', DEFAULT_SERVICE_TYPE, { env, fetchImpl });
    tracking = {
      awb, outcome: r.outcome || (r.error ? 'error' : ''), found: Boolean(r.found),
      courierPartner: r.courierPartner || '', accountLabel: r.accountLabel || '',
      status: r.status || '', location: r.location || '', scanTime: r.scanTime || '',
      expectedDate: r.expectedDate || '', note: r.note || r.error || '',
      attempts: r.attempts || [],
    };
  }
  return {
    accounts, tokenTests, tracking,
    xpressbeesFormatVerified: false,
    note: 'Xpressbees request/response format is defensive and UNVERIFIED until a token test + a real 15-prefix AWB succeed here. Delhivery accounts show configured state only (token has no test endpoint).',
  };
}
