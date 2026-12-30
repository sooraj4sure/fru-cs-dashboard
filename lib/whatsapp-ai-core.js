// Pure decision logic for WhatsApp AI automation.
// Ownership/scope/escalation decisions live here (code), never in Claude.
import { evaluateEmailAwbFilter } from './email-filter.js';

export const RESOLVED_BY_SIYA_TAG = 'Resolved by Siya AI';
export const normalizeAwb = (v) => String(v || '').trim().toUpperCase().replace(/[\s-]/g, '');
export const normalizeClientName = (v) => String(v || '')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/&/g, ' and ')
  .replace(/\b(private|pvt|limited|ltd|llp|company|co|enterprises|enterprise)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

export function masterClientName(row) {
  // AWB Master uploaded file is primary. Courier/portal names are secondary
  // fields (courierClientName/portalClientName) and never used for ownership.
  return String(row?.client || row?.clientName || '').trim();
}
export function ownershipDecision({ clientTag = '', row = null } = {}) {
  if (!row) return { state: 'not_in_master', authorized: false, ownerClient: '' };
  const ownerClient = masterClientName(row);
  if (!String(clientTag || '').trim()) return { state: 'untagged', authorized: false, ownerClient };
  if (!ownerClient) return { state: 'owner_unknown', authorized: false, ownerClient: '' };
  const authorized = normalizeClientName(clientTag) === normalizeClientName(ownerClient);
  return { state: authorized ? 'authorized' : 'mismatch', authorized, ownerClient };
}

export function extractAiAwbs(text = '', { masterAwbs = [], phone = '' } = {}) {
  const strict = evaluateEmailAwbFilter('', text).awbs;
  const out = [...strict];
  const upper = String(text || '').toUpperCase();
  const master = new Set((masterAwbs || []).map(normalizeAwb));
  // Any token already in AWB Master counts (covers Blue Dart / Xpressbees B2B).
  for (const m of upper.matchAll(/(?<![A-Z0-9])[A-Z]{0,4}\d{9,18}(?![A-Z0-9])/g)) {
    const token = normalizeAwb(m[0]);
    if (master.has(token) && !out.includes(token)) out.push(token);
  }
  // Explicitly labelled AWB/LR/tracking number, even if not in master.
  for (const m of upper.matchAll(/(?:AWB|AIRWAY\s*BILL|WAYBILL|TRACKING\s*(?:ID|NO|NUMBER)?|LR\s*(?:NO|NUMBER)?)\s*[:#-]?\s*([A-Z]{0,4}\d{9,18})/g)) {
    const token = normalizeAwb(m[1]);
    if (!out.includes(token)) out.push(token);
  }
  // Blue Dart (11 digit, commonly 5...) and Xpressbees B2B (11/15 digit)
  // shapes. 10-digit phone-like numbers are never counted.
  const ownTail = String(phone || '').replace(/\D/g, '').slice(-10);
  for (const m of upper.matchAll(/(?<!\d)\d{11}(?!\d)|(?<!\d)\d{15}(?!\d)/g)) {
    const token = m[0];
    if (token.slice(-10) === ownTail && token.length === 11 && token.startsWith('0')) continue;
    if (!out.includes(token)) out.push(token);
  }
  return [...new Set(out.map(normalizeAwb).filter(Boolean))];
}

const ESCALATIONS = [
  ['COD / Payment', /\b(cod|remittance|refund|payment|paisa|paise|amount|bank|upi)\b/i],
  ['Damage / Lost', /\b(damage|damaged|broken|toota|tooti|lost|missing|stolen|chori|leak|leakage)\b/i],
  ['Address Change / Cancellation', /\b(address change|change (the )?address|naya address|cancel|cancellation|band kar|stop delivery)\b/i],
  ['Invoice / Billing', /\b(invoice|billing|bill|gst|charges|rate|quotation|price|pricing|discount)\b/i],
  ['Pickup', /\b(pickup|pick up|collect kar|pickup wala|pickup nahi|reverse pickup)\b/i],
  ['General Support', /\b(legal|lawyer|consumer court|police|complaint against|angry|furious|worst|fraud|cheat|escalat)/i],
];
const OUTSIDE_RE = /\b(what(?:'s| is) (the )?(time|day|date)|current time|today(?:'s)? (day|date)|weather|temperature|joke|funny|who are you|your name|capital of|president|prime minister|movie|song|recipe|cricket score|stock price|bitcoin|competitor|delhivery vs|blue dart vs)\b/i;
const GREETING_RE = /^\s*(hi+|hello|hey|namaste|namaskar|good\s*(morning|afternoon|evening)|hii+|hlo)[\s!.]*$/i;
const STATUS_RE = /\b(status|track|tracking|kahan|where|location|delivered|delivery|out for delivery|ndr|rto|delay|delayed|stuck|late|kab milega|kab aayega|update|check)\b/i;
const COMPLAINT_RE = /\b(complaint|problem|issue|not delivered|nahi mila|nahin mila|delivery nahi|fake delivery|undelivered|delay|stuck|late|ndr|rto|return|wapas|reattempt|dobara)\b/i;
const ALL_RE = /\b(all|both|each|every|sab|saare|sare|dono|teeno|sabhi)\b/i;
const SUPPORT_RE = /\b(awb|shipment|parcel|order|delivery|delivered|courier|pickup|ndr|rto|return|complaint|support|help|query|status|track|delay|stuck|address|phone|contact|fr\s*u|logistics)\b/i;

export function detectLanguage(text = '') {
  const t = String(text || '');
  if (/[\u0900-\u097F]/.test(t)) return 'hindi';
  if (/\b(kahan|kab|nahi|nahin|mera|meri|mujhe|hai|hain|karo|kar do|batao|milega|aayega|wapas|dobara|galat|sahi|chahiye|pareshan)\b/i.test(t)) return 'hinglish';
  return 'english';
}
export function classifyAiMessage(text = '', awbs = []) {
  const t = String(text || '').trim();
  const escalation = ESCALATIONS.find(([, re]) => re.test(t));
  const greetingOnly = GREETING_RE.test(t) && !awbs.length;
  const outside = !awbs.length && OUTSIDE_RE.test(t) && !SUPPORT_RE.test(t.replace(OUTSIDE_RE, ''));
  const wantsStatus = STATUS_RE.test(t);
  const complaint = COMPLAINT_RE.test(t);
  let intent = 'support_query';
  if (greetingOnly) intent = 'greeting';
  else if (outside) intent = 'outside_scope';
  else if (escalation) intent = 'escalation';
  else if (awbs.length && wantsStatus) intent = 'status';
  else if (awbs.length && complaint) intent = 'complaint_status';
  else if (awbs.length) intent = 'awb_query';
  else if (wantsStatus || complaint) intent = 'status_no_awb';
  return {
    intent, greetingOnly, outsideScope: outside,
    escalationCategory: escalation?.[0] || '',
    wantsStatus, complaint,
    clearlyAll: ALL_RE.test(t),
    language: detectLanguage(t),
    category: escalation?.[0] || (complaint ? 'Delay / Stuck' : wantsStatus || awbs.length ? 'Tracking / Status' : 'General Support'),
  };
}

const L = {
  english: {
    greeting: 'Hello, thank you for contacting FR U Logistics. Please share your AWB / tracking number or your support query, and I will help you.',
    askAwb: 'Please share your AWB / tracking number so I can check your shipment.',
    askCompany: 'Please share your company name and your query/AWB. I have raised a ticket and forwarded your request to our team; we will get back to you soon.',
    forwarded: 'I have raised your ticket and forwarded your request to our team. We will update you regarding this matter shortly.',
    outside: 'I can help with FR U shipment and support queries. Please share your AWB or support query.',
    which: (awbs) => `You shared multiple AWBs: ${awbs.join(', ')}. For which AWB do you want the status/complaint update? You can also say "all".`,
    checking: (awb) => `I am checking AWB ${awb} with the courier. I have forwarded your request to our team and we will update you shortly.`,
  },
  hinglish: {
    greeting: 'Hello, FR U Logistics se contact karne ke liye thank you. Please apna AWB / tracking number ya support query share kijiye, main help karta hoon.',
    askAwb: 'Please apna AWB / tracking number share kijiye, main shipment check kar deta hoon.',
    askCompany: 'Please apni company ka naam aur query/AWB share kijiye. Maine ticket raise karke request team ko forward kar di hai; hum jald update karenge.',
    forwarded: 'Maine aapka ticket raise karke request team ko forward kar di hai. Hum is matter par jald update karenge.',
    outside: 'Main FR U shipment aur support queries mein help kar sakta hoon. Please apna AWB ya support query share kijiye.',
    which: (awbs) => `Aapne multiple AWBs share kiye hain: ${awbs.join(', ')}. Kis AWB ka status/complaint update chahiye? Aap "all" bhi bol sakte hain.`,
    checking: (awb) => `Main AWB ${awb} courier se check kar raha hoon. Request team ko forward kar di hai, hum jald update karenge.`,
  },
  hindi: {
    greeting: 'नमस्ते, FR U Logistics से संपर्क करने के लिए धन्यवाद। कृपया अपना AWB / ट्रैकिंग नंबर या सपोर्ट प्रश्न साझा करें, मैं आपकी सहायता करूँगा।',
    askAwb: 'कृपया अपना AWB / ट्रैकिंग नंबर साझा करें ताकि मैं आपकी शिपमेंट जांच सकूँ।',
    askCompany: 'कृपया अपनी कंपनी का नाम और प्रश्न/AWB साझा करें। मैंने टिकट बनाकर आपका अनुरोध टीम को भेज दिया है; हम जल्द अपडेट करेंगे।',
    forwarded: 'मैंने आपका टिकट बनाकर अनुरोध टीम को भेज दिया है। हम इस मामले पर जल्द अपडेट करेंगे।',
    outside: 'मैं FR U शिपमेंट और सपोर्ट प्रश्नों में सहायता कर सकता हूँ। कृपया अपना AWB या सपोर्ट प्रश्न साझा करें।',
    which: (awbs) => `आपने कई AWB साझा किए हैं: ${awbs.join(', ')}। किस AWB का स्टेटस/शिकायत अपडेट चाहिए? आप "all" भी कह सकते हैं।`,
    checking: (awb) => `मैं AWB ${awb} कूरियर से जांच रहा हूँ। अनुरोध टीम को भेज दिया है, हम जल्द अपडेट करेंगे।`,
  },
};
export const fallbackText = (language, kind, arg) => {
  const pack = L[language] || L.english;
  const v = pack[kind] || L.english[kind] || '';
  return typeof v === 'function' ? v(arg) : v;
};
export function statusFallbackText(language, facts) {
  const rows = (facts || []).map(f => {
    const bits = [`AWB ${f.awb}`, f.courier ? `Courier: ${f.courier}` : '',
      `Status: ${f.status || 'checking'}`, f.location ? `Location: ${f.location}` : '',
      f.expectedDate ? `Expected delivery: ${String(f.expectedDate).slice(0, 10)}` : ''].filter(Boolean);
    return bits.join(' | ');
  });
  if (language === 'hinglish') return `Aapke shipment ka current status:\n${rows.join('\n')}\nAur koi help chahiye to batayein. - FR U Logistics`;
  if (language === 'hindi') return `आपकी शिपमेंट का वर्तमान स्टेटस:\n${rows.join('\n')}\nऔर सहायता चाहिए तो बताएं। - FR U Logistics`;
  return `Current status of your shipment:\n${rows.join('\n')}\nPlease let me know if you need any further help. - FR U Logistics`;
}

const PROMISE_RE = /\b(will be delivered today|delivery today guaranteed|guarantee|refund (done|processed|will)|reattempt (done|arranged)|address (changed|updated) successfully|pickup (done|arranged) successfully)\b/i;
export function validateAiReply(reply, { authorizedFacts = [], forbiddenNames = [], allowStatus = false } = {}) {
  const text = String(reply || '').trim();
  if (!text || text.length > 1600) return { ok: false, reason: 'empty_or_too_long' };
  if (PROMISE_RE.test(text)) return { ok: false, reason: 'false_promise' };
  for (const name of forbiddenNames.filter(Boolean)) {
    if (normalizeClientName(text).includes(normalizeClientName(name)) &&
        normalizeClientName(name).length >= 4) return { ok: false, reason: 'forbidden_client_name' };
  }
  if (!allowStatus && /\b(status is|current status|out for delivery|delivered on|expected delivery|in transit at|reached .* hub)\b/i.test(text)) {
    return { ok: false, reason: 'unauthorized_status_claim' };
  }
  // Every AWB-like token in reply must be in authorized facts or customer-shared list handled by caller via facts.
  const allowed = new Set(authorizedFacts.map(f => normalizeAwb(f.awb || f)));
  for (const m of text.toUpperCase().matchAll(/(?<![A-Z0-9])[A-Z]{0,4}\d{11,18}(?![A-Z0-9])/g)) {
    if (allowed.size && !allowed.has(normalizeAwb(m[0]))) return { ok: false, reason: 'invented_awb' };
  }
  return { ok: true };
}

export function suggestClientTags(awbs = [], masterRows = []) {
  const byAwb = new Map((masterRows || []).map(r => [normalizeAwb(r.awb), r]));
  const counts = new Map();
  for (const awb of [...new Set((awbs || []).map(normalizeAwb))]) {
    const row = byAwb.get(awb);
    const client = row ? masterClientName(row) : '';
    if (!client) continue;
    const key = normalizeClientName(client);
    const cur = counts.get(key) || { clientTag: client, count: 0, awbs: [] };
    cur.count++; cur.awbs.push(awb); counts.set(key, cur);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.clientTag.localeCompare(b.clientTag));
}
export function clientOptionsFromMaster(masterRows = []) {
  const seen = new Map();
  for (const r of masterRows || []) {
    const client = masterClientName(r);
    if (client && !seen.has(normalizeClientName(client))) seen.set(normalizeClientName(client), client);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export function rateLimitDecision(timestamps = [], now = Date.now(), { perMinute = 10, perDay = 100 } = {}) {
  const times = (timestamps || []).map(t => new Date(t).getTime()).filter(Number.isFinite);
  const minute = times.filter(t => now - t < 60000).length;
  const day = times.filter(t => now - t < 86400000).length;
  return { allowed: minute < perMinute && day < perDay, minute, day, perMinute, perDay };
}

function periodStart(period, now) {
  const d = new Date(now);
  if (period === 'today') {
    const ist = new Date(d.getTime() + 5.5 * 3600000);
    return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 5.5 * 3600000;
  }
  if (period === '7d') return now - 7 * 86400000;
  if (period === '30d') return now - 30 * 86400000;
  return 0;
}
function aggregate(rows, keyFn, labelFn) {
  const map = new Map();
  for (const r of rows) {
    const key = keyFn(r);
    const cur = map.get(key) || { key, label: labelFn(r), calls: 0, inputTokens: 0,
      outputTokens: 0, totalTokens: 0, estimatedCost: 0, phones: new Set(), tickets: new Set() };
    cur.calls++; cur.inputTokens += Number(r.inputTokens || 0);
    cur.outputTokens += Number(r.outputTokens || 0);
    cur.totalTokens += Number(r.totalTokens || ((r.inputTokens || 0) + (r.outputTokens || 0)));
    cur.estimatedCost += Number(r.estimatedCost || 0);
    if (r.phone) cur.phones.add(r.phone);
    if (r.ticketId) cur.tickets.add(r.ticketId);
    map.set(key, cur);
  }
  return [...map.values()].map(x => ({ ...x, phones: undefined, tickets: undefined,
    conversations: x.phones.size, ticketCount: x.tickets.size,
    avgTokensPerConversation: x.phones.size ? Math.round(x.totalTokens / x.phones.size) : x.totalTokens,
    estimatedCost: Math.round(x.estimatedCost * 10000) / 10000 }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}
export function aggregateAiUsage(rows = [], { now = Date.now(), period = '30d' } = {}) {
  const start = periodStart(period, now);
  const filtered = (rows || []).filter(r => new Date(r.at || 0).getTime() >= start);
  const byClient = aggregate(filtered,
    r => normalizeClientName(r.clientTag) || '__untagged__',
    r => r.clientTag || 'Untagged / Walk-in');
  const byPhone = aggregate(filtered, r => r.phone || '__unknown__',
    r => `${r.clientTag || 'Untagged / Walk-in'} · ${r.phone || 'unknown'}`);
  const byTicket = aggregate(filtered, r => r.ticketId || '__no_ticket__',
    r => `${r.ticketId || 'No ticket'}${r.awb ? ' · ' + r.awb : ''}`);
  const totals = filtered.reduce((a, r) => ({
    calls: a.calls + 1, inputTokens: a.inputTokens + Number(r.inputTokens || 0),
    outputTokens: a.outputTokens + Number(r.outputTokens || 0),
    totalTokens: a.totalTokens + Number(r.totalTokens || ((r.inputTokens || 0) + (r.outputTokens || 0))),
    estimatedCost: a.estimatedCost + Number(r.estimatedCost || 0),
    failures: a.failures + (r.success === false ? 1 : 0),
  }), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0, failures: 0 });
  totals.estimatedCost = Math.round(totals.estimatedCost * 10000) / 10000;
  const clientTotals = byClient.filter(x => x.key !== '__untagged__');
  return { period, totals, byClient, byPhone, byTicket,
    topClients: clientTotals.slice(0, 10),
    bottomClients: [...clientTotals].reverse().slice(0, 10) };
}
export function estimateTokenCost(inputTokens, outputTokens, env = process.env) {
  const inPrice = Number(env.AI_INPUT_TOKEN_PRICE_PER_1M);
  const outPrice = Number(env.AI_OUTPUT_TOKEN_PRICE_PER_1M);
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice) || inPrice < 0 || outPrice < 0) return null;
  return Math.round(((inputTokens * inPrice + outputTokens * outPrice) / 1e6) * 10000) / 10000;
}
