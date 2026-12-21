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
// DELHIVERY_API_TOKEN_2 second account, DELHIVERY_API_TOKEN_3 third
// account, DELHIVERY_API_TOKEN default). FR U has 3 Delhivery accounts.
// Xpressbees accounts 1 and 2 come from XPRESSBEES_<n>_* env vars
// (username/password/secret key/XB key), Auth Type New: a token is
// generated from userauthapis.xbees.in and cached, then tracking is read
// from apishipmenttracking.xbees.in (summary + bulk endpoints).
//
// Xpressbees official order-creation docs document token generation exactly:
// POST {username, password, secretkey}; success {token, code:200}; subsequent
// calls use headers token + versionnumber: v1. That PDF does not include a
// tracking request-body sample, so tracking bodies remain defensive variants
// with flexible response parsing and live tracking behaviour is UNVERIFIED
// until tested with real env values via the Manager/Admin diagnostic.
// Errors returned here are sanitized: never tokens/secrets.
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
    { id: 'delhivery-3', label: 'Delhivery Account 3', serviceType: '', envName: 'DELHIVERY_API_TOKEN_3' },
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
  // Diagnostic always lists FR U's 3 Delhivery accounts (configured or
  // missing). B2B/B2C/Default env tokens are extra named accounts and are
  // listed only when configured with a distinct token (dedupe by value, so
  // the same token under two env names is attempted/listed once).
  const configured = delhiveryAccounts(env);
  const byId = new Map(configured.map((a) => [a.id, a]));
  const canonical = [
    { id: 'delhivery-c2c', label: 'Delhivery C2C', envName: 'DELHIVERY_API_TOKEN_C2C', serviceType: 'C2C' },
    { id: 'delhivery-2', label: 'Delhivery Account 2', envName: 'DELHIVERY_API_TOKEN_2', serviceType: '' },
    { id: 'delhivery-3', label: 'Delhivery Account 3', envName: 'DELHIVERY_API_TOKEN_3', serviceType: '' },
  ];
  const delhivery = canonical.map((d) => {
    const hit = byId.get(d.id);
    const raw = clean(env?.[d.envName]);
    return {
      courier: 'Delhivery', id: d.id, label: d.label,
      configured: Boolean(hit),
      duplicate: Boolean(raw && !hit),
      envName: d.envName, serviceType: d.serviceType,
      missingEnv: hit ? [] : [d.envName],
    };
  });
  for (const a of configured) {
    if (canonical.some((d) => d.id === a.id)) continue;
    delhivery.push({
      courier: a.courier, id: a.id, label: a.label, configured: true,
      duplicate: false, envName: a.envName, serviceType: a.serviceType || '', missingEnv: [],
    });
  }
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

// ---- Xpressbees (documented token/headers; tracking body UNVERIFIED) ----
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

// Documented token generation (official Xpressbees docs):
// POST {"username":"...","password":"...","secretkey":"..."}
// success {"token":"...","code":200}; 103 invalid credentials;
// 104 operation failed. Returns sanitized result only.
export async function generateXpressbeesToken(account, { env = process.env, fetchImpl = fetch, force = false } = {}) {
  const cached = xbTokenCache.get(account.id);
  if (!force && cached && cached.expiresAt > Date.now() + 30000) {
    return { ok: true, token: cached.token, cached: true, code: 200 };
  }
  if (!account.username || !account.password || !account.secretKey) {
    return { ok: false, error: `${account.label}: username/password/secret key env missing (${account.missingEnv.join(', ')})` };
  }
  const url = xbUrls(env).token;
  let res;
  try {
    res = await fetchWithTimeout(fetchImpl, url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        username: account.username,
        password: account.password,
        secretkey: account.secretKey,
      }),
    });
  } catch (e) {
    xbTokenCache.delete(account.id);
    return { ok: false, error: `${account.label}: token generation network/timeout (${clean(e.message).slice(0, 80)})` };
  }
  const data = await readJsonSafe(res);
  const codeRaw = data?.code ?? data?.Code ?? data?.returnCode ?? data?.ReturnCode;
  const code = Number(codeRaw);
  const token = typeof data?.token === 'string' ? data.token : findTokenValue(data);
  if (res.ok && token && (!Number.isFinite(code) || code === 200)) {
    xbTokenCache.set(account.id, { token, expiresAt: Date.now() + tokenExpiryMs(data) });
    return { ok: true, token, httpStatus: res.status, code: 200 };
  }
  xbTokenCache.delete(account.id);
  const detail = errorText(data, `HTTP ${res.status}`);
  let reason = detail;
  if (code === 103) reason = 'invalid credentials (code 103) - check username/password/secret key env values';
  else if (code === 104) reason = 'operation failed (code 104)' + (detail && !/operation failed/i.test(detail) ? ` - ${detail}` : '');
  return {
    ok: false,
    httpStatus: res.status,
    code: Number.isFinite(code) ? code : null,
    error: `${account.label}: token generation failed${res.status ? ' HTTP ' + res.status : ''} - ${reason}`,
  };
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
    note: `Live from ${account.label} via ${sourceApi} (documented token/headers; tracking body unverified - confirm in diagnostic)`,
  };
}

function xbHeaders(account, token, { xbKeyFallback = false } = {}) {
  // Documented primary headers. XB-key headers are a clearly secondary
  // fallback attempt only, because tracking docs/sample were not supplied.
  return {
    'Content-Type': 'application/json', Accept: 'application/json',
    token,
    versionnumber: 'v1',
    ...(xbKeyFallback && account.xbKey ? { XBKey: account.xbKey, 'X-XB-Key': account.xbKey } : {}),
  };
}
function xbResponseCode(data) {
  const raw = data?.ReturnCode ?? data?.returnCode ?? data?.code ?? data?.Code;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
function xbTokenExpired(httpStatus, data) {
  return httpStatus === 401 || httpStatus === 403 || xbResponseCode(data) === 101
    || /token.*(expired|invalid)|invalid.*token|unauthori[sz]ed/i.test(errorText(data, ''));
}

// Diagnostic-only response detail. The snippet is deep-sanitized before it
// can leave this module: sensitive keys, exact configured secret values,
// bearer/JWT-looking strings are redacted, then truncated to ~300 chars.
const SENSITIVE_KEY_RE = /token|secret|password|passwd|xb[-_ ]?key|api[-_ ]?key|authorization|credential/i;
export function sanitizeCourierSnippet(data, account = {}, maxLen = 300) {
  const secrets = [account.password, account.secretKey, account.xbKey]
    .map(clean).filter((v) => v.length >= 4);
  const scrubString = (value) => {
    let s = String(value);
    for (const secret of secrets) s = s.split(secret).join('[redacted]');
    return s
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
      .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-token]');
  };
  const scrub = (node, depth = 0) => {
    if (depth > 6) return '[truncated]';
    if (typeof node === 'string') return scrubString(node);
    if (Array.isArray(node)) return node.slice(0, 10).map((v) => scrub(v, depth + 1));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node).slice(0, 30)) {
        out[k] = SENSITIVE_KEY_RE.test(k) ? '[redacted]' : scrub(v, depth + 1);
      }
      return out;
    }
    return node;
  };
  let text;
  try { text = typeof data === 'string' ? scrubString(data) : JSON.stringify(scrub(data)); }
  catch { text = ''; }
  if (!text) text = data == null ? '(empty response)' : String(data);
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
}
function xbResponseMessage(data) {
  const raw = data?.ReturnMessage ?? data?.returnMessage ?? data?.message ?? data?.Message
    ?? data?.error ?? data?.Error ?? data?.errorMessage ?? data?.ErrorMessage ?? '';
  return clean(typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 180);
}
function xbAttemptDetail(account, endpoint, bodyLabel, r, outcome) {
  return {
    endpoint, body: bodyLabel, outcome,
    httpStatus: r.httpStatus || null,
    code: r.code ?? xbResponseCode(r.data),
    message: xbResponseMessage(r.data),
    snippet: sanitizeCourierSnippet(r.data, account),
  };
}
function bodyLabel(body) {
  if (Array.isArray(body)) {
    const first = body[0];
    return first && typeof first === 'object'
      ? `[{${Object.keys(first).join(',')}}]`
      : '[AWB]';
  }
  return `{${Object.keys(body).join(',')}}`;
}

async function xbPost(account, url, body, { env, fetchImpl }) {
  let tokenRes = await generateXpressbeesToken(account, { env, fetchImpl });
  if (!tokenRes.ok) return { outcome: 'error', error: tokenRes.error, httpStatus: tokenRes.httpStatus || 0, code: tokenRes.code ?? null };

  async function post(headers) {
    const res = await fetchWithTimeout(fetchImpl, url, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    return { httpStatus: res.status, data: await readJsonSafe(res) };
  }

  try {
    let r = await post(xbHeaders(account, tokenRes.token));
    if (xbTokenExpired(r.httpStatus, r.data)) {
      xbTokenCache.delete(account.id);
      tokenRes = await generateXpressbeesToken(account, { env, fetchImpl, force: true });
      if (!tokenRes.ok) return { outcome: 'error', error: tokenRes.error, httpStatus: tokenRes.httpStatus || 0, code: tokenRes.code ?? null };
      r = await post(xbHeaders(account, tokenRes.token));
    }
    // Secondary fallback only if documented headers still get an auth-style
    // rejection and an XB key is configured.
    if ((r.httpStatus === 401 || r.httpStatus === 403 || xbResponseCode(r.data) === 101) && account.xbKey) {
      r = await post(xbHeaders(account, tokenRes.token, { xbKeyFallback: true }));
    }
    return { outcome: 'response', httpStatus: r.httpStatus, data: r.data, code: xbResponseCode(r.data) };
  } catch (e) {
    return { outcome: 'error', error: `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})` };
  }
}

// Tracking body field name is undocumented, so try a bounded set of
// sensible shapes: Xpressbees doc naming first (AirWayBillNO, AWBNo),
// then common variants. Stop as soon as a real status parses; continue
// only while the answer looks like validation/empty/not-found.
export function xpressbeesAuditBodies(awb) {
  return [
    { AirWayBillNO: awb },
    { AWBNo: awb },
    { AWBNumber: awb },
    { awbNumber: awb },
    { awb },
    { AWB: awb },
    { AWBNumbers: [awb] },
    { awbNumbers: [awb] },
    [{ AWBNumber: awb }],
    [{ AirWayBillNO: awb }],
  ];
}
export function xpressbeesBulkBodies(awbs) {
  return [
    [...awbs],
    { AWBNumbers: awbs },
    { awbNumbers: awbs },
    { AWBNumber: awbs },
    [{ AWBNumber: awbs[0] }],
    { awbs },
    { awbList: awbs },
    { AWB: awbs },
  ].filter((b) => !(Array.isArray(b) && b[0] && typeof b[0] === 'object' && awbs.length > 1));
}

async function trackXpressbeesAccount(awb, account, { env, fetchImpl }) {
  const urls = xbUrls(env);
  const details = [];
  let lastError = '';
  let sawNotFound = false;

  // 1) Audit-log (summary) endpoint, body variants in order.
  for (const body of xpressbeesAuditBodies(awb)) {
    const r = await xbPost(account, urls.tracking, body, { env, fetchImpl });
    if (r.outcome === 'error') {
      // Token/auth/network failure: body variants and bulk won't fix it.
      details.push({ endpoint: 'GetShipmentAuditLog', body: bodyLabel(body), outcome: 'error',
        httpStatus: r.httpStatus || null, code: r.code ?? null, message: r.error, snippet: '' });
      return { outcome: 'error', error: r.error, details };
    }
    const parsed = r.httpStatus < 400
      ? parseXpressbees(r.data, awb, account, 'Xpressbees tracking summary API') : null;
    if (parsed) {
      details.push(xbAttemptDetail(account, 'GetShipmentAuditLog', bodyLabel(body), r, 'found'));
      return { outcome: 'found', result: parsed, details };
    }
    const authRejected = r.httpStatus === 401 || r.httpStatus === 403 || r.code === 101;
    details.push(xbAttemptDetail(account, 'GetShipmentAuditLog', bodyLabel(body), r,
      authRejected ? 'error' : (r.httpStatus >= 400 || r.code === 103) ? 'validation_error' : 'not_found'));
    if (authRejected) {
      return { outcome: 'error', details,
        error: `${account.label}: tracking auth rejected HTTP ${r.httpStatus}${r.code ? ' code ' + r.code : ''} ${xbResponseMessage(r.data)}`.trim() };
    }
    if (r.httpStatus >= 500) {
      lastError = `${account.label}: HTTP ${r.httpStatus} ${xbResponseMessage(r.data)}`.trim();
      break; // server-side failure; go straight to bulk fallback
    }
    if (r.httpStatus >= 400) {
      lastError = `${account.label}: HTTP ${r.httpStatus} ${xbResponseMessage(r.data)}`.trim();
    }
    sawNotFound = true; // 404 / validation / empty: try next shape
  }

  // 2) Bulk endpoint fallback for this single AWB (token is valid here,
  // otherwise step 1 would have returned the token error above).
  for (const body of xpressbeesBulkBodies([awb])) {
    const r = await xbPost(account, urls.bulkTracking, body, { env, fetchImpl });
    if (r.outcome === 'error') {
      details.push({ endpoint: 'GetCurrentShipmentStatus', body: bodyLabel(body), outcome: 'error',
        httpStatus: r.httpStatus || null, code: r.code ?? null, message: r.error, snippet: '' });
      return { outcome: 'error', error: r.error, details };
    }
    const parsed = r.httpStatus < 400
      ? parseXpressbees(r.data, awb, account, 'Xpressbees bulk tracking API') : null;
    // Bulk answer must not cross-assign another AWB's status.
    const explicit = collectStatusObjects(r.data)
      .some((o) => normalizeAwb(pick(o, AWB_KEYS)) === awb);
    const unlabelled = collectStatusObjects(r.data)
      .every((o) => !pick(o, AWB_KEYS));
    if (parsed && (explicit || unlabelled)) {
      details.push(xbAttemptDetail(account, 'GetCurrentShipmentStatus', bodyLabel(body), r, 'found'));
      return { outcome: 'found', result: parsed, details };
    }
    const authRejected = r.httpStatus === 401 || r.httpStatus === 403 || r.code === 101;
    details.push(xbAttemptDetail(account, 'GetCurrentShipmentStatus', bodyLabel(body), r,
      authRejected ? 'error' : (r.httpStatus >= 400 || r.code === 103) ? 'validation_error' : 'not_found'));
    if (authRejected) {
      return { outcome: 'error', details,
        error: `${account.label}: bulk tracking auth rejected HTTP ${r.httpStatus}${r.code ? ' code ' + r.code : ''} ${xbResponseMessage(r.data)}`.trim() };
    }
    if (r.httpStatus >= 500) {
      lastError = `${account.label}: bulk HTTP ${r.httpStatus} ${xbResponseMessage(r.data)}`.trim();
      break;
    }
    if (r.httpStatus >= 400) {
      lastError = `${account.label}: bulk HTTP ${r.httpStatus} ${xbResponseMessage(r.data)}`.trim();
    }
    sawNotFound = true;
  }

  if (sawNotFound) return { outcome: 'not_found', details, ...(lastError ? { warning: lastError } : {}) };
  return { outcome: 'error', error: lastError || `${account.label}: tracking failed`, details };
}

// Bulk: returns Map awb -> result for AWBs found on this account.
async function trackXpressbeesBulkAccount(awbs, account, { env, fetchImpl }) {
  const url = xbUrls(env).bulkTracking;
  const found = new Map();
  const details = [];
  for (const body of xpressbeesBulkBodies(awbs)) {
    const r = await xbPost(account, url, body, { env, fetchImpl });
    if (r.outcome === 'error') return { found, error: r.error, details };
    if (r.httpStatus < 400) {
      for (const awb of awbs) {
        const parsed = parseXpressbees(r.data, awb, account, 'Xpressbees bulk tracking API');
        // Bulk parse must match the AWB explicitly to avoid cross-assigning.
        const objects = collectStatusObjects(r.data);
        const explicit = objects.some((o) => normalizeAwb(pick(o, AWB_KEYS)) === awb);
        if (parsed && (explicit || awbs.length === 1)) found.set(awb, parsed);
      }
    }
    details.push(xbAttemptDetail(account, 'GetCurrentShipmentStatus', bodyLabel(body), r,
      found.size ? 'found' : r.httpStatus >= 400 ? 'validation_error' : 'not_found'));
    if (found.size) break;
    if (r.httpStatus === 401 || r.httpStatus === 403 || r.code === 101 || r.httpStatus >= 500) break;
  }
  return { found, details };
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
      'Demo status - no courier API configured. Set DELHIVERY_API_TOKEN_C2C / DELHIVERY_API_TOKEN_2 / DELHIVERY_API_TOKEN_3 and/or XPRESSBEES_1_* / XPRESSBEES_2_* env vars for live tracking.');
  }
  const attempts = [];
  let sawNotFound = false;
  for (const account of accounts) {
    const r = account.courier === 'Delhivery'
      ? await trackDelhiveryAccount(awb, account, fetchImpl)
      : await trackXpressbeesAccount(awb, account, { env, fetchImpl });
    attempts.push({ courier: account.courier, accountLabel: account.label, outcome: r.outcome,
      ...(r.error ? { error: r.error } : {}), ...(r.warning ? { warning: r.warning } : {}),
      // Raw-response detail (sanitized snippets) only for the Manager/Admin
      // diagnostic, never stored on AWB rows/tickets from normal refresh.
      ...(options.diagnostic && r.details ? { details: r.details } : {}) });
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
      code: r.code ?? (r.ok ? 200 : null),
      message: r.ok
        ? 'Token generation succeeded (code 200)'
        : r.code === 103
          ? 'Invalid Xpressbees credentials (code 103) - check username/password/secret key'
          : r.error,
    });
  }
  let tracking = null;
  const awb = normalizeAwb(awbInput);
  if (awb) {
    const r = await trackShipment(awb, '', DEFAULT_SERVICE_TYPE, { env, fetchImpl, diagnostic: true });
    // Distinguish the two live possibilities when a 15-prefix AWB is not
    // found: wrong body shape on a working account vs the AWB belonging
    // to an account whose credentials are currently invalid.
    let hint = '';
    const xbOk = tokenTests.filter((t) => t.ok);
    const xbBad = tokenTests.filter((t) => !t.ok);
    if (!r.found && awb.startsWith('15') && xbOk.length && xbBad.length) {
      hint = `Token is OK on ${xbOk.map((t) => t.accountLabel).join(', ')} but tracking returned empty/not-found there, `
        + `and ${xbBad.map((t) => t.accountLabel).join(', ')} credentials are invalid. `
        + `This AWB may belong to ${xbBad.map((t) => t.accountLabel).join(' / ')} — fix its XPRESSBEES_2_* env values in Vercel `
        + `(username/password/secret key exactly as Xpressbees gave, no spaces), redeploy, and rerun this diagnostic with the same AWB. `
        + `The per-attempt Xpressbees responses below show exactly what the working account returned.`;
    } else if (!r.found && awb.startsWith('15') && xbOk.length && !xbBad.length) {
      hint = 'Xpressbees token(s) OK but tracking returned empty/not-found on every account. '
        + 'Check the per-attempt responses below; if they show validation errors, screenshot this card and ask the Xpressbees RM for a GetShipmentAuditLog sample request/response.';
    }
    tracking = {
      awb, outcome: r.outcome || (r.error ? 'error' : ''), found: Boolean(r.found),
      courierPartner: r.courierPartner || '', accountLabel: r.accountLabel || '',
      status: r.status || '', location: r.location || '', scanTime: r.scanTime || '',
      expectedDate: r.expectedDate || '', note: r.note || r.error || '', hint,
      attempts: r.attempts || [],
    };
  }
  return {
    accounts, tokenTests, tracking,
    xpressbeesTokenFormatDocumented: true,
    xpressbeesTrackingBodyVerified: false,
    xpressbeesFormatVerified: false,
    note: 'Xpressbees token generation and token/versionnumber headers follow official docs. Tracking tries documented-name body variants (AirWayBillNO/AWBNo/...) on GetShipmentAuditLog, then GetCurrentShipmentStatus bulk fallback; per-attempt HTTP status, response code/message and a sanitized response snippet are shown above (secrets redacted). Tracking body is verified only when a real 15-prefix AWB succeeds here. Delhivery accounts show configured state only (token has no test endpoint).',
  };
}
