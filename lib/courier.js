// Shared multi-courier tracking service for the whole dashboard:
// AWB Master refresh, ticket tracking refresh and AI-draft shipment facts
// all go through trackShipment()/trackShipmentsBulk() here. No other code
// should call a courier API directly.
//
// Routing (Millie's corrected distinction rules, 21 Dec 2026):
//   AWB starts 36 -> Delhivery accounts first, then Xpressbees 1/2
//   AWB starts 15 -> Xpressbees Account 1/2 first, then Delhivery
//   AWB starts D1 or X1 (letter + digits) -> DTDC first
//   Xpressbees B2B (account 3, Global Tracking API) is NEVER identified by
//     a 91/95 prefix — phone numbers start with 91/95 too. It is identified
//     by (a) vendor/type hint (vendor says Xpressbees B2B/cargo/global, or
//     type B2B with an Xpressbees vendor) -> Global Tracking first;
//     (b) length only: numeric AWB of exactly 11 or 15 digits (the B2B
//     sample lengths) not starting 36/15 -> Global Tracking first;
//     (c) fallback: Global Tracking tried last for any unresolved numeric
//     AWB of 11+ digits. A 10-digit phone-like number never routes to B2B.
//   exactly 9-digit numeric -> Delhivery B2B LR public API first
//     (btob.api.delhivery.com/v2/track/{LR}?mwbn=true, no credentials;
//     verified live 21 Dec 2026). Vendor/type hint Delhivery B2B/bulk/LR
//     also routes there first regardless of length.
//   other letter+digits -> Delhivery/Xpressbees, then DTDC fallback
//   vendor hint DTDC overrides the pattern; other vendor hints order first
// A "not found" answer (or an auth/config error) on one account moves on to
// the next account/courier. One bad account never blocks the others.
//
// Delhivery accounts are the configured tokens (C2C/B2B/B2C client tokens,
// DELHIVERY_API_TOKEN_2 second account, DELHIVERY_API_TOKEN_3 third
// account, DELHIVERY_API_TOKEN default). FR U has 3 Delhivery accounts.
// Xpressbees accounts 1, 2 and 3 (B2B) come from XPRESSBEES_<n>_* env vars
// (username/password/secret key/XB key), Auth Type New: a token is
// generated from userauthapis.xbees.in and cached internally (Millie never
// generates a token manually). Accounts 1/2 track via the verified
// apishipmenttracking.xbees.in audit log; account 3 (B2B cargo) tracks via
// the Global Tracking API https://global-api.xbees.in/global/v1/tracking/{AWB}
// whose auth header style is unverified, so bounded header variants are
// tried and shown sanitized in the diagnostic. AddCargoManifestDetails
// (order creation) and Delhivery B2B LR tracking are intentionally NOT
// implemented — tracking only. Delhivery B2B LR tracking IS included
// (public endpoint, no env/token needed).
//
// Xpressbees official order-creation docs document token generation exactly:
// POST {username, password, secretkey}; success {token, code:200}; subsequent
// calls use headers token + versionnumber: v1. Tracking format was verified
// live on 21 Dec 2026 via the Manager/Admin diagnostic: audit-log body is
// {"AWBNumber": awb}; ReturnCode 100 + ShipmentLogDetails = found;
// ReturnCode 103 "Details not found" + empty logs = AWB not on that account.
// DTDC supplied its exact getTrackDetails sample on 23 Dec 2026: header
// x-access-token is "<tracking-username>:<token>" (no api-key header) and
// body is {trkType:"cnno", strcnno:awb, addtnlDtl:"Y"} (no service type).
// That documented sample is always the primary attempt. Previous bounded
// header/body variants remain only as fallback after primary auth or
// validation failure. Flexible response parsing and sanitized per-attempt
// diagnostic detail are included; a successful fallback combo+shape is
// cached in-process and tried immediately after the documented sample.
// Errors returned here are sanitized: never tokens/secrets.
export const SERVICE_TYPES = ['C2C', 'B2B', 'B2C'];
export const DEFAULT_SERVICE_TYPE = 'C2C';
export const DELHIVERY_TOKEN_ENV = {
  C2C: 'DELHIVERY_API_TOKEN_C2C',
  B2B: 'DELHIVERY_API_TOKEN_B2B',
  B2C: 'DELHIVERY_API_TOKEN_B2C',
};
export const DELHIVERY_B2B_LR_DEFAULT_URL = 'https://btob.api.delhivery.com/v2/track';
export const DTDC_DEFAULT_TRACKING_URL = 'https://blktracksvc.dtdc.com/dtdc-api/rest/JSONCnTrk/getTrackDetails';
export const XPRESSBEES_DEFAULT_URLS = {
  token: 'https://userauthapis.xbees.in/api/auth/generateToken',
  tracking: 'https://apishipmenttracking.xbees.in/GetShipmentAuditLog',
  bulkTracking: 'https://apishipmenttracking.xbees.in/GetCurrentShipmentStatus',
  // B2B account 3: GET {globalTracking}/{AWB}
  globalTracking: 'https://global-api.xbees.in/global/v1/tracking',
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
  for (const n of [1, 2, 3]) {
    const p = `XPRESSBEES_${n}_`;
    const account = {
      courier: 'Xpressbees', id: `xpressbees-${n}`,
      // Account 3 is the B2B cargo account and tracks through the Global
      // Tracking API, not the account 1/2 audit log.
      kind: n === 3 ? 'b2b-global' : 'audit-log',
      label: n === 3 ? 'Xpressbees B2B Account 3' : `Xpressbees Account ${n}`,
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


// DTDC is one account. DTDC's documented sample (23 Dec 2026) needs only
// x-access-token: "<tracking-username>:<token>"; DTDC_ACCESS_TOKEN should
// hold the token part after the colon (a full username:token value is also
// accepted as-is). API key/password are optional legacy fallback only.
// Customer code/username have documented FR U defaults but can be
// overridden by env.
export function dtdcAccount(env = process.env) {
  const account = {
    courier: 'DTDC', id: 'dtdc', label: 'DTDC',
    apiKey: clean(env?.DTDC_API_KEY),
    accessToken: clean(env?.DTDC_ACCESS_TOKEN),
    username: clean(env?.DTDC_TRACKING_USERNAME) || 'SL3283_trk_json',
    password: clean(env?.DTDC_TRACKING_PASSWORD),
    customerCode: clean(env?.DTDC_CUSTOMER_CODE) || 'SL3283',
    serviceType: clean(env?.DTDC_SERVICE_TYPE),
    trackingUrl: clean(env?.DTDC_TRACKING_URL) || DTDC_DEFAULT_TRACKING_URL,
  };
  account.documentedAuthConfigured = Boolean(account.accessToken);
  account.headerAuthConfigured = Boolean(account.apiKey && account.accessToken);
  account.basicAuthConfigured = Boolean(account.username && account.password);
  // The documented sample needs only the access token (username has a
  // default), so DTDC is configured when DTDC_ACCESS_TOKEN is present.
  // API key/password are optional fallback credentials, not requirements.
  account.configured = Boolean(account.accessToken);
  const anySet = Boolean(account.apiKey || account.accessToken || account.password
    || clean(env?.DTDC_TRACKING_USERNAME) || clean(env?.DTDC_CUSTOMER_CODE)
    || clean(env?.DTDC_SERVICE_TYPE) || clean(env?.DTDC_TRACKING_URL));
  account.partiallyConfigured = anySet && !account.configured;
  account.missingEnv = account.configured ? [] : ['DTDC_ACCESS_TOKEN'];
  return account;
}
export function dtdcAccounts(env = process.env) {
  const account = dtdcAccount(env);
  return account.configured || account.partiallyConfigured ? [account] : [];
}
// DTDC distinction (Millie): AWB starts D1 or X1 — letter D/X, then digit 1,
// then more digits (examples D1023659017, X1005391104; 7-13 digits total).
export const isDtdcAwbPattern = (awb) => /^[DX]1\d{6,12}$/.test(normalizeAwb(awb));
export const isLetterAwbPattern = (awb) => /^[A-Z]{1,2}\d{7,13}$/.test(normalizeAwb(awb));

// Xpressbees B2B distinction (Millie): NEVER by 91/95 prefix (phone numbers
// start 91/95). Length-only signal: numeric AWB of exactly 11 or 15 digits
// (the B2B sample lengths 91697698278 / 953668860200261) not starting 36/15.
export const isXpressbeesB2bLengthPattern = (awb) => {
  const a = normalizeAwb(awb);
  return /^\d{11}$|^\d{15}$/.test(a) && !a.startsWith('36') && !a.startsWith('15');
};
// Fallback signal: any unresolved numeric AWB of 11+ digits may try Global
// Tracking last. 10-digit phone-like numbers are excluded.
export const isLongNumericAwb = (awb) => /^\d{11,18}$/.test(normalizeAwb(awb));

// Vendor/type hint for the B2B account: vendor text says Xpressbees plus
// B2B/cargo/global, or the row type is B2B with an Xpressbees vendor.
export function isXpressbeesB2bHint(partnerHint = '', serviceType = '') {
  const hint = clean(partnerHint).toLowerCase();
  const isXb = hint.includes('xpress') || hint.includes('xbees');
  if (!isXb) return false;
  if (/b2b|cargo|global/.test(hint)) return true;
  return clean(serviceType).toUpperCase() === 'B2B';
}
// Delhivery B2B bulk LR distinction: LR number is exactly 9 digits
// (sample 323444260). Vendor/type hint Delhivery B2B/bulk/LR also routes
// to the public LR API first regardless of AWB length.
export const isDelhiveryLrPattern = (awb) => /^\d{9}$/.test(normalizeAwb(awb));
export function isDelhiveryLrHint(partnerHint = '', serviceType = '') {
  const hint = clean(partnerHint).toLowerCase();
  if (!hint.includes('delhivery')) return false;
  if (/b2b|bulk|\blr\b|l\.r\./.test(hint)) return true;
  return clean(serviceType).toUpperCase() === 'B2B';
}
export const delhiveryLrAccount = () => ({
  courier: 'Delhivery', id: 'delhivery-b2b-lr', kind: 'b2b-lr',
  label: 'Delhivery B2B LR (public)', serviceType: 'B2B', public: true,
});
export const xpressbeesAuditAccounts = (env = process.env) =>
  xpressbeesAccounts(env).filter((a) => a.kind !== 'b2b-global');
export const xpressbeesB2bAccounts = (env = process.env) =>
  xpressbeesAccounts(env).filter((a) => a.kind === 'b2b-global');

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
  const xb = [1, 2, 3].map((n) => {
    const found = xpressbeesAccounts(env).find((a) => a.id === `xpressbees-${n}`);
    return {
      courier: 'Xpressbees', id: `xpressbees-${n}`,
      label: n === 3 ? 'Xpressbees B2B Account 3' : `Xpressbees Account ${n}`,
      configured: Boolean(found?.configured),
      partiallyConfigured: Boolean(found?.partiallyConfigured),
      missingEnv: found ? found.missingEnv
        : [`XPRESSBEES_${n}_USERNAME`, `XPRESSBEES_${n}_PASSWORD`, `XPRESSBEES_${n}_SECRET_KEY`, `XPRESSBEES_${n}_XB_KEY`],
    };
  });
  const dtdc = dtdcAccount(env);
  return [...delhivery, {
    courier: 'Delhivery', id: 'delhivery-b2b-lr', label: 'Delhivery B2B LR (public)',
    configured: true, partiallyConfigured: false, public: true, missingEnv: [],
  }, ...xb, {
    courier: 'DTDC', id: 'dtdc', label: 'DTDC',
    configured: dtdc.configured,
    partiallyConfigured: dtdc.partiallyConfigured,
    missingEnv: dtdc.missingEnv,
  }];
}

// Ordered account list for one AWB. Exported for tests/diagnostic.
export function routingOrder(awb, { partnerHint = '', serviceType = DEFAULT_SERVICE_TYPE, env = process.env } = {}) {
  const a = normalizeAwb(awb);
  const service = normalizeServiceType(serviceType);
  const delhivery = delhiveryAccounts(env).sort((x, y) => {
    const rank = (acc) => acc.serviceType === service ? 0 : acc.serviceType ? 1 : 2;
    return rank(x) - rank(y);
  });
  const xb = xpressbeesAuditAccounts(env); // accounts 1/2, verified audit log
  const xbB2b = xpressbeesB2bAccounts(env); // account 3, Global Tracking API
  const dtdc = dtdcAccounts(env);
  const lr = [delhiveryLrAccount()]; // public API, always available
  const lrFallback = isDelhiveryLrPattern(a) ? lr : [];
  const hint = clean(partnerHint).toLowerCase();
  // Global Tracking as last-resort fallback only for long numeric AWBs
  // (11+ digits); a 10-digit phone-like number never reaches it.
  const globalFallback = isLongNumericAwb(a) ? xbB2b : [];
  let ordered;
  if (isDelhiveryLrHint(partnerHint, service)) {
    // Vendor/type says Delhivery B2B/bulk/LR: public LR API first.
    ordered = [...lr, ...delhivery, ...xb, ...dtdc, ...globalFallback];
  } else if (isXpressbeesB2bHint(partnerHint, service)) {
    // Vendor/type says Xpressbees B2B: Global Tracking first.
    ordered = [...xbB2b, ...delhivery, ...xb, ...dtdc];
  } else if (hint.includes('dtdc')) ordered = [...dtdc, ...delhivery, ...xb, ...lrFallback, ...globalFallback];
  else if (a.startsWith('36')) ordered = [...delhivery, ...xb, ...globalFallback];
  else if (a.startsWith('15')) ordered = [...xb, ...delhivery, ...globalFallback];
  else if (isDtdcAwbPattern(a)) ordered = [...dtdc, ...delhivery, ...xb];
  else if (isDelhiveryLrPattern(a)) {
    // Exactly 9 digits: Delhivery B2B LR public API first, then fallback.
    ordered = [...lr, ...delhivery, ...xb, ...dtdc];
  }
  else if (hint.includes('xpress') || hint.includes('xbees')) {
    // Plain Xpressbees vendor: audit accounts first; B2B-length AWBs then
    // try Global Tracking before the other couriers.
    ordered = isXpressbeesB2bLengthPattern(a)
      ? [...xb, ...xbB2b, ...dtdc, ...delhivery]
      : [...xb, ...dtdc, ...delhivery, ...lrFallback, ...globalFallback];
  } else if (isXpressbeesB2bLengthPattern(a)) {
    // Length-only B2B signal (exactly 11 or 15 digits, not 36/15 — the
    // 91/95 prefix itself is never used): Global Tracking first. This
    // outranks a generic Delhivery vendor/default hint because Delhivery
    // AWBs are 36-prefix; an 11/15-digit non-36/15 AWB is not Delhivery's.
    ordered = [...xbB2b, ...delhivery, ...xb];
  } else if (hint.includes('delhivery')) ordered = [...delhivery, ...dtdc, ...xb, ...lrFallback, ...globalFallback];
  else if (isLetterAwbPattern(a)) ordered = [...delhivery, ...xb, ...dtdc];
  else ordered = [...delhivery, ...xb, ...globalFallback];
  // De-dupe while preserving order (globalFallback can repeat xbB2b).
  const seen = new Set();
  return ordered.filter((acc) => (seen.has(acc.id) ? false : (seen.add(acc.id), true)));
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

// ---- Delhivery B2B bulk LR (public endpoint, no credentials) ----
// Verified live 21 Dec 2026: GET https://btob.api.delhivery.com/v2/track/
// {LR}?mwbn=true with NO credential/API key returned {status:"DELIVERED",
// location, timestamp, lrnum, origin_city, destination_city, scan_remark,
// mwbn, pickup_date, manifested_date, delivered_date, estimated_date,
// promised_delivery_date, total_weight, client_name, origin_branch,
// destination_branch}. Anyone with an LR number can read this, so it is
// used inside the dashboard only and LR links are never shared outside.
// No env/token needed; DELHIVERY_B2B_LR_TRACKING_URL can override the base.
function parseLrDateTime(value) {
  const v = clean(value);
  if (!v) return '';
  // ISO-like without timezone is IST wall time from Delhivery.
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(v)) {
    const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - 5.5 * 3600000;
    return new Date(utc).toISOString();
  }
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

function parseDelhiveryLr(data, awb, account) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const lrnum = clean(data.lrnum || data.lrNum || data.LRNum || '');
  if (lrnum && normalizeAwb(lrnum) !== awb) return null;
  const rawStatus = clean(data.status || data.Status || '');
  if (!rawStatus || NOT_FOUND_RE.test(rawStatus)) return null;
  // Title-case shouty statuses (DELIVERED -> Delivered) so stage derivation
  // and display read naturally; keep the raw code in statusCode.
  const status = /^[A-Z][A-Z _-]*$/.test(rawStatus)
    ? rawStatus.toLowerCase().replace(/(^|[\s_-])\w/g, (c) => c.toUpperCase()).replace(/[_-]/g, ' ')
    : rawStatus;
  const route = [clean(data.origin_city), clean(data.destination_city)].filter(Boolean).join(' → ');
  const expectedRaw = clean(data.estimated_date || data.promised_delivery_date || '');
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'Delhivery', partner: 'Delhivery',
    accountLabel: account.label, accountId: account.id,
    sourceApi: 'Delhivery B2B LR track API (public)',
    serviceType: 'B2B',
    status, statusCode: rawStatus.toUpperCase(),
    location: clean(data.location || data.destination_branch || data.destination_city),
    instruction: [clean(data.scan_remark), route].filter(Boolean).join(' · '),
    scanTime: parseLrDateTime(data.timestamp || data.delivered_date || ''),
    expectedDate: expectedRaw ? expectedRaw.slice(0, 10) : '',
    masterWaybill: clean(data.mwbn || ''),
    clientName: clean(data.client_name || data.clientName || ''), // secondary only; AWB Master file is ownership source
    demo: false,
    note: 'Live from Delhivery B2B LR public track API (no credential needed)',
  };
}

async function trackDelhiveryLrAccount(awb, account, { env, fetchImpl }) {
  const base = (clean(env?.DELHIVERY_B2B_LR_TRACKING_URL) || DELHIVERY_B2B_LR_DEFAULT_URL).replace(/\/+$/, '');
  const url = base.includes('{LR}')
    ? base.replace('{LR}', encodeURIComponent(awb))
    : `${base}/${encodeURIComponent(awb)}?mwbn=true`;
  const detail = (outcome, httpStatus, data, message) => ({
    endpoint: 'Delhivery B2B LR track API', body: 'GET /v2/track/{LR}?mwbn=true',
    auth: 'none (public)', outcome, httpStatus: httpStatus || null,
    code: null, message: message || '',
    snippet: data == null ? '' : sanitizeCourierSnippet(data, account),
  });
  let res;
  try {
    res = await fetchWithTimeout(fetchImpl, url, { headers: { Accept: 'application/json' } });
  } catch (e) {
    const error = `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})`;
    return { outcome: 'error', error, details: [detail('error', null, null, error)] };
  }
  const data = await readJsonSafe(res);
  const message = errorText(data, '');
  if (res.status === 404 || NOT_FOUND_RE.test(message)) {
    return { outcome: 'not_found', details: [detail('not_found', res.status, data, message)] };
  }
  if (!res.ok) {
    const error = `${account.label}: HTTP ${res.status} ${message}`.trim();
    return { outcome: 'error', error, details: [detail('error', res.status, data, message)] };
  }
  const parsed = parseDelhiveryLr(data, awb, account);
  if (parsed) return { outcome: 'found', result: parsed, details: [detail('found', res.status, data, message)] };
  return { outcome: 'not_found', details: [detail('not_found', res.status, data, message)] };
}

// ---- Xpressbees (documented token/headers; tracking body verified live) ----
const xbTokenCache = new Map(); // accountId -> {token, expiresAt}
export function clearXpressbeesTokenCache() { xbTokenCache.clear(); }

function xbUrls(env) {
  return {
    token: clean(env?.XPRESSBEES_TOKEN_URL) || XPRESSBEES_DEFAULT_URLS.token,
    tracking: clean(env?.XPRESSBEES_TRACKING_URL) || XPRESSBEES_DEFAULT_URLS.tracking,
    bulkTracking: clean(env?.XPRESSBEES_BULK_TRACKING_URL) || XPRESSBEES_DEFAULT_URLS.bulkTracking,
    globalTracking: clean(env?.XPRESSBEES_GLOBAL_TRACKING_URL) || XPRESSBEES_DEFAULT_URLS.globalTracking,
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
  'cnStatus', 'CnStatus', 'consignmentStatus', 'ConsignmentStatus', 'shipment_status', 'current_status',
  'statusDesc', 'StatusDesc', 'statusDescription', 'StatusDescription', 'deliveryStatus', 'DeliveryStatus',
  'podStatus', 'PodStatus', 'event', 'Event', 'activity', 'Activity', 'activityDesc', 'ActivityDesc',
  'scanType', 'ScanType', 'scanDescription', 'ScanDescription', 'eventDescription', 'EventDescription',
  'milestone', 'Milestone', 'remarks', 'Remarks', 'remark', 'Remark', 'description', 'Description'];
const LOCATION_KEYS = ['location', 'Location', 'currentLocation', 'CurrentLocation', 'current_location',
  'locationName', 'LocationName',
  'hub', 'Hub', 'hubName', 'HubName', 'hubLocation', 'HubLocation', 'city', 'City', 'cityName', 'CityName',
  'scanLocation', 'ScanLocation', 'scan_location', 'facility', 'Facility', 'facilityName', 'FacilityName',
  'branch', 'Branch', 'branchName', 'BranchName', 'origin', 'Origin'];
const TIME_KEYS = ['ShipmentStatusDateTime', 'shipmentStatusDateTime', 'scanDateTime', 'ScanDateTime',
  'scanDate', 'ScanDate', 'eventDateTime', 'EventDateTime', 'eventDate', 'EventDate',
  'activityDateTime', 'ActivityDateTime', 'activityDate', 'ActivityDate',
  'statusDateTime', 'StatusDateTime', 'statusDate', 'StatusDate',
  'dateTime', 'DateTime', 'timestamp', 'Timestamp', 'eventTime', 'EventTime',
  'updatedAt', 'UpdatedAt', 'date', 'Date', 'scanTime', 'ScanTime', 'time', 'Time', 'createdAt',
  'scan_datetime', 'event_time', 'status_datetime', 'last_scan_time', 'lastScanTime', 'last_scan_at'];
const EDD_KEYS = ['expectedDeliveryDate', 'ExpectedDeliveryDate', 'estimatedDeliveryDate', 'EstimatedDeliveryDate',
  'expected_delivery_date', 'estimated_delivery_date',
  'edd', 'EDD', 'expectedDate', 'ExpectedDate', 'promisedDeliveryDate', 'PromisedDeliveryDate',
  'promisedDate', 'PromisedDate', 'deliveryDate', 'DeliveryDate'];
const AWB_KEYS = ['awb', 'AWB', 'awbNumber', 'AWBNumber', 'awbNo', 'AWBNo', 'waybill', 'Waybill', 'airWayBillNo', 'AirWayBillNO',
  'cnNo', 'CnNo', 'cnno', 'Cnno', 'strCnno', 'StrCnno', 'consignmentNo', 'ConsignmentNo',
  'trackingNo', 'TrackingNo', 'trackingNumber', 'TrackingNumber'];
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
// Xpressbees status codes seen/expected in ShipmentLogDetails. Description
// text wins for display; the code label is the fallback and is appended when
// the description does not already carry the meaning, so stage derivation
// (lib/awb-core.js) always sees e.g. "Delivered" / "Out for Delivery".
// Unknown codes (e.g. DRC) rely on Description/Process text only.
export const XB_STATUS_LABELS = {
  DLVD: 'Delivered', DLV: 'Delivered', DELIVERED: 'Delivered',
  OFD: 'Out for Delivery', OUT_FOR_DELIVERY: 'Out for Delivery',
  NDR: 'NDR - Undelivered', UND: 'Undelivered', UNDELIVERED: 'Undelivered',
  RTO: 'RTO - Return to Origin', RTOD: 'RTO Delivered',
  INT: 'In Transit', INTRANSIT: 'In Transit', IN_TRANSIT: 'In Transit',
  PKD: 'Picked Up', PICKED: 'Picked Up', PICKUP: 'Picked Up',
  MAN: 'Manifested', MANIFESTED: 'Manifested', BOOKED: 'Booked',
  HOLD: 'On Hold', LOST: 'Lost', DAMAGED: 'Damaged',
};

// "20-12-2026 18:06:59" (dd-MM-yyyy HH:mm:ss, IST) -> ISO UTC string.
export function parseXbDateTime(value) {
  const v = clean(value);
  const m = v.match(/^(\d{2})-(\d{2})-(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const [, dd, mm, yyyy, hh = '00', mi = '00', ss = '00'] = m;
    const utc = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +mi, +ss) - 5.5 * 3600000;
    return new Date(utc).toISOString();
  }
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

function xbLogStatus(entry) {
  const code = clean(entry?.ShipmentStatus || entry?.shipmentStatus || '').toUpperCase();
  const label = XB_STATUS_LABELS[code] || '';
  const description = clean(entry?.Description || entry?.description || '');
  const process = clean(entry?.Process || entry?.process || '');
  let status = description || label || process || code;
  if (label && description && !description.toLowerCase().includes(label.split(' - ')[0].toLowerCase())) {
    status = `${description} (${label})`;
  }
  return { code, status };
}

function parseXpressbees(data, awb, account, sourceApi, noteText = '') {
  const logs = Array.isArray(data?.ShipmentLogDetails) ? data.ShipmentLogDetails
    : Array.isArray(data?.shipmentLogDetails) ? data.shipmentLogDetails : null;
  if (logs) {
    if (!logs.length) return null;
    // Latest entry by ShipmentStatusDateTime; ties keep first (XB returns
    // newest first). Never fall back to the last/oldest entry.
    let best = logs[0]; let bestTime = -Infinity;
    for (const entry of logs) {
      const iso = parseXbDateTime(entry?.ShipmentStatusDateTime || entry?.shipmentStatusDateTime || pick(entry, TIME_KEYS));
      const t = iso ? new Date(iso).getTime() : NaN;
      if (Number.isFinite(t) && t > bestTime) { bestTime = t; best = entry; }
    }
    const { code, status } = xbLogStatus(best);
    if (!status || NOT_FOUND_RE.test(status)) return null;
    const cityState = [clean(best.City), clean(best.State)].filter(Boolean).join(', ');
    const location = [clean(best.HubLocation || best.hubLocation), cityState].filter(Boolean).join(' · ');
    const eddRaw = pick(best, EDD_KEYS) || logs.map((o) => pick(o, EDD_KEYS)).find(Boolean)
      || pick(data, EDD_KEYS) || '';
    return {
      found: true, outcome: 'found', awb,
      courierPartner: 'Xpressbees', partner: 'Xpressbees',
      accountLabel: account.label, accountId: account.id, sourceApi,
      serviceType: account.kind === 'b2b-global' ? 'B2B' : '',
      status, statusCode: code,
      location,
      instruction: clean(best.Process || best.process || ''),
      scanTime: parseXbDateTime(best.ShipmentStatusDateTime || best.shipmentStatusDateTime || pick(best, TIME_KEYS)),
      expectedDate: eddRaw ? (parseXbDateTime(eddRaw).slice(0, 10) || eddRaw) : '',
      demo: false,
      note: noteText || `Live from ${account.label} via ${sourceApi} (verified AWBNumber audit-log format)`,
    };
  }
  // Generic fallback for unexpected shapes (kept defensive).
  if (!data || NOT_FOUND_RE.test(clean(data?.message || data?.Message || data?.error || ''))) {
    if (!collectStatusObjects(data).length) return null;
  }
  const objects = collectStatusObjects(data)
    .filter((o) => { const a = pick(o, AWB_KEYS); return !a || normalizeAwb(a) === awb; });
  if (!objects.length) return null;
  let best = objects[0];
  let bestTime = -Infinity;
  for (const o of objects) {
    const iso = parseXbDateTime(pick(o, TIME_KEYS));
    const t = iso ? new Date(iso).getTime() : NaN;
    if (Number.isFinite(t) && t > bestTime) { bestTime = t; best = o; }
  }
  const status = pick(best, STATUS_KEYS);
  if (!status || NOT_FOUND_RE.test(status)) return null;
  const expected = pick(best, EDD_KEYS) || objects.map((o) => pick(o, EDD_KEYS)).find(Boolean) || '';
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'Xpressbees', partner: 'Xpressbees',
    accountLabel: account.label, accountId: account.id, sourceApi,
    serviceType: account.kind === 'b2b-global' ? 'B2B' : '',
    status,
    location: pick(best, LOCATION_KEYS),
    instruction: pick(best, ['instruction', 'Instruction', 'instructions', 'Instructions', 'remarks', 'Remarks']),
    scanTime: parseXbDateTime(pick(best, TIME_KEYS)) || pick(best, TIME_KEYS),
    expectedDate: expected ? (parseXbDateTime(expected).slice(0, 10) || expected) : '',
    demo: false,
    note: noteText || `Live from ${account.label} via ${sourceApi} (verified AWBNumber audit-log format)`,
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
const SENSITIVE_KEY_RE = /token|secret|password|passwd|xb[-_ ]?key|api[-_ ]?key|access[-_ ]?token|authorization|credential/i;
function courierSecretValues(account = {}, extraSecrets = []) {
  return [account.password, account.secretKey, account.xbKey, account.apiKey, account.accessToken,
    ...(extraSecrets || [])]
    .map(clean).filter((v) => v.length >= 4);
}
export function scrubCourierText(value, account = {}, extraSecrets = []) {
  let s = String(value ?? '');
  for (const secret of courierSecretValues(account, extraSecrets)) {
    s = s.split(secret).join('[redacted]');
  }
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-token]');
}
export function sanitizeCourierSnippet(data, account = {}, maxLen = 300, extraSecrets = []) {
  const scrubString = (value) => scrubCourierText(value, account, extraSecrets);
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

// Verified live 21 Dec 2026: the audit-log body is exactly
// {"AWBNumber": awb}. Other shapes return ReturnCode 103
// "Please provide AWB number". On the wrong account the correct shape
// returns 103 "Details not found" with empty ShipmentLogDetails — that is
// the true not-found signal; routing then tries the next account.
export function xpressbeesAuditBody(awb) {
  return { AWBNumber: awb };
}

async function trackXpressbeesAccount(awb, account, { env, fetchImpl }) {
  const urls = xbUrls(env);
  const details = [];
  const body = xpressbeesAuditBody(awb);
  const r = await xbPost(account, urls.tracking, body, { env, fetchImpl });
  if (r.outcome === 'error') {
    details.push({ endpoint: 'GetShipmentAuditLog', body: bodyLabel(body), outcome: 'error',
      httpStatus: r.httpStatus || null, code: r.code ?? null, message: r.error, snippet: '' });
    return { outcome: 'error', error: r.error, details };
  }
  const logs = Array.isArray(r.data?.ShipmentLogDetails) ? r.data.ShipmentLogDetails : null;
  const parsed = r.httpStatus < 400
    ? parseXpressbees(r.data, awb, account, 'Xpressbees tracking summary API') : null;
  if (parsed && (r.code === 100 || r.code == null || (logs && logs.length))) {
    details.push(xbAttemptDetail(account, 'GetShipmentAuditLog', bodyLabel(body), r, 'found'));
    return { outcome: 'found', result: parsed, details };
  }
  const message = xbResponseMessage(r.data);
  const authRejected = r.httpStatus === 401 || r.httpStatus === 403 || r.code === 101;
  // True not-found: 103 "Details not found" / empty logs (wrong account),
  // or HTTP 404. Other 103s are validation errors — recorded, routing
  // still continues to the next account.
  const notFound = r.httpStatus === 404
    || (r.code === 103 && (/details not found/i.test(message) || (logs && logs.length === 0 && !/provide awb/i.test(message))))
    || (r.httpStatus < 400 && logs && logs.length === 0 && r.code !== 103);
  const outcome = authRejected ? 'error' : notFound ? 'not_found'
    : (r.httpStatus >= 400 || r.code === 103) ? 'validation_error' : 'not_found';
  details.push(xbAttemptDetail(account, 'GetShipmentAuditLog', bodyLabel(body), r, outcome));
  if (authRejected) {
    return { outcome: 'error', details,
      error: `${account.label}: tracking auth rejected HTTP ${r.httpStatus}${r.code ? ' code ' + r.code : ''} ${message}`.trim() };
  }
  if (notFound) return { outcome: 'not_found', details };
  if (r.httpStatus >= 400) {
    return { outcome: 'error', details,
      error: `${account.label}: HTTP ${r.httpStatus} ${message}`.trim() };
  }
  if (r.code === 103) {
    return { outcome: 'error', details,
      error: `${account.label}: validation error code 103 - ${message || 'unknown'}` };
  }
  return { outcome: 'not_found', details };
}

// ---- Xpressbees B2B account 3: Global Tracking API ----
// GET https://global-api.xbees.in/global/v1/tracking/{AWB}
// Token generation is the documented flow and happens internally; which
// auth header the Global API wants is unverified, so bounded variants are
// tried in order and every attempt is recorded sanitized for the
// Manager/Admin diagnostic: documented token+versionnumber headers first,
// then Authorization Bearer, then XB-Key, then no auth. The first auth
// style that returns a real status (or a clean not-found) is cached
// in-process and tried first on later refreshes. Tracking only —
// AddCargoManifestDetails (order creation) is intentionally not used.
const xbGlobalAuthCache = new Map(); // accountId -> auth label
export function clearXpressbeesGlobalAuthCache() { xbGlobalAuthCache.clear(); }

function xbGlobalAuthVariants(account, token) {
  return [
    { label: 'token + versionnumber v1', needsToken: true,
      headers: { token, versionnumber: 'v1' } },
    { label: 'Authorization Bearer', needsToken: true,
      headers: { Authorization: 'Bearer ' + token } },
    ...(account.xbKey ? [{ label: 'XB-Key', needsToken: false,
      headers: { 'XB-Key': account.xbKey } }] : []),
    { label: 'no auth', needsToken: false, headers: {} },
  ];
}

async function trackXpressbeesB2bAccount(awb, account, { env, fetchImpl }) {
  const details = [];
  const base = xbUrls(env).globalTracking.replace(/\/+$/, '');
  const url = base.includes('{AWB}')
    ? base.replace('{AWB}', encodeURIComponent(awb))
    : `${base}/${encodeURIComponent(awb)}`;
  let tokenRes = await generateXpressbeesToken(account, { env, fetchImpl });
  if (!tokenRes.ok) {
    // Token failure is recorded, but XB-Key / no-auth variants do not need
    // a token, so they are still tried below before giving up.
    details.push({ endpoint: 'Global Tracking API', body: 'GET /tracking/{AWB}', auth: 'token generation',
      outcome: 'error', httpStatus: tokenRes.httpStatus || null, code: tokenRes.code ?? null,
      message: tokenRes.error, snippet: '' });
  }
  let variants = xbGlobalAuthVariants(account, tokenRes.ok ? tokenRes.token : '');
  if (!tokenRes.ok) variants = variants.filter((v) => !v.needsToken);
  const cachedLabel = xbGlobalAuthCache.get(account.id);
  if (cachedLabel) {
    variants.sort((x, y) => (x.label === cachedLabel ? -1 : y.label === cachedLabel ? 1 : 0));
  }
  let sawNotFound = false;
  let lastError = tokenRes.ok ? '' : tokenRes.error;
  let tokenRefreshed = false;

  for (const variant of variants) {
    let httpStatus = 0; let data = null;
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...variant.headers },
      });
      httpStatus = res.status;
      data = await readJsonSafe(res);
    } catch (e) {
      lastError = `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})`;
      details.push({ endpoint: 'Global Tracking API', body: 'GET /tracking/{AWB}', auth: variant.label,
        outcome: 'error', httpStatus: null, code: null, message: lastError, snippet: '' });
      return { outcome: 'error', error: lastError, details };
    }
    const code = xbResponseCode(data);
    const message = xbResponseMessage(data);
    const detail = (outcome) => ({
      endpoint: 'Global Tracking API', body: 'GET /tracking/{AWB}', auth: variant.label, outcome,
      httpStatus, code, message,
      snippet: sanitizeCourierSnippet(data, account, 300, tokenRes.ok ? [tokenRes.token] : []),
    });
    const parsed = httpStatus < 400
      ? parseXpressbees(data, awb, account, 'Xpressbees Global Tracking API (B2B)',
        `Live from ${account.label} via Global Tracking API`) : null;
    if (parsed) {
      details.push(detail('found'));
      xbGlobalAuthCache.set(account.id, variant.label);
      return { outcome: 'found', result: parsed, details };
    }
    const authRejected = httpStatus === 401 || httpStatus === 403 || code === 101
      || /unauthori[sz]ed|invalid (token|api[-_ ]?key|xb[-_ ]?key)|authentication/i.test(message);
    if (authRejected) {
      details.push(detail('error'));
      lastError = `${account.label}: Global Tracking auth rejected (${variant.label}) HTTP ${httpStatus}`
        + `${message ? ' - ' + message : ''} - check XPRESSBEES_3_* env values`;
      // One token refresh + retry of the documented header style, in case
      // the cached token had expired.
      if (variant.needsToken && tokenRes.ok && !tokenRefreshed) {
        tokenRefreshed = true;
        xbTokenCache.delete(account.id);
        const fresh = await generateXpressbeesToken(account, { env, fetchImpl, force: true });
        if (fresh.ok) {
          tokenRes = fresh;
          variants = xbGlobalAuthVariants(account, fresh.token)
            .filter((v) => variants.some((x) => x.label === v.label));
          // Re-queue remaining variants with the fresh token by restarting
          // the loop over the not-yet-tried labels plus this one.
          const tried = new Set(details.map((d) => d.auth));
          const retry = variants.filter((v) => v.label === variant.label || !tried.has(v.label));
          for (const v2 of retry) {
            let hs2 = 0; let data2 = null;
            try {
              const res2 = await fetchWithTimeout(fetchImpl, url, {
                method: 'GET', headers: { Accept: 'application/json', ...v2.headers },
              });
              hs2 = res2.status; data2 = await readJsonSafe(res2);
            } catch (e) {
              lastError = `${account.label}: network/timeout (${clean(e.message).slice(0, 80)})`;
              details.push({ endpoint: 'Global Tracking API', body: 'GET /tracking/{AWB}', auth: v2.label,
                outcome: 'error', httpStatus: null, code: null, message: lastError, snippet: '' });
              return { outcome: 'error', error: lastError, details };
            }
            const code2 = xbResponseCode(data2);
            const message2 = xbResponseMessage(data2);
            const detail2 = (outcome) => ({
              endpoint: 'Global Tracking API', body: 'GET /tracking/{AWB}', auth: v2.label, outcome,
              httpStatus: hs2, code: code2, message: message2,
              snippet: sanitizeCourierSnippet(data2, account, 300, [fresh.token]),
            });
            const parsed2 = hs2 < 400
              ? parseXpressbees(data2, awb, account, 'Xpressbees Global Tracking API (B2B)',
                `Live from ${account.label} via Global Tracking API`) : null;
            if (parsed2) {
              details.push(detail2('found'));
              xbGlobalAuthCache.set(account.id, v2.label);
              return { outcome: 'found', result: parsed2, details };
            }
            if (hs2 === 404 || NOT_FOUND_RE.test(message2)) {
              sawNotFound = true;
              details.push(detail2('not_found'));
              if (v2.label === cachedLabel) return { outcome: 'not_found', details };
              continue;
            }
            details.push(detail2(hs2 >= 400 ? 'error' : 'not_found'));
            if (hs2 < 400) sawNotFound = true;
            else lastError = `${account.label}: Global Tracking HTTP ${hs2} (${v2.label}) ${message2}`.trim();
          }
          break;
        }
      }
      continue;
    }
    if (httpStatus === 404 || NOT_FOUND_RE.test(message)) {
      sawNotFound = true;
      details.push(detail('not_found'));
      // A clean not-found on the cached (known-good) auth style is final;
      // otherwise another auth style might still be the right one.
      if (variant.label === cachedLabel) return { outcome: 'not_found', details };
      continue;
    }
    if (httpStatus >= 500) {
      lastError = `${account.label}: Global Tracking HTTP ${httpStatus} ${message}`.trim();
      details.push(detail('error'));
      return { outcome: 'error', error: lastError, details };
    }
    if (httpStatus >= 400) {
      lastError = `${account.label}: Global Tracking HTTP ${httpStatus} (${variant.label}) ${message}`.trim();
      details.push(detail('validation_error'));
      continue;
    }
    // HTTP ok but no parseable status: empty/not-found for this auth style.
    sawNotFound = true;
    details.push(detail('not_found'));
    if (variant.label === cachedLabel) return { outcome: 'not_found', details };
  }
  if (sawNotFound) return { outcome: 'not_found', details };
  return { outcome: 'error', error: lastError || `${account.label}: Global Tracking failed on every auth style`, details };
}

// ---- DTDC (documented sample primary; legacy variants fallback only) ----
// DTDC's reply/sample on 23 Dec 2026 pinned the exact request:
//   POST https://blktracksvc.dtdc.com/dtdc-api/rest/JSONCnTrk/getTrackDetails
//   Headers: Content-Type application/json;
//            x-access-token: <tracking-username>:<token>
//   Body: {"trkType":"cnno","strcnno":"<awb>","addtnlDtl":"Y"}
// No api-key header and no service type in the tracking body. That sample
// is always attempted first and labelled "DTDC documented sample" in the
// diagnostic. Previous bounded header/body variants are retained only as
// fallback after the primary attempt gets an auth or validation failure;
// a documented-sample found/not-found answer is terminal for DTDC. A
// successful fallback combo+shape is cached in-process and tried right
// after the documented sample on later refreshes.
const dtdcFormatCache = new Map(); // account cache key -> {bodyIndex, authMode}
export function clearDtdcFormatCache() { dtdcFormatCache.clear(); }

// DTDC_ACCESS_TOKEN should contain only the token part after the colon;
// the dashboard prepends "<username>:". If the env value already contains
// a colon (full username:token), it is used exactly as supplied.
export function dtdcDocumentedAccessToken(account) {
  const token = clean(account?.accessToken);
  if (!token) return '';
  return token.includes(':') ? token : `${clean(account?.username) || 'SL3283_trk_json'}:${token}`;
}

export function dtdcTrackingBodies(awb, account) {
  const customerCode = account.customerCode || 'SL3283';
  const service = account.serviceType || 'B2C PRIORITY';
  const altService = service === 'B2C SMART EXPRESS' ? 'B2C PRIORITY' : 'B2C SMART EXPRESS';
  return [
    // Primary: DTDC documented sample body, exact keys/order.
    { trkType: 'cnno', strcnno: awb, addtnlDtl: 'Y' },
    // Legacy fallback shapes (only after primary auth/validation failure).
    { cnNo: awb, customerCode, serviceType: service },
    { cnNo: awb },
    { strCnno: awb, customerCode },
    { awbNo: awb, customerCode, serviceType: service },
    { awbNo: awb },
    { consignmentNo: awb, customerCode },
    { trackingNo: awb, customerCode },
    { cnno: awb, customerCode },
    { cnNo: awb, customer_code: customerCode, service_type_id: service },
    { awb, customerCode },
    { cnNo: awb, customerCode, serviceType: altService },
    { awbNo: awb, serviceType: altService },
  ];
}

// Primary combo is DTDC's documented sample. The remaining combinations
// are the previous auth-discovery variants, retained as bounded fallback.
// Labels are safe for the diagnostic; values only ever go into outbound
// request headers.
export function dtdcHeaderCombos(account) {
  const basic = account.username && account.password
    ? 'Basic ' + Buffer.from(`${account.username}:${account.password}`).toString('base64')
    : '';
  const combos = [
    { id: 'dtdc-documented-sample', label: 'DTDC documented sample', documentedSample: true,
      requires: [dtdcDocumentedAccessToken(account)],
      headers: { 'x-access-token': dtdcDocumentedAccessToken(account) } },
    { id: 'api-key+x-access-token', label: 'api-key + x-access-token',
      requires: [account.apiKey, account.accessToken],
      headers: { 'api-key': account.apiKey, 'x-access-token': account.accessToken } },
    { id: 'x-api-key+x-access-token', label: 'X-Api-Key + x-access-token',
      requires: [account.apiKey, account.accessToken],
      headers: { 'X-Api-Key': account.apiKey, 'x-access-token': account.accessToken } },
    { id: 'apikey+accesstoken', label: 'apiKey + accessToken',
      requires: [account.apiKey, account.accessToken],
      headers: { apiKey: account.apiKey, accessToken: account.accessToken } },
    { id: 'bearer-access-token+api-key', label: 'Authorization Bearer accessToken + api-key',
      requires: [account.apiKey, account.accessToken],
      headers: { Authorization: account.accessToken ? `Bearer ${account.accessToken}` : '', 'api-key': account.apiKey } },
    { id: 'x-access-token-only', label: 'x-access-token only',
      requires: [account.accessToken],
      headers: { 'x-access-token': account.accessToken } },
    { id: 'api-key-only', label: 'api-key only',
      requires: [account.apiKey],
      headers: { 'api-key': account.apiKey } },
    { id: 'x-access-token-capitalised+api-key', label: 'X-Access-Token + api-key',
      requires: [account.apiKey, account.accessToken],
      headers: { 'X-Access-Token': account.accessToken, 'api-key': account.apiKey } },
    { id: 'basic-auth', label: 'basic auth',
      requires: [basic],
      headers: { Authorization: basic } },
    { id: 'basic-auth+api-key+x-access-token', label: 'basic auth + api-key/x-access-token headers',
      requires: [basic, account.apiKey, account.accessToken],
      headers: { Authorization: basic, 'api-key': account.apiKey, 'x-access-token': account.accessToken } },
  ];
  const seen = new Set();
  return combos
    .filter((combo) => combo.requires.every((v) => clean(v)))
    .map(({ requires, ...combo }) => ({
      ...combo,
      headers: Object.fromEntries(Object.entries(combo.headers).filter(([, v]) => clean(v))),
    }))
    .filter((combo) => Object.keys(combo.headers).length > 0)
    // Drop exact duplicate header sets (e.g. x-access-token only when the
    // env value is already the full username:token documented header).
    .filter((combo) => {
      const key = JSON.stringify(Object.entries(combo.headers).sort());
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function dtdcHeaders(combo) {
  // Documented sample sends exactly Content-Type + x-access-token.
  if (combo.documentedSample) return { 'Content-Type': 'application/json', ...combo.headers };
  return { 'Content-Type': 'application/json', Accept: 'application/json', ...combo.headers };
}

// DTDC dates are commonly dd/MM/yyyy, dd-MM-yyyy or yyyy-MM-dd with an
// optional time, all IST when no timezone is present.
export function parseDtdcDateTime(value) {
  const v = clean(value);
  if (!v) return '';
  let m = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i);
  if (m) {
    let [, dd, mm, yyyy, hh = '0', mi = '0', ss = '0', ap = ''] = m;
    let hour = +hh;
    if (/pm/i.test(ap) && hour < 12) hour += 12;
    if (/am/i.test(ap) && hour === 12) hour = 0;
    const utc = Date.UTC(+yyyy, +mm - 1, +dd, hour, +mi, +ss) - 5.5 * 3600000;
    return new Date(utc).toISOString();
  }
  m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(v)) {
    const [, yyyy, mm, dd, hh = '0', mi = '0', ss = '0'] = m;
    const utc = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +mi, +ss) - 5.5 * 3600000;
    return new Date(utc).toISOString();
  }
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

const DTDC_STATUS_LABELS = {
  DLV: 'Delivered', DLVD: 'Delivered', DELIVERED: 'Delivered', POD: 'Delivered',
  OFD: 'Out for Delivery', OUT_FOR_DELIVERY: 'Out for Delivery',
  NDR: 'NDR - Undelivered', UND: 'Undelivered', UNDELIVERED: 'Undelivered',
  RTO: 'RTO - Return to Origin', RTOD: 'RTO Delivered',
  INT: 'In Transit', INTRANSIT: 'In Transit', IN_TRANSIT: 'In Transit',
  BOOKED: 'Booked', MANIFESTED: 'Manifested', PICKED: 'Picked Up', PKD: 'Picked Up',
  PCAW: 'Pickup Awaited', PICKUP_AWAITED: 'Pickup Awaited',
  HOLD: 'On Hold', LOST: 'Lost', DAMAGED: 'Damaged',
};
const GENERIC_STATUS_RE = /^(success|successful|ok|true|false|error|failed|failure|200|201|400|401|403|404|500)$/i;

function dtdcObjectStatus(obj) {
  const rawStatus = pick(obj, ['cnStatus', 'CnStatus', 'consignmentStatus', 'ConsignmentStatus',
    'shipmentStatus', 'ShipmentStatus', 'currentStatus', 'CurrentStatus', 'deliveryStatus', 'DeliveryStatus',
    'status', 'Status', 'statusDesc', 'StatusDesc', 'statusDescription', 'StatusDescription',
    'activityDesc', 'ActivityDesc', 'activity', 'Activity', 'eventDescription', 'EventDescription',
    'event', 'Event', 'scanDescription', 'ScanDescription', 'scanType', 'ScanType',
    'milestone', 'Milestone', 'podStatus', 'PodStatus']);
  const description = pick(obj, ['description', 'Description', 'remarks', 'Remarks', 'remark', 'Remark',
    'statusDescription', 'StatusDescription', 'activityDesc', 'ActivityDesc']);
  const code = clean(rawStatus).toUpperCase().replace(/[\s-]+/g, '_');
  const label = DTDC_STATUS_LABELS[code] || '';
  let status = '';
  if (label && description && !GENERIC_STATUS_RE.test(description)
      && !description.toLowerCase().includes(label.split(' - ')[0].toLowerCase())) {
    status = `${description} (${label})`;
  } else if (label) status = label;
  else if (rawStatus && !GENERIC_STATUS_RE.test(rawStatus)) status = rawStatus;
  else if (description && !GENERIC_STATUS_RE.test(description)) status = description;
  return { status, code: label ? code : '' };
}


// DTDC documented-sample response (verified live 23 Dec 2026): HTTP 200
// {"errorDetails":null,"status":"SUCCESS","statusCode":200,
//  "statusFlag":true,"trackDetails":[{sTrRemarks, strAction,
//  strActionDate:"DDMMYYYY", strActionTime:"HHMM", strCode,
//  strDestination, strDestinationCode, strManifestNo, ...}, ...]}
// Entries may be oldest-first (Pickup Awaited first, Delivered last), so
// the LATEST entry by parsed IST date+time is the current status.
export function parseDtdcActionDateTime(dateValue, timeValue) {
  const d = clean(dateValue).replace(/\D/g, '');
  let dd, mm, yyyy;
  if (/^\d{8}$/.test(d)) { dd = +d.slice(0, 2); mm = +d.slice(2, 4); yyyy = +d.slice(4, 8); }
  else {
    const iso = parseDtdcDateTime(dateValue);
    if (!iso) return '';
    if (!clean(timeValue)) return iso;
    const base = new Date(new Date(iso).getTime() + 5.5 * 3600000);
    dd = base.getUTCDate(); mm = base.getUTCMonth() + 1; yyyy = base.getUTCFullYear();
  }
  const t = clean(timeValue).replace(/\D/g, '').padStart(4, '0');
  const hh = /^\d{4,6}$/.test(t) ? +t.slice(0, 2) : 0;
  const mi = /^\d{4,6}$/.test(t) ? +t.slice(2, 4) : 0;
  const ss = /^\d{6}$/.test(t) ? +t.slice(4, 6) : 0;
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || hh > 23 || mi > 59 || ss > 59) return '';
  const utc = Date.UTC(yyyy, mm - 1, dd, hh, mi, ss) - 5.5 * 3600000;
  const check = new Date(utc + 5.5 * 3600000);
  if (check.getUTCDate() !== dd || check.getUTCMonth() !== mm - 1) return '';
  return new Date(utc).toISOString();
}

export function dtdcStageFor(action, code) {
  const a = clean(action).toLowerCase();
  const c = clean(code).toUpperCase();
  if (/\brto\b|returned|return(ed)? to origin|return initiated/.test(a) || c === 'RTO' || c === 'RTOD') return 'RTO';
  if (/undelivered|\bndr\b|unable to deliver|office closed|premises closed|consignee.*unavailable|customer.*unavailable|delivery attempt|not available|refused/.test(a) || c === 'NDR' || c === 'UND') return 'NDR';
  if (/hold|exception|network issues?|lost|damage|misroute|seized|destroyed/.test(a) || ['HOLD','LOST','DAMAGED'].includes(c)) return 'Exception';
  if (/delivered/.test(a) || ['DLV','DLVD','DELIVERED','POD'].includes(c)) return 'Delivered';
  if (/out for delivery/.test(a) || c === 'OFD') return 'Out for Delivery';
  if (/\bdelay(ed|s)?\b/.test(a)) return 'Delayed';
  if (/pickup awaited|booked|pickup scheduled|shipment created/.test(a) || c === 'PCAW' || c === 'BOOKED') return 'Booked';
  if (/picked|manifest|in transit|received|departed|arrived|dispatch|shipped|hub|facility|reached|in scan|bag/.test(a)
      || ['PKD','PICKED','MAN','MANIFESTED','INT'].includes(c)) return 'In Transit';
  // Any other real fetched status is In Transit; Unknown only if empty.
  return a || c ? 'In Transit' : 'Unknown';
}

function dtdcEntryLocation(entry) {
  const dest = clean(entry?.strDestination || entry?.StrDestination || '');
  const destCode = clean(entry?.strDestinationCode || entry?.StrDestinationCode || '');
  const generic = pick(entry, [...LOCATION_KEYS, 'strBranch', 'StrBranch', 'strLocation',
    'StrLocation', 'strCity', 'StrCity', 'strOrigin', 'StrOrigin']);
  if (dest && destCode && !dest.toLowerCase().includes(destCode.toLowerCase())) return `${dest} (${destCode})`;
  return dest || generic || destCode;
}

// Returns a found result, or null when trackDetails is absent/empty or no
// entry carries a usable action (caller then classifies not-found/error).
export function parseDtdcTrackDetails(data, awb, account) {
  const list = data?.trackDetails ?? data?.TrackDetails ?? data?.trackdetails;
  if (!Array.isArray(list) || !list.length) return null;
  const entries = list
    .filter((e) => e && typeof e === 'object')
    .map((e, i) => {
      const action = clean(e.strAction || e.StrAction || e.action || e.Action || '');
      const code = clean(e.strCode || e.StrCode || e.code || e.Code || '').toUpperCase();
      const status = action || DTDC_STATUS_LABELS[code] || '';
      const scanTime = parseDtdcActionDateTime(
        e.strActionDate || e.StrActionDate || pick(e, TIME_KEYS),
        e.strActionTime || e.StrActionTime || '');
      return {
        _i: i, status, statusCode: code,
        stage: dtdcStageFor(status, code),
        location: dtdcEntryLocation(e),
        remarks: clean(e.sTrRemarks || e.strRemarks || e.StrRemarks || e.remarks || e.Remarks || ''),
        manifestNo: clean(e.strManifestNo || e.StrManifestNo || e.manifestNo || ''),
        scanTime,
        _t: scanTime ? new Date(scanTime).getTime() : NaN,
      };
    })
    .filter((e) => e.status && !NOT_FOUND_RE.test(e.status));
  if (!entries.length) return null;
  // Latest by scan time; timeless entries keep array order as tie-break
  // (array is oldest-first, so later index = newer).
  const sorted = [...entries].sort((x, y) => {
    const tx = Number.isFinite(x._t) ? x._t : -Infinity;
    const ty = Number.isFinite(y._t) ? y._t : -Infinity;
    return tx !== ty ? tx - ty : x._i - y._i;
  });
  const latest = sorted[sorted.length - 1];
  const location = [...sorted].reverse().map((e) => e.location).find(Boolean) || '';
  const manifestNo = [...sorted].reverse().map((e) => e.manifestNo).find(Boolean) || '';
  const scanHistory = sorted.slice(-30).map(({ _i, _t, ...e }) => e);
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'DTDC', partner: 'DTDC',
    accountLabel: account.label, accountId: account.id,
    sourceApi: 'DTDC tracking API (getTrackDetails)',
    serviceType: account.serviceType || '',
    status: latest.status, statusCode: latest.statusCode,
    stage: latest.stage,
    location,
    instruction: latest.remarks,
    scanTime: latest.scanTime,
    expectedDate: '',
    manifestNo,
    scanHistory, history: scanHistory,
    demo: false,
    note: 'Live from DTDC via getTrackDetails (trackDetails)',
  };
}

function dtdcErrorDetailsText(data) {
  const raw = data?.errorDetails ?? data?.ErrorDetails ?? null;
  if (raw == null || raw === '' || raw === false) return '';
  if (typeof raw === 'string') return clean(raw);
  if (Array.isArray(raw)) return clean(raw.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('; '));
  if (typeof raw === 'object') {
    const msg = raw.message || raw.Message || raw.errorMessage || raw.ErrorMessage
      || raw.description || raw.Description || raw.error || raw.Error || '';
    return clean(typeof msg === 'string' && msg ? msg : JSON.stringify(raw));
  }
  return clean(String(raw));
}

function parseDtdc(data, awb, account) {
  if (!data || typeof data !== 'object') return null;
  // Documented-sample shape first: SUCCESS + trackDetails. An empty
  // trackDetails array is a terminal not-found for the primary attempt
  // (handled by the caller when this returns null on HTTP 200).
  const fromTrackDetails = parseDtdcTrackDetails(data, awb, account);
  if (fromTrackDetails) return fromTrackDetails;
  if (Array.isArray(data.trackDetails ?? data.TrackDetails)) return null;
  const objects = collectStatusObjects(data)
    .filter((o) => { const a = pick(o, AWB_KEYS); return !a || normalizeAwb(a) === awb; })
    .map((o) => ({ obj: o, ...dtdcObjectStatus(o) }))
    .filter((x) => x.status && !NOT_FOUND_RE.test(x.status)
      && !/please provide|is required|invalid (customer|service|api|token|credential)/i.test(x.status));
  if (!objects.length) return null;
  // Latest scan wins; objects with a parseable time outrank timeless ones,
  // and a location breaks ties toward the richer event record.
  let best = objects[0]; let bestScore = -Infinity;
  for (const x of objects) {
    const iso = parseDtdcDateTime(pick(x.obj, TIME_KEYS));
    const t = iso ? new Date(iso).getTime() : NaN;
    const score = (Number.isFinite(t) ? t : 0) + (pick(x.obj, LOCATION_KEYS) ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = x; }
  }
  const obj = best.obj;
  const cityState = [clean(obj.city || obj.City || obj.cityName || obj.CityName),
    clean(obj.state || obj.State)].filter(Boolean).join(', ');
  const location = pick(obj, LOCATION_KEYS) || cityState;
  const expected = pick(obj, EDD_KEYS)
    || objects.map((x) => pick(x.obj, EDD_KEYS)).find(Boolean) || pick(data, EDD_KEYS);
  return {
    found: true, outcome: 'found', awb,
    courierPartner: 'DTDC', partner: 'DTDC',
    accountLabel: account.label, accountId: account.id,
    sourceApi: 'DTDC tracking API (getTrackDetails)',
    serviceType: account.serviceType || '',
    status: best.status, statusCode: best.code,
    location,
    instruction: pick(obj, ['instruction', 'Instruction', 'instructions', 'Instructions', 'remarks', 'Remarks']),
    scanTime: parseDtdcDateTime(pick(obj, TIME_KEYS)),
    expectedDate: expected ? (parseDtdcDateTime(expected).slice(0, 10) || expected) : '',
    demo: false,
    note: 'Live from DTDC via getTrackDetails',
  };
}

function dtdcResponseCode(data) {
  const raw = data?.returnCode ?? data?.ReturnCode ?? data?.code ?? data?.Code
    ?? data?.statusCode ?? data?.StatusCode ?? data?.responseCode ?? data?.ResponseCode;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
function dtdcResponseMessage(data, account = {}, extraSecrets = []) {
  const raw = dtdcErrorDetailsText(data) || data?.returnMessage || data?.ReturnMessage
    || data?.message || data?.Message || data?.errorMessage || data?.ErrorMessage
    || data?.error || data?.Error || data?.responseMessage || data?.ResponseMessage || '';
  return scrubCourierText(clean(typeof raw === 'string' ? raw : JSON.stringify(raw)), account, extraSecrets).slice(0, 180);
}
const DTDC_AUTH_RE = /unauthori[sz]ed|invalid (api[-_ ]?key|access token|token|credential|username|password)|authentication (failed|error)|access denied/i;
const DTDC_VALIDATION_RE = /please provide|is required|required field|missing|invalid (customer|service|field|request|payload)|service ?type.*(invalid|not)|customer ?code.*(invalid|not)|must be|not allowed/i;
const DTDC_NOT_FOUND_RE = /not\s*found|no\s*(data|record|shipment|details)|invalid\s*(awb|cn|consignment|tracking)|does\s*not\s*exist|no\s*such/i;

async function trackDtdcAccount(awb, account, { env, fetchImpl }) {
  const details = [];
  if (!account.configured) {
    const error = `DTDC: credentials env missing (${account.missingEnv.join(', ')})`;
    details.push({ endpoint: 'getTrackDetails', body: '(not called)', auth: 'none',
      outcome: 'error', httpStatus: null, code: null, message: error, snippet: '' });
    return { outcome: 'error', error, details };
  }
  const url = account.trackingUrl || clean(env?.DTDC_TRACKING_URL) || DTDC_DEFAULT_TRACKING_URL;
  const bodies = dtdcTrackingBodies(awb, account);
  const combos = dtdcHeaderCombos(account);
  const primaryCombo = combos.find((c) => c.documentedSample) || combos[0];
  const fallbackCombos = combos.filter((c) => c !== primaryCombo);
  const cacheKey = [account.id, account.username, account.customerCode, account.serviceType || ''].join('|');
  const cached = dtdcFormatCache.get(cacheKey);
  let sawNotFound = false;
  let sawValidation = false;
  let sawAuthRejection = false;
  let sawNonAuthResponse = false;
  let lastError = '';
  const extraSecrets = [
    dtdcDocumentedAccessToken(account),
    account.username && account.password
      ? Buffer.from(`${account.username}:${account.password}`).toString('base64') : '',
  ];

  async function attempt(bodyIndex, combo) {
    const body = bodies[bodyIndex];
    const isPrimary = bodyIndex === 0 && combo.documentedSample;
    const label = isPrimary
      ? 'DTDC documented sample {trkType,strcnno,addtnlDtl}'
      : bodyLabel(body);
    let httpStatus = 0; let data = null;
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        method: 'POST',
        headers: dtdcHeaders(combo),
        body: JSON.stringify(body),
      });
      httpStatus = res.status;
      data = await readJsonSafe(res);
    } catch (e) {
      const error = `DTDC: network/timeout (${clean(e.message).slice(0, 80)})`;
      details.push({ endpoint: 'getTrackDetails', body: label, auth: combo.label,
        outcome: 'error', httpStatus: null, code: null, message: error, snippet: '' });
      return { kind: 'network_error', error };
    }
    const code = dtdcResponseCode(data);
    const message = dtdcResponseMessage(data, account, extraSecrets);
    const parsed = httpStatus < 400 ? parseDtdc(data, awb, account) : null;
    const detail = (outcome) => ({
      endpoint: 'getTrackDetails', body: label, auth: combo.label, outcome,
      httpStatus, code, message,
      snippet: sanitizeCourierSnippet(data, account, 300, extraSecrets),
    });
    if (parsed) {
      details.push(detail('found'));
      if (!isPrimary) dtdcFormatCache.set(cacheKey, { bodyIndex, authMode: combo.id });
      return { kind: 'found', result: parsed };
    }
    if (httpStatus === 401 || httpStatus === 403 || DTDC_AUTH_RE.test(message)) {
      sawAuthRejection = true;
      lastError = `DTDC: auth rejected HTTP ${httpStatus} (${combo.label})${message ? ' - ' + message : ''}`
        + ' - check DTDC_ACCESS_TOKEN contains only the token part after the colon (or the full username:token), with no spaces';
      details.push(detail('error'));
      return { kind: 'auth_rejected' };
    }
    sawNonAuthResponse = true;
    if (httpStatus === 404 || DTDC_NOT_FOUND_RE.test(message)) {
      sawNotFound = true;
      details.push(detail('not_found'));
      return { kind: 'not_found' };
    }
    if (httpStatus >= 500) {
      lastError = `DTDC: HTTP ${httpStatus} (${combo.label}) ${message}`.trim();
      details.push(detail('error'));
      return { kind: 'server_error', error: lastError };
    }
    if (httpStatus >= 400 || DTDC_VALIDATION_RE.test(message) || code != null && code >= 400
        || dtdcErrorDetailsText(data) || data?.statusFlag === false
        || (clean(data?.status) && !/^success$/i.test(clean(data.status)) && code != null && code !== 200)) {
      sawValidation = true;
      lastError = `DTDC: validation error${code != null ? ' code ' + code : ''} (${combo.label}) - ${message || 'HTTP ' + httpStatus}`;
      details.push(detail('validation_error'));
      return { kind: 'validation_error' };
    }
    // HTTP ok but no parseable status (empty data etc.): not-found for
    // this attempt.
    sawNotFound = true;
    details.push(detail('not_found'));
    return { kind: 'not_found' };
  }

  // Primary: DTDC documented sample, exactly as supplied. A found or
  // not-found answer is terminal for DTDC — no legacy variants are tried.
  const primary = await attempt(0, primaryCombo);
  if (primary.kind === 'found') return { outcome: 'found', result: primary.result, details };
  if (primary.kind === 'not_found') return { outcome: 'not_found', details };
  if (primary.kind === 'network_error' || primary.kind === 'server_error') {
    return { outcome: 'error', error: primary.error, details };
  }

  // Fallback only after primary auth/validation failure. Bounded sequence:
  // cached fallback pair first (if any), previous header combos with the
  // documented body, previous bodies with the documented header, then
  // previous bodies with the first fallback combo that passed auth.
  const tried = new Set([`0|${primaryCombo.id}`]);
  const sequence = [];
  const addAttempt = (bodyIndex, combo) => {
    if (!combo || bodyIndex < 0 || bodyIndex >= bodies.length) return;
    const key = `${bodyIndex}|${combo.id}`;
    if (tried.has(key)) return;
    tried.add(key);
    sequence.push([bodyIndex, combo]);
  };
  if (cached) {
    addAttempt(cached.bodyIndex,
      combos.find((c) => c.id === cached.authMode || c.label === cached.authMode));
  }
  for (const combo of fallbackCombos) addAttempt(0, combo);
  for (let i = 1; i < bodies.length; i++) addAttempt(i, primaryCombo);

  let acceptedFallbackCombo = null;
  for (const [bodyIndex, combo] of sequence) {
    const r = await attempt(bodyIndex, combo);
    if (r.kind === 'found') return { outcome: 'found', result: r.result, details };
    if (r.kind === 'network_error' || r.kind === 'server_error') {
      return { outcome: 'error', error: r.error, details };
    }
    if (!acceptedFallbackCombo && combo !== primaryCombo
        && (r.kind === 'validation_error' || r.kind === 'not_found')) {
      acceptedFallbackCombo = combo;
    }
  }
  if (acceptedFallbackCombo) {
    for (let i = 1; i < bodies.length; i++) {
      if (tried.has(`${i}|${acceptedFallbackCombo.id}`)) continue;
      const r = await attempt(i, acceptedFallbackCombo);
      if (r.kind === 'found') return { outcome: 'found', result: r.result, details };
      if (r.kind === 'network_error' || r.kind === 'server_error') {
        return { outcome: 'error', error: r.error, details };
      }
    }
  }

  if (sawNotFound) {
    return { outcome: 'not_found', details,
      ...(sawValidation ? { warning: 'DTDC documented sample failed validation/auth, and fallback attempts returned not-found/validation; see diagnostic attempts.' } : {}) };
  }
  const authRejectedAll = sawAuthRejection && !sawNonAuthResponse;
  const error = authRejectedAll
    ? 'DTDC: auth rejected on the documented sample and every fallback header combination tried (see diagnostic attempts) - '
      + 'check DTDC_ACCESS_TOKEN contains only the token part after the colon (or the full username:token), with no spaces; '
      + 'the token may be wrong/expired or need rotation/activation by DTDC'
    : lastError || 'DTDC: tracking failed on the documented sample and every fallback shape';
  return { outcome: 'error', error, details, authRejectedAll };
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
    note: note || 'Demo status - no courier API configured. Set Delhivery/Xpressbees/DTDC env vars for live data.',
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
    const hinted = /dtdc/i.test(clean(partnerHint)) || isDtdcAwbPattern(awb) ? 'DTDC'
      : /xpress|xbees/i.test(clean(partnerHint)) || awb.startsWith('15')
        || isXpressbeesB2bLengthPattern(awb) ? 'Xpressbees' : 'Delhivery';
    return demoStatus(awb, hinted, service,
      'Demo status - no courier API configured. Set DELHIVERY_API_TOKEN_C2C / DELHIVERY_API_TOKEN_2 / DELHIVERY_API_TOKEN_3, XPRESSBEES_1_* / XPRESSBEES_2_* / XPRESSBEES_3_* (B2B) and/or DTDC_ACCESS_TOKEN env var for live tracking.');
  }
  const attempts = [];
  let sawNotFound = false;
  for (const account of accounts) {
    const r = account.kind === 'b2b-lr'
      ? await trackDelhiveryLrAccount(awb, account, { env, fetchImpl })
      : account.courier === 'Delhivery'
      ? await trackDelhiveryAccount(awb, account, fetchImpl)
      : account.courier === 'DTDC'
        ? await trackDtdcAccount(awb, account, { env, fetchImpl })
        : account.kind === 'b2b-global'
          ? await trackXpressbeesB2bAccount(awb, account, { env, fetchImpl })
          : await trackXpressbeesAccount(awb, account, { env, fetchImpl });
    attempts.push({ courier: account.courier, accountLabel: account.label, outcome: r.outcome,
      ...(r.error ? { error: r.error } : {}), ...(r.warning ? { warning: r.warning } : {}),
      ...(r.authRejectedAll ? { authRejectedAll: true } : {}),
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
// The GetCurrentShipmentStatus bulk body shape is unverified (every shape
// tried live returned validation errors), so refresh uses the verified
// per-AWB audit log through full routing, concurrency 3. Re-enable a bulk
// path only if Xpressbees verifies that endpoint's shape.
export async function trackShipmentsBulk(items, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const results = new Map();
  const queue = (items || []).map((i) => ({ ...i, awb: normalizeAwb(i.awb) }))
    .filter((i) => i.awb && i.awb !== 'AWBPENDING');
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
        + `This AWB may belong to ${xbBad.map((t) => t.accountLabel).join(' / ')} — fix that account's XPRESSBEES_<n>_* env values in Vercel `
        + `(username/password/secret key exactly as Xpressbees gave, no spaces), redeploy, and rerun this diagnostic with the same AWB. `
        + `The per-attempt Xpressbees responses below show exactly what the working account returned.`;
    } else if (!r.found && r.attempts?.some((a) => a.accountLabel === 'Delhivery B2B LR (public)')) {
      const lrAttempt = r.attempts.find((a) => a.accountLabel === 'Delhivery B2B LR (public)');
      hint = lrAttempt?.outcome === 'error'
        ? 'Delhivery B2B LR public API returned an error (see per-attempt response below). '
          + 'No credential is needed for this endpoint, so check the LR number and retry; screenshot this section if it persists.'
        : 'Delhivery B2B LR public API answered not-found/empty for this 9-digit LR (see per-attempt response below), '
          + 'and no other courier account found it either. Check the LR number / account mapping.';
    } else if (!r.found && r.attempts?.some((a) => a.accountLabel === 'Xpressbees B2B Account 3')) {
      const b2bSummary = accounts.find((a) => a.id === 'xpressbees-3');
      const b2bAttempt = r.attempts.find((a) => a.accountLabel === 'Xpressbees B2B Account 3');
      const b2bToken = tokenTests.find((t) => t.accountLabel === 'Xpressbees B2B Account 3');
      if (!b2bSummary?.configured) {
        hint = `Xpressbees B2B Account 3 is not configured yet - missing ${(b2bSummary?.missingEnv || []).join(', ')}. `
          + 'Add those env vars in Vercel (values exactly as Xpressbees gave, never in chat/screenshots), redeploy, and rerun with the same AWB. '
          + 'The dashboard generates the token internally; no manual token generation is needed.';
      } else if (b2bToken && !b2bToken.ok) {
        hint = 'Xpressbees B2B Account 3 token generation failed - check XPRESSBEES_3_USERNAME / XPRESSBEES_3_PASSWORD / '
          + 'XPRESSBEES_3_SECRET_KEY in Vercel (exactly as Xpressbees gave, no spaces), redeploy, and rerun. '
          + 'Per-attempt Global Tracking responses are below.';
      } else if (b2bAttempt?.outcome === 'error') {
        hint = 'Xpressbees B2B token is OK but Global Tracking rejected every auth header style tried '
          + '(token+versionnumber, Authorization Bearer, XB-Key, no auth - see per-attempt responses below). '
          + 'Screenshot this section; if it stays like this, ask Xpressbees which header the Global Tracking API expects.';
      } else {
        hint = 'Xpressbees B2B Global Tracking answered not-found/empty (see per-attempt responses below). '
          + 'Either this AWB is not on the B2B account, or the Global API response shape differs - screenshot this section if the AWB should exist.';
      }
    } else if (!r.found && (isDtdcAwbPattern(awb) || r.attempts?.some((a) => a.courier === 'DTDC'))) {
      const dtdcSummary = accounts.find((a) => a.id === 'dtdc');
      const dtdcAttempt = r.attempts?.find((a) => a.courier === 'DTDC');
      if (!dtdcSummary?.configured) {
        hint = `DTDC is not configured yet - missing ${(dtdcSummary?.missingEnv || []).join(', ')}. `
          + 'Add those env vars in Vercel (values exactly as DTDC gave, never in chat/screenshots), redeploy, and rerun with the same AWB.';
      } else if (dtdcAttempt?.authRejectedAll
        || (dtdcAttempt?.details?.length && dtdcAttempt.details.every((d) => d.httpStatus === 401 || d.httpStatus === 403))) {
        hint = 'DTDC rejected the documented sample and every fallback auth header tried (all HTTP 401/403 - see per-attempt responses below). '
          + 'First recheck in Vercel that DTDC_ACCESS_TOKEN contains only the token part after the colon (not the username), '
          + 'or the full username:token value, with no leading/trailing spaces; DTDC_TRACKING_USERNAME defaults to SL3283_trk_json. '
          + 'Then redeploy and rerun with the same AWB. If it is still all 401, the token is likely wrong/expired or needs '
          + 'rotation/activation by DTDC. Screenshot this diagnostic section (secrets are redacted) when asking.';
      } else if (dtdcAttempt?.outcome === 'error') {
        hint = 'The DTDC documented sample is now pinned (x-access-token username:token; body trkType/strcnno/addtnlDtl), '
          + 'but it and the bounded fallback variants failed (see per-attempt responses below). Screenshot this diagnostic '
          + 'section; if the messages are validation errors, ask DTDC to confirm the sample response format for this AWB.';
      } else {
        hint = 'DTDC answered not-found/empty (see per-attempt responses below). '
          + 'Either this AWB is not on the DTDC account, or it is not manifested yet - screenshot this '
          + 'section if the AWB should exist.';
      }
    } else if (!r.found && awb.startsWith('15') && xbOk.length && !xbBad.length) {
      hint = 'Xpressbees token(s) OK and the verified {"AWBNumber"} audit-log format returned '
        + '"Details not found" on every account, so this AWB is not on any Xpressbees account '
        + '(or not manifested yet). Check the AWB number / account mapping; per-attempt responses are below.';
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
    xpressbeesTrackingBodyVerified: true,
    xpressbeesFormatVerified: true,
    xpressbeesB2bGlobalAuthVerified: false,
    delhiveryB2bLrPublicNoCredential: true,
    dtdcTrackingBodyVerified: true,
    dtdcDocumentedSample: true,
    dtdcAuthVerified: true,
    dtdcResponseVerified: true,
    note: 'Delhivery B2B LR (9-digit) uses the public btob.api.delhivery.com track API with no credential (verified live 21 Dec 2026). Xpressbees B2B Account 3 uses the Global Tracking API (GET global-api.xbees.in/global/v1/tracking/{AWB}); its auth header style is UNVERIFIED, so token+versionnumber, Authorization Bearer, XB-Key and no-auth variants are tried and shown sanitized below. B2B AWBs are never identified by 91/95 prefix (phone numbers) - only vendor/type hint, 11/15-digit length, or last-resort fallback for 11+ digit numeric AWBs. DTDC documented sample (supplied by DTDC 23 Dec 2026) is the primary attempt: x-access-token header is tracking-username:token (DTDC_ACCESS_TOKEN holds only the token part after the colon, or the full username:token), no api-key header, body {"trkType":"cnno","strcnno":awb,"addtnlDtl":"Y"} with no service type; previous header/body variants run only as bounded fallback after primary auth/validation failure. Live verified 23 Dec 2026: documented sample returned HTTP 200 status SUCCESS with trackDetails entries (strAction/strCode, strActionDate DDMMYYYY + strActionTime HHMM IST, oldest-first; latest entry is current status, empty trackDetails = not-found). Xpressbees token generation and token/versionnumber headers follow official docs; tracking body {"AWBNumber": awb} on GetShipmentAuditLog was verified live on 21 Dec 2026 (ReturnCode 100 + ShipmentLogDetails). "Details not found" (code 103, empty logs) means the AWB is not on that account, so routing tries the next account. Per-attempt HTTP status, response code/message and a sanitized response snippet are shown above (secrets redacted). Delhivery accounts show configured state only (token has no test endpoint).',
  };
}
