// Pure decision logic for WhatsApp AI automation.
// Status/complaint-gate/scope decisions live here (code), never in Claude.
//
// Policy (Millie, part 1+2):
// - Courier STATUS is unlocked: any tagged / untagged / multi-tag /
//   Master Access customer may receive status/location/expected/delivered/
//   courier for any AWB, including an AWB that is not in AWB Master when it
//   is trackable. No other sensitive/internal info is ever shared.
// - COMPLAINT / escalation ticket creation is gated per AWB against the
//   AWB Master owner: a matching client tag or "Master Access" may raise a
//   complaint ticket; a mismatch may not; an untagged chat must first give
//   its company name; an AWB absent from Master is forwarded for
//   verification. Pure-status AWBs always get a status ticket/log.
import { evaluateEmailAwbFilter } from './email-filter.js';

export const RESOLVED_BY_SIYA_TAG = 'Resolved by Siya AI';
export const MASTER_ACCESS_TAG = 'Master Access';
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

// ---- Multi client tags -------------------------------------------------
// A conversation/ticket/usage row carries `clientTags` (full array) plus
// legacy `clientTag` (primary tag) for older consumers. Primary = first
// non-Master tag, or "Master Access" when that is the only tag, so ticket
// lists keep showing a real client name whenever one exists.
export function normalizeClientTags(input) {
  const raw = Array.isArray(input) ? input
    : (input === null || input === undefined || input === '' ? [] : [input]);
  const out = [];
  const seen = new Set();
  for (const value of raw) {
    let tag = String(value || '').trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    if (normalizeClientName(tag) === normalizeClientName(MASTER_ACCESS_TAG)) {
      tag = MASTER_ACCESS_TAG; // canonical spelling, exactly
    }
    const key = normalizeClientName(tag) || tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}
export function clientTagsFromRecord(record) {
  if (!record) return [];
  const fromArray = normalizeClientTags(record.clientTags);
  if (fromArray.length) return fromArray;
  // Back-compat: old rows only have the single clientTag string.
  return normalizeClientTags(record.clientTag || '');
}
export function hasMasterAccess(tags) {
  return normalizeClientTags(tags)
    .some(t => normalizeClientName(t) === normalizeClientName(MASTER_ACCESS_TAG));
}
export function primaryClientTag(tags) {
  const list = normalizeClientTags(tags);
  return list.find(t => normalizeClientName(t) !==
    normalizeClientName(MASTER_ACCESS_TAG)) || list[0] || '';
}
export function nonMasterClientTags(tags) {
  return normalizeClientTags(tags)
    .filter(t => normalizeClientName(t) !== normalizeClientName(MASTER_ACCESS_TAG));
}

// Ownership now decides ONLY the complaint/escalation gate. `authorized`
// means "may raise/update a complaint ticket for this AWB"; status is
// always allowed (`statusAuthorized: true`) for every state.
export function ownershipDecision({ clientTag = '', clientTags = null, row = null } = {}) {
  const tags = clientTags !== null && clientTags !== undefined
    ? normalizeClientTags(clientTags)
    : normalizeClientTags(clientTag);
  const masterAccess = hasMasterAccess(tags);
  const base = { clientTags: tags, clientTag: primaryClientTag(tags),
    masterAccess, statusAuthorized: true, matchedTag: '' };
  if (!row) {
    return { ...base, state: 'not_in_master', authorized: false,
      complaintGate: 'not_in_master_forwarded', ownerClient: '' };
  }
  const ownerClient = masterClientName(row);
  if (!tags.length) {
    return { ...base, state: 'untagged', authorized: false,
      complaintGate: 'untagged_blocked', ownerClient };
  }
  if (masterAccess) {
    return { ...base, state: 'authorized', authorized: true,
      complaintGate: 'eligible', ownerClient, matchedTag: MASTER_ACCESS_TAG };
  }
  if (!ownerClient) {
    // In Master but owner blank: cannot prove match or mismatch, so the
    // complaint is forwarded for verification (never claimed as belonging
    // to, or not belonging to, the tagged client).
    return { ...base, state: 'owner_unknown', authorized: false,
      complaintGate: 'owner_unknown_forwarded', ownerClient: '' };
  }
  const matchedTag = tags.find(t =>
    normalizeClientName(t) === normalizeClientName(ownerClient)) || '';
  const authorized = Boolean(matchedTag);
  return { ...base, state: authorized ? 'authorized' : 'mismatch', authorized,
    complaintGate: authorized ? 'eligible' : 'mismatch_blocked',
    ownerClient, matchedTag };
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
  ['Not Delivered', /\b(marked delivered|delivered but|delivered.*(not received|nahi mila|nahin mila)|fake delivery|not received|parcel nahi mila|shipment nahi mila)\b|नहीं मिला|डिलीवरी नहीं/i],
  ['COD / Payment', /\b(cod|remittance|refund|payment|paisa|paise|amount|bank|upi)\b|रिफंड|भुगतान/i],
  ['Damage / Lost', /\b(damage|damaged|broken|toota|tooti|lost|missing|stolen|chori|leak|leakage)\b|क्षतिग्रस्त|टूटा|टूटी|खो गया|गुम/i],
  ['Address Change / Cancellation', /\b(address change|change (the )?address|naya address|cancel|cancellation|band kar|stop delivery)\b|पता बदल|रद्द/i],
  ['Invoice / Billing', /\b(invoice|billing|bill|gst|charges|rate|quotation|price|pricing|discount)\b/i],
  ['Pickup', /\b(pickup|pick up|collect kar|pickup wala|pickup nahi|reverse pickup)\b/i],
  ['General Support', /\b(legal|lawyer|consumer court|police|complaint against|angry|furious|worst|fraud|cheat|escalat|bahut pareshan|gussa)|शिकायत|गुस्सा|कानूनी/i],
];
const OUTSIDE_RE = /\b(what(?:'s| is) (the )?(time|day|date)|current time|today(?:'s)? (day|date)|weather|temperature|joke|funny|who are you|your name|capital of|president|prime minister|movie|song|recipe|cricket score|stock price|bitcoin|competitor|delhivery vs|blue dart vs)\b/i;
const GREETING_RE = /^\s*(hi+|hello|hey|namaste|namaskar|good\s*(morning|afternoon|evening)|hii+|hlo)[\s!.]*$/i;
const GREETING_START_RE = /^\s*(hi+|hello|hey|namaste|namaskar|good\s*(morning|afternoon|evening)|hii+|hlo)\b/i;
const STATUS_RE = /\b(status|track|tracking|kahan|where|location|delivered|delivery|out for delivery|ndr|rto|delay|delayed|stuck|late|kab milega|kab aayega|update|check)\b/i;
const COMPLAINT_RE = /\b(complaint|problem|issue|not delivered|nahi mila|nahin mila|delivery nahi|fake delivery|undelivered|delay|stuck|late|ndr|rto|return|wapas|reattempt|dobara)\b|शिकायत|समस्या|देरी|नहीं मिला/i;
// Explicit status ask (vs delay/delivery words that are themselves the
// complaint). A mismatch complaint shares status only on an explicit ask.
const STATUS_EXPLICIT_RE = /\b(status|track|tracking|kahan|where|location|kab milega|kab aayega|update|check|batao|batayein)\b|स्टेटस|कहाँ|कब मिलेगा/i;
const ALL_RE = /\b(all|both|each|every|sab|saare|sare|dono|teeno|sabhi)\b/i;
const SUPPORT_RE = /\b(awb|shipment|parcel|order|delivery|delivered|courier|pickup|ndr|rto|return|complaint|support|help|query|status|track|delay|stuck|address|phone|contact|fr\s*u|logistics)\b/i;

const CAPABILITY_RE = /\b(what (else )?can you do( for me)?|how can you help( me)?|what help can you (do|offer)|what services do you (provide|offer)|aap kya kar sakte ho|tum kya kar sakte ho|kya help kar sakte ho|आप क्या कर सकते हैं|आप कैसे मदद कर सकते हैं)\b/i;
const CLARIFY_PREVIOUS_RE = /^\s*(meaning|matlab|kya matlab|what do you mean|what are you (understanding|saying)|what you are (understanding|saying)|what did you understand|what you understood|explain( that| this| it)?|samjhao|samjha do|iska matlab kya hai|इसका मतलब क्या है|मतलब)\b/i;
const PERSONAL_CHAT_RE = /\b(bache|bacche|bachhe|aap ache nahi|aap ache nhi|tum ache nahi|tum ache nhi|you are (good|bad|nice|stupid)|i (love|hate) you|mera dost|my friend|suraj\b.{0,30}\b(ache|acche|bure|bad|good|nice)\b)/i;
const ANOTHER_QUERY_RE = /\b(another|one more|other|ek aur|aur ek|dusri|doosri)\s+(query|question|help|thing|baat|sawal|problem|issue)\b|\b(ek aur|aur ek)\s+(baat|query|sawal)\b|एक और (प्रश्न|बात|सवाल)/i;
const VAGUE_HELP_RE = /^\s*(yes|yeah|yep|haan|ha|ji|ok|okay|theek hai|thik hai)[\s!.]*$/i;
const VAGUE_QUERY_RE = /\b(i have|i've got|mujhe|mera|meri|ek)\s+(a\s+)?(query|question|problem|issue|sawal|pareshani)\b|\b(query|question|sawal)\s+(hai|hain)\b|\b(i need help|need help|can you help|help me|help chahiye|madad chahiye|help karo|support chahiye|i need assistance|need assistance)\b|मुझे (मदद|सहायता) चाहिए|एक (प्रश्न|सवाल) है/i;
const THANKS_RE = /^\s*(thank you|thanks|thankyou|thanku|dhanyavaad|dhanyawad|shukriya|bahut dhanyavaad|धन्यवाद|शुक्रिया)[\s!.]*$/i;
const ANGRY_RE = /\b(angry|furious|worst|fraud|cheat|legal|lawyer|consumer court|police|gussa|bahut pareshan|escalat)/i;
const DELAY_RE = /\b(delay|delayed|stuck|late|kab milega|kab aayega|bahut time|der ho|late ho)\b/i;
const NOT_RECEIVED_RE = /\b(marked delivered|delivered but|delivered.*(not received|nahi mila|nahin mila)|fake delivery|not received|not delivered|nahi mila|nahin mila|delivery nahi)\b/i;
const SPECIFIC_SUPPORT_RE = /\b(status|track|tracking|shipment|parcel|order|delivery|delivered|courier|pickup|ndr|rto|return|delay|stuck|damage|lost|refund|cod|payment|invoice|billing|address|cancel|complaint|kahan|where|location|update|check)\b/i;

export function detectLanguage(text = '') {
  const t = String(text || '');
  if (/[\u0900-\u097F]/.test(t)) return 'hindi';
  if (/\b(kahan|kab|nahi|nahin|nhi|mera|meri|mujhe|hai|hain|karo|kar do|batao|milega|aayega|wapas|dobara|galat|sahi|chahiye|pareshan|aap|ache|acche|bache|bacche|matlab|samjhao|kya)\b/i.test(t)) return 'hinglish';
  return 'english';
}
export function classifyAiMessage(text = '', awbs = []) {
  const t = String(text || '').trim();
  const escalation = ESCALATIONS.find(([, re]) => re.test(t));
  const greetingOnly = GREETING_RE.test(t) && !awbs.length;
  const outside = !awbs.length && OUTSIDE_RE.test(t) && !SUPPORT_RE.test(t.replace(OUTSIDE_RE, ''));
  const wantsStatus = STATUS_RE.test(t);
  const wantsStatusExplicit = STATUS_EXPLICIT_RE.test(t);
  const complaint = COMPLAINT_RE.test(t) || DELAY_RE.test(t);
  const thanksOnly = THANKS_RE.test(t) && !awbs.length;
  const anotherQuery = !awbs.length && ANOTHER_QUERY_RE.test(t);
  const capability = !awbs.length && CAPABILITY_RE.test(t);
  const clarificationQuestion = !awbs.length && CLARIFY_PREVIOUS_RE.test(t);
  const personalChat = !awbs.length && !capability && !clarificationQuestion &&
    PERSONAL_CHAT_RE.test(t) && !SPECIFIC_SUPPORT_RE.test(t);
  const vagueFollowUp = !awbs.length && !outside && !escalation && !thanksOnly && !capability && !clarificationQuestion && !personalChat &&
    (anotherQuery || VAGUE_HELP_RE.test(t) ||
      (VAGUE_QUERY_RE.test(t) && !SPECIFIC_SUPPORT_RE.test(t.replace(VAGUE_QUERY_RE, ''))));
  const angry = ANGRY_RE.test(t);
  const delayed = DELAY_RE.test(t);
  const notReceived = NOT_RECEIVED_RE.test(t);
  let intent = 'support_query';
  if (greetingOnly) intent = 'greeting';
  else if (thanksOnly) intent = 'thank_you';
  else if (capability) intent = 'capability';
  else if (clarificationQuestion) intent = 'clarify_previous';
  else if (personalChat) intent = 'personal_chat';
  else if (vagueFollowUp) intent = 'clarify_query';
  else if (outside) intent = 'outside_scope';
  else if (escalation) intent = 'escalation';
  else if (awbs.length && wantsStatus) intent = 'status';
  else if (awbs.length && complaint) intent = 'complaint_status';
  else if (awbs.length) intent = 'awb_query';
  else if (wantsStatus || complaint) intent = 'status_no_awb';
  const language = detectLanguage(t);
  const acknowledgementKind = thanksOnly ? 'thank_you'
    : capability ? 'capability'
    : clarificationQuestion ? 'clarification'
    : personalChat ? 'personal'
    : wantsStatus && !awbs.length && !delayed && !notReceived && !complaint ? 'status_request'
    : anotherQuery ? 'another_query'
    : vagueFollowUp ? 'vague_help'
    : angry ? 'angry'
    : notReceived ? 'not_received'
    : delayed ? 'delay'
    : escalation?.[0] === 'Damage / Lost' ? 'damage_lost'
    : escalation?.[0] === 'Pickup' ? 'pickup'
    : escalation?.[0] === 'COD / Payment' ? 'payment'
    : escalation?.[0] === 'Invoice / Billing' ? 'billing'
    : escalation?.[0] === 'Address Change / Cancellation' ? 'address_cancel'
    : outside ? 'outside'
    : greetingOnly ? 'greeting'
    : complaint ? 'complaint'
    : wantsStatus || awbs.length ? 'status'
    : 'support';
  // Complaint/escalation intent drives the per-AWB complaint gate. Pickup
  // is an escalation category too: with an AWB it is gated like any other
  // complaint; without an AWB it stays a normal pickup request (handled by
  // the caller, which only applies the gate when an AWB is present).
  // A message with none of these cues (status/track/where/update, or a
  // bare AWB) is pure status and is never gated.
  const complaintIntent = Boolean(escalation || complaint || angry ||
    notReceived || delayed);
  return {
    intent, greetingOnly, thanksOnly, vagueFollowUp, anotherQuery, capability, clarificationQuestion, personalChat,
    customerGreeted: GREETING_START_RE.test(t), outsideScope: outside,
    escalationCategory: escalation?.[0] || '',
    wantsStatus, wantsStatusExplicit, complaint, complaintIntent, pureStatus: !complaintIntent,
    angry, delayed, notReceived, acknowledgementKind,
    clearlyAll: ALL_RE.test(t), language,
    category: escalation?.[0] || (complaint ? 'Delay / Stuck' : wantsStatus || awbs.length ? 'Tracking / Status' : 'General Support'),
  };
}

// Per-AWB intent for multi-AWB messages. A single global intent would
// wrongly gate a pure-status AWB mentioned next to a complaint AWB (or
// vice versa), so cues are read clause by clause:
// - clauses are split on punctuation and "and/aur/plus";
// - a clause naming AWB(s) applies its own cues to those AWBs;
// - a cue clause naming no AWB (e.g. "Damage complaint: A, B") applies to
//   AWBs no other clause claimed;
// - a clause with both status and complaint cues ("A status B damaged")
//   assigns each AWB the cue nearest to it;
// - AWBs with no cue anywhere inherit the message-level classification.
const COMPLAINT_CUE_RE = new RegExp(
  ESCALATIONS.map(([, re]) => re.source).join('|') + '|' +
  COMPLAINT_RE.source + '|' + ANGRY_RE.source + '|' + NOT_RECEIVED_RE.source, 'i');
function clauseCues(text) {
  // Clause status cue = explicit ask only, so "delayed complaint" does
  // not count as asking for status.
  return { complaint: COMPLAINT_CUE_RE.test(text),
    status: STATUS_EXPLICIT_RE.test(text) };
}
function nearestCueIsComplaint(clause, awb) {
  const upper = clause.toUpperCase();
  const at = upper.indexOf(normalizeAwb(awb));
  if (at < 0) return null;
  const distance = (re) => {
    let best = Infinity;
    for (const m of clause.matchAll(new RegExp(re.source, 'gi'))) {
      best = Math.min(best, Math.abs(m.index - at));
    }
    return best;
  };
  const complaintAt = distance(COMPLAINT_CUE_RE);
  const statusAt = distance(STATUS_RE);
  if (!Number.isFinite(complaintAt) && !Number.isFinite(statusAt)) return null;
  return complaintAt <= statusAt;
}
export function classifyAwbIntents(text = '', awbs = [], classification = null) {
  const list = [...new Set((awbs || []).map(normalizeAwb).filter(Boolean))];
  const global = classification || classifyAiMessage(text, list);
  const fallback = () => ({ complaintIntent: Boolean(global.complaintIntent),
    wantsStatus: Boolean(global.complaintIntent
      ? global.wantsStatusExplicit : global.wantsStatus),
    pureStatus: !global.complaintIntent });
  const out = new Map();
  if (list.length <= 1) {
    if (list.length) out.set(list[0], fallback());
    return out;
  }
  const clauses = String(text || '')
    .split(/\s*(?:[.;\n,]+|\band\b|\baur\b|\bplus\b)\s*/i)
    .map(c => c.trim()).filter(Boolean);
  const unclaimedCues = [];
  for (const clause of clauses) {
    const upper = clause.toUpperCase().replace(/[\s-]/g, '');
    const named = list.filter(a => upper.includes(a));
    const cues = clauseCues(clause);
    if (!named.length) {
      if (cues.complaint || cues.status) unclaimedCues.push(cues);
      continue;
    }
    for (const awb of named) {
      if (cues.complaint && cues.status && named.length > 1) {
        const nearest = nearestCueIsComplaint(clause, awb);
        out.set(awb, { complaintIntent: nearest === null
            ? Boolean(global.complaintIntent) : nearest,
          wantsStatus: nearest === false || Boolean(global.wantsStatus),
          pureStatus: nearest === false });
      } else if (cues.complaint || cues.status) {
        out.set(awb, { complaintIntent: cues.complaint,
          wantsStatus: cues.status, pureStatus: !cues.complaint });
      }
    }
  }
  // Cue clauses naming no AWB ("Damage complaint and status for A",
  // "A damaged, what is the status?") must not be lost: an unclaimed
  // complaint cue merges into claimed AWBs when no clause already
  // assigned a complaint to a specific AWB, and an unclaimed status cue
  // marks status as asked (sharing status is always allowed).
  if (unclaimedCues.some(c => c.complaint) &&
      ![...out.values()].some(v => v.complaintIntent)) {
    for (const [awb, v] of out) {
      out.set(awb, { ...v, complaintIntent: true, pureStatus: false });
    }
  }
  if (unclaimedCues.some(c => c.status)) {
    for (const [awb, v] of out) out.set(awb, { ...v, wantsStatus: true });
  }
  for (const awb of list) {
    if (out.has(awb)) continue;
    const cues = unclaimedCues[0];
    out.set(awb, cues
      ? { complaintIntent: cues.complaint, wantsStatus: cues.status,
          pureStatus: !cues.complaint }
      : fallback());
  }
  return out;
}

const L = {
  english: {
    greeting: 'Hello, thank you for contacting FR U Logistics.\n\nHow can I help you today?',
    briefGreeting: 'Hello. How can I help you today?',
    askAwb: 'Please share your AWB / tracking number so I can check your shipment.',
    askQuery: 'Sure, please tell me your query.',
    askAnotherQuery: 'Sure, please tell me your other query.',
    thankYou: "You're welcome. Let me know if you need anything else.",
    capability: 'I can help with shipment status, delivery issues, pickup requests and support complaints.\n\nPlease tell me what you need help with.',
    clarification: 'Sorry for the confusion. Please tell me which part you want me to explain, and I will explain it simply.',
    personal: 'I am here to help with FR U shipment and support queries. Please tell me what you need help with.',
    unknown: 'Got it. Please tell me a little more about your query so I can help you properly.',
    askCompany: 'Please share your company name and your query/AWB.\n\nI have raised a ticket and forwarded your request to our team. We will get back to you soon.',
    forwarded: '*Request Forwarded*\n\nI have raised your ticket and forwarded your request to our team.\n\nWe will update you regarding this matter shortly.',
    outside: 'I understand, but I can help only with FR U shipment and support queries. Please tell me your support query.',
    which: (awbs) => `Sure, I received multiple AWBs:\n${awbs.map(a => `• ${a}`).join('\n')}\n\nFor which AWB do you want the status/complaint update? You can also say "all".`,
    checking: (awb) => `*Status Check in Progress*\n\nAWB: ${awb}\n\nI am checking this with the courier. I have forwarded your request to our team and we will update you shortly.`,
  },
  hinglish: {
    greeting: 'Hello, FR U Logistics se contact karne ke liye thank you.\n\nBatayein, main aapki kya help kar sakta hoon?',
    briefGreeting: 'Hello. Batayein, main aapki kya help kar sakta hoon?',
    askAwb: 'Please apna AWB / tracking number share kijiye, main shipment check kar deta hoon.',
    askQuery: 'Bilkul, please apni query batayein.',
    askAnotherQuery: 'Bilkul, please apni dusri query batayein.',
    thankYou: 'Welcome. Aur koi help chahiye to please batayein.',
    capability: 'Main shipment status, delivery issues, pickup requests aur support complaints mein help kar sakta hoon.\n\nPlease batayein, aapko kis cheez mein help chahiye?',
    clarification: 'Sorry confusion ke liye. Please batayein kis part ko explain karoon, main simple words mein samjha deta hoon.',
    personal: 'Main yahan FR U shipment aur support queries mein help karne ke liye hoon. Please batayein, aapko kis cheez mein help chahiye?',
    unknown: 'Samajh gaya. Please apni query thoda detail mein batayein, main properly help karta hoon.',
    askCompany: 'Please apni company ka naam aur query/AWB share kijiye.\n\nMaine ticket raise karke request team ko forward kar di hai. Hum jald update karenge.',
    forwarded: '*Request Forward Kar Di*\n\nMaine aapka ticket raise karke request team ko forward kar di hai.\n\nHum is matter par jald update karenge.',
    outside: 'Samajh gaya, lekin main sirf FR U shipment aur support queries mein help kar sakta hoon. Please apni support query batayein.',
    which: (awbs) => `Bilkul, mujhe multiple AWBs mile:\n${awbs.map(a => `• ${a}`).join('\n')}\n\nKis AWB ka status/complaint update chahiye? Aap "all" bhi bol sakte hain.`,
    checking: (awb) => `*Status Check Chal Raha Hai*\n\nAWB: ${awb}\n\nMain courier se check kar raha hoon. Request team ko forward kar di hai, hum jald update karenge.`,
  },
  hindi: {
    greeting: 'नमस्ते, FR U Logistics से संपर्क करने के लिए धन्यवाद।\n\nबताएं, मैं आपकी क्या सहायता कर सकता हूँ?',
    briefGreeting: 'नमस्ते। बताएं, मैं आपकी क्या सहायता कर सकता हूँ?',
    askAwb: 'कृपया अपना AWB / ट्रैकिंग नंबर साझा करें ताकि मैं आपकी शिपमेंट जांच सकूँ।',
    askQuery: 'बिल्कुल, कृपया अपना प्रश्न बताएं।',
    askAnotherQuery: 'बिल्कुल, कृपया अपना दूसरा प्रश्न बताएं।',
    thankYou: 'आपका स्वागत है। और सहायता चाहिए तो कृपया बताएं।',
    capability: 'मैं शिपमेंट स्टेटस, डिलीवरी समस्याओं, पिकअप अनुरोधों और सपोर्ट शिकायतों में सहायता कर सकता हूँ।\n\nकृपया बताएं, आपको किस चीज़ में सहायता चाहिए?',
    clarification: 'भ्रम के लिए माफ़ कीजिए। कृपया बताएं कि आप किस भाग को समझना चाहते हैं, मैं उसे सरल शब्दों में समझा दूँगा।',
    personal: 'मैं यहाँ FR U शिपमेंट और सपोर्ट प्रश्नों में सहायता के लिए हूँ। कृपया बताएं, आपको किस चीज़ में सहायता चाहिए?',
    unknown: 'समझ गया। कृपया अपना प्रश्न थोड़ा विस्तार से बताएं ताकि मैं सही सहायता कर सकूँ।',
    askCompany: 'कृपया अपनी कंपनी का नाम और प्रश्न/AWB साझा करें।\n\nमैंने टिकट बनाकर आपका अनुरोध टीम को भेज दिया है। हम जल्द अपडेट करेंगे।',
    forwarded: '*अनुरोध भेज दिया गया*\n\nमैंने आपका टिकट बनाकर अनुरोध टीम को भेज दिया है।\n\nहम इस मामले पर जल्द अपडेट करेंगे।',
    outside: 'समझ गया, लेकिन मैं केवल FR U शिपमेंट और सपोर्ट प्रश्नों में सहायता कर सकता हूँ। कृपया अपना सपोर्ट प्रश्न बताएं।',
    which: (awbs) => `बिल्कुल, मुझे कई AWB मिले:\n${awbs.map(a => `• ${a}`).join('\n')}\n\nकिस AWB का स्टेटस/शिकायत अपडेट चाहिए? आप "all" भी कह सकते हैं।`,
    checking: (awb) => `*स्टेटस जांच जारी है*\n\nAWB: ${awb}\n\nमैं कूरियर से जांच कर रहा हूँ। अनुरोध टीम को भेज दिया है, हम जल्द अपडेट करेंगे।`,
  },
};
export const fallbackText = (language, kind, arg) => {
  const pack = L[language] || L.english;
  const v = pack[kind] || L.english[kind] || '';
  return typeof v === 'function' ? v(arg) : v;
};

// Complaint-gate reply sections. These are required meanings: Claude may
// reword them naturally in the customer's language, but validation below
// rejects any rewrite that drops the gate meaning or claims a complaint
// ticket was raised where the gate blocked it. The Master owner name is
// never included here.
export function joinTagNames(tags, language = 'english') {
  const names = nonMasterClientTags(tags);
  if (!names.length) return '';
  if (names.length === 1) return names[0];
  const joiner = language === 'hindi' ? ' या ' : language === 'hinglish' ? ' ya ' : ' or ';
  return names.slice(0, -1).join(', ') + joiner + names[names.length - 1];
}
export function complaintGateText(language, gate, { awb = '', clientTags = [] } = {}) {
  const names = joinTagNames(clientTags, language);
  const multi = nonMasterClientTags(clientTags).length > 1;
  if (gate === 'mismatch_blocked') {
    if (language === 'hindi') return `AWB ${awb} के लिए मैं शिकायत दर्ज नहीं कर सकता, क्योंकि यह AWB ${names} का नहीं है।`;
    if (language === 'hinglish') return multi
      ? `AWB ${awb} ke liye main complaint raise nahi kar sakta, kyunki ye AWB ${names} mein se kisi ka nahi hai.`
      : `AWB ${awb} ke liye main complaint raise nahi kar sakta, kyunki ye AWB ${names} ka nahi hai.`;
    return `For AWB ${awb}, I can't raise a complaint because this AWB does not belong to ${names}.`;
  }
  if (gate === 'untagged_blocked') {
    if (language === 'hindi') return `AWB ${awb} के लिए शिकायत दर्ज करने से पहले, कृपया अपनी कंपनी का नाम साझा करें ताकि मैं सही क्लाइंट के लिए इसे दर्ज कर सकूँ।`;
    if (language === 'hinglish') return `AWB ${awb} ke liye complaint raise karne se pehle, please apni company ka naam share kijiye taaki main sahi client ke liye ise raise kar sakoon.`;
    return `For AWB ${awb}, please share your company name so I can verify and raise the complaint for the correct client.`;
  }
  if (gate === 'not_in_master_forwarded' || gate === 'owner_unknown_forwarded') {
    if (language === 'hindi') return `मैंने AWB ${awb} को जांच के लिए हमारी टीम को भेज दिया है। हम जल्द ही आपको अपडेट करेंगे।`;
    if (language === 'hinglish') return `Maine AWB ${awb} ko verification ke liye team ko forward kar diya hai. Hum jald update karenge.`;
    return `I have forwarded AWB ${awb} to our team for verification. We will update you soon.`;
  }
  if (gate === 'eligible') {
    if (language === 'hindi') return `मैंने AWB ${awb} के लिए आपकी शिकायत दर्ज करके टीम को भेज दी है। हम जल्द ही आपको अपडेट करेंगे।`;
    if (language === 'hinglish') return `Maine AWB ${awb} ke liye aapki complaint raise karke team ko forward kar di hai. Hum jald update karenge.`;
    return `I have raised your complaint for AWB ${awb} and forwarded it to our team. We will update you soon.`;
  }
  return '';
}
export function checkingStatusText(language, awb, { forwarded = false } = {}) {
  // forwarded=true only when a ticket really exists for this AWB; a blocked
  // complaint must never sound forwarded to the team.
  if (forwarded) return fallbackText(language, 'checking', awb);
  if (language === 'hindi') return `*स्टेटस जांच जारी है*\n\nAWB: ${awb}\n\nमैं कूरियर से स्टेटस जांच रहा हूँ और जल्द ही अपडेट करूँगा।`;
  if (language === 'hinglish') return `*Status Check Chal Raha Hai*\n\nAWB: ${awb}\n\nMain courier se status check kar raha hoon aur jald update karunga.`;
  return `*Status Check in Progress*\n\nAWB: ${awb}\n\nI am checking the status with the courier and will update you shortly.`;
}

const ACK = {
  english: {
    another_query: 'Sure, please tell me your other query.',
    vague_help: 'Sure, please tell me your query.',
    thank_you: "You're welcome. Let me know if you need anything else.",
    delay: 'I understand, this delay must be frustrating.',
    not_received: "I'm sorry to hear that. I understand this is worrying.",
    damage_lost: "I'm sorry to hear about this issue.",
    pickup: 'Sure, I can help with your pickup request.',
    payment: 'I understand your concern about the payment.',
    billing: 'I can help with your billing query.',
    address_cancel: 'I understand, let me note this request for you.',
    angry: "I'm really sorry for this experience. I understand your frustration.",
    complaint: "I'm sorry you're facing this issue.",
    status: 'Sure, here is the latest update.',
    capability: 'I can help with shipment status, delivery issues, pickup requests and support complaints.',
    clarification: 'Sorry for the confusion. Let me explain that simply.',
    personal: 'I am here to help with FR U shipment and support queries.',
    status_request: 'Sure, I can check that for you.',
    support: 'Got it. Please tell me a little more about your query so I can help you properly.',
    outside: 'I understand you are asking about that.',
    greeting: '',
  },
  hinglish: {
    another_query: 'Bilkul, please apni dusri query batayein.',
    vague_help: 'Bilkul, please apni query batayein.',
    thank_you: 'Welcome. Aur koi help chahiye to please batayein.',
    delay: 'Samajh sakta hoon, ye delay bahut frustrating hoga.',
    not_received: 'Sorry, ye sunkar pareshaani samajh sakta hoon.',
    damage_lost: 'Sorry, is issue ke liye maafi chahta hoon.',
    pickup: 'Bilkul, main pickup request mein help karta hoon.',
    payment: 'Samajh gaya, payment ko lekar aapki concern valid hai.',
    billing: 'Bilkul, billing query samajh gaya.',
    address_cancel: 'Samajh gaya, main ye request note kar deta hoon.',
    angry: 'Bahut sorry is experience ke liye. Aapki pareshaani samajh sakta hoon.',
    complaint: 'Sorry, aapko is issue ka saamna karna pada.',
    status: 'Bilkul, ye raha latest update.',
    capability: 'Main shipment status, delivery issues, pickup requests aur support complaints mein help kar sakta hoon.',
    clarification: 'Sorry confusion ke liye. Main simple words mein explain karta hoon.',
    personal: 'Main yahan FR U shipment aur support queries mein help karne ke liye hoon.',
    status_request: 'Bilkul, main check kar deta hoon.',
    support: 'Samajh gaya. Please apni query thoda detail mein batayein, main properly help karta hoon.',
    outside: 'Samajh gaya aap ye pooch rahe hain.',
    greeting: '',
  },
  hindi: {
    another_query: 'बिल्कुल, कृपया अपना दूसरा प्रश्न बताएं।',
    vague_help: 'बिल्कुल, कृपया अपना प्रश्न बताएं।',
    thank_you: 'आपका स्वागत है। और सहायता चाहिए तो कृपया बताएं।',
    delay: 'मैं समझ सकता हूँ, यह देरी बहुत परेशान करने वाली होगी।',
    not_received: 'माफ़ कीजिए, यह सुनकर आपकी चिंता समझ सकता हूँ।',
    damage_lost: 'माफ़ कीजिए, इस समस्या के लिए खेद है।',
    pickup: 'बिल्कुल, मैं पिकअप अनुरोध में सहायता करता हूँ।',
    payment: 'समझ गया, भुगतान को लेकर आपकी चिंता सही है।',
    billing: 'बिल्कुल, बिलिंग प्रश्न समझ गया।',
    address_cancel: 'समझ गया, मैं यह अनुरोध नोट कर देता हूँ।',
    angry: 'इस अनुभव के लिए बहुत खेद है। आपकी परेशानी समझ सकता हूँ।',
    complaint: 'माफ़ कीजिए, आपको इस समस्या का सामना करना पड़ा।',
    status: 'बिल्कुल, यह रहा नवीनतम अपडेट।',
    capability: 'मैं शिपमेंट स्टेटस, डिलीवरी समस्याओं, पिकअप अनुरोधों और सपोर्ट शिकायतों में सहायता कर सकता हूँ।',
    clarification: 'भ्रम के लिए माफ़ कीजिए। मैं सरल शब्दों में समझाता हूँ।',
    personal: 'मैं यहाँ FR U शिपमेंट और सपोर्ट प्रश्नों में सहायता के लिए हूँ।',
    status_request: 'बिल्कुल, मैं जांच कर देता हूँ।',
    support: 'समझ गया। कृपया अपना प्रश्न थोड़ा विस्तार से बताएं ताकि मैं सही सहायता कर सकूँ।',
    outside: 'समझ गया, आप यह पूछ रहे हैं।',
    greeting: '',
  },
};
export function acknowledgementText(language = 'english', classification = {}) {
  const kind = typeof classification === 'string' ? classification
    : (classification.acknowledgementKind || 'support');
  return (ACK[language] || ACK.english)[kind] ?? ACK.english.support;
}
const ACK_START_RE = /^\s*(sure|of course|got it|okay|ok|understood|i understand|i'?m (really )?sorry|sorry|thank you|you'?re welcome|welcome|hello|hi\b|namaste|bilkul|samajh|maafi|धन्यवाद|बिल्कुल|समझ|माफ़|आपका स्वागत|नमस्ते)/i;
const DIRECT_DEMAND_RE = /^\s*(\*[^*]+\*\s*)?(please\s+)?(share|send|give|provide|bata|batayein|share kijiye|कृपया).{0,40}\b(awb|tracking number|company name)\b/i;
const GENERIC_ACK_ONLY_RE = /^\s*(sure,?\s*)?(i understand|understood|got it|okay|ok|bilkul,?\s*samajh gaya|samajh gaya|बिल्कुल,?\s*समझ गया|समझ गया)[.!]?\s*$/i;
const GENERIC_ACK_PREFIX_RE = /^\s*(?:sure,?\s*i understand|i understand|understood|got it|bilkul,?\s*samajh gaya|samajh gaya|बिल्कुल,?\s*समझ गया|समझ गया)[.!]\s+/i;
export const isGenericAcknowledgementOnly = (reply = '') =>
  GENERIC_ACK_ONLY_RE.test(String(reply || '').trim());
// Bare shorthand status texts ("Hi, RT Shipment Delivered", "Hi Shipment
// Delivered", "Hi RTO Delivered") are never a valid Siya reply: status must
// be the formatted AWB/status block. Siya only replies to an incoming
// customer message; there is no proactive/unsolicited status sender.
const SHORTHAND_STATUS_RE = /^[\s,.\-]*(?:hi+|hello|hey|namaste)?[,\s]*(?:(?:rt|rto|shipment|parcel|order)\s+){0,2}(?:delivered|out for delivery|in transit|shipped|returned|undelivered|delayed|delivery attempted|ndr|rto delivered|return delivered)[.!]*\s*$/i;
export function isShorthandStatusOnly(reply = '') {
  const text = String(reply || '').trim();
  if (!text || /\bAWB\s*:/i.test(text) || /^\s*Status\s*:/im.test(text)) return false;
  // Greeting/acknowledgement paragraphs added by formatting do not make a
  // bare shorthand status line valid.
  const body = text.split(/\n\s*\n/).map(x => x.trim()).filter(part =>
    part && !/^(hello|hi+|namaste|नमस्ते)(,|\.|\s|$)/i.test(part) &&
    !/^(sure|bilkul|बिल्कुल)[,.!]?\s+(here is|ye raha|यह रहा)/i.test(part) &&
    !/thank you for contacting FR U Logistics/i.test(part)).join('\n').trim();
  return SHORTHAND_STATUS_RE.test(body || text);
}
export const normalizeReplyForComparison = (reply = '') => String(reply || '')
  .toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
export function ensureAcknowledgement(reply = '', { language = 'english', classification = {}, action = '' } = {}) {
  let text = String(reply || '').trim();
  if (!text || isGenericAcknowledgementOnly(text)) return '';
  // A generic opener adds nothing when Claude already gave a real answer.
  text = text.replace(GENERIC_ACK_PREFIX_RE, '').trim();
  if (!text || isGenericAcknowledgementOnly(text)) return '';
  const kind = classification.acknowledgementKind || 'support';
  if (kind === 'greeting') return text;
  const ack = acknowledgementText(language, classification);
  if (!ack) return text;
  // Claude is primary for natural conversation. Never replace a valid
  // clarify/thank-you/capability/personal reply with an acknowledgement.
  // Only repair a reply that jumps straight to a demand/formal heading
  // without acknowledging a specific customer emotion or request.
  const firstPara = text.split(/\n\s*\n/)[0].trim();
  const hasAck = ACK_START_RE.test(firstPara) ||
    /\b(i understand|i'?m sorry|sorry to hear|samajh sakta|samajh gaya|maafi|खेद है|समझ सकता|समझ गया)\b/i.test(firstPara);
  const headingOnly = /^\*[^*]+\*$/.test(firstPara);
  const needsContextualAck = DIRECT_DEMAND_RE.test(text) || headingOnly;
  if (hasAck && !headingOnly && !DIRECT_DEMAND_RE.test(text)) return text;
  if (!needsContextualAck) return text;
  if (text.toLowerCase().startsWith(ack.toLowerCase().slice(0, 24))) return text;
  return `${ack}\n\n${text}`;
}

export function istDateKey(value = Date.now()) {
  const d = new Date(value);
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return ist.toISOString().slice(0, 10);
}
export function greetingDecision({ lastGreetingDate = '', now = Date.now(),
  customerText = '', customerGreeted = null } = {}) {
  const dateIst = istDateKey(now);
  const firstToday = lastGreetingDate !== dateIst;
  const greeted = customerGreeted ?? GREETING_START_RE.test(String(customerText || ''));
  return { dateIst, firstToday, customerGreeted: Boolean(greeted),
    mode: firstToday ? 'full' : greeted ? 'brief' : 'none' };
}
const FULL_GREETING = {
  english: 'Hello, thank you for contacting FR U Logistics.',
  hinglish: 'Hello, FR U Logistics se contact karne ke liye thank you.',
  hindi: 'नमस्ते, FR U Logistics से संपर्क करने के लिए धन्यवाद।',
};
const BRIEF_GREETING = { english: 'Hello.', hinglish: 'Hello.', hindi: 'नमस्ते।' };

function titleCaseWords(value) {
  return String(value || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
}
export function humanizeStatus(value = '') {
  let s = String(value || '').trim()
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\bInTransit\b/gi, 'In Transit')
    .replace(/\bOutForDelivery\b/gi, 'Out for Delivery')
    .replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Preserve known logistics acronyms; title-case the rest.
  s = titleCaseWords(s)
    .replace(/\bNdr\b/g, 'NDR').replace(/\bRto\b/g, 'RTO')
    .replace(/\bAwb\b/g, 'AWB').replace(/\bCod\b/g, 'COD')
    .replace(/\bOfd\b/g, 'Out for Delivery')
    .replace(/\bFor\b/g, 'for').replace(/\bTo\b/g, 'to')
    .replace(/\bAt\b/g, 'at').replace(/\bIn\b/g, 'in');
  return s.replace(/^./, c => c.toUpperCase());
}
export function humanizeLocation(value = '') {
  let s = String(value || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  // Facility code + city/state: keep code, clean shouting city/state.
  s = s.split(/\s*[·|]\s*/).map(part => {
    if (/^[A-Z0-9/-]{2,12}$/.test(part) && /\d|\//.test(part)) return part;
    return part.split(',').map(x => {
      const t = x.trim();
      return /^[A-Z][A-Z\s.-]+$/.test(t) ? titleCaseWords(t) : t;
    }).join(', ');
  }).join(' · ');
  return s;
}
function formatExpectedDate(value) {
  const raw = String(value || '').slice(0, 10);
  const d = new Date(raw + 'T00:00:00Z');
  if (!raw || Number.isNaN(d.getTime())) return String(value || '');
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function isDeliveredFact(fact = {}) {
  const stage = String(fact.stage || '').trim().toLowerCase();
  if (stage) return stage === 'delivered';
  const status = String(fact.status || '').trim().toLowerCase();
  if (!status || /\b(not delivered|undelivered|marked delivered not received|rto|return(?:ed)? to origin)\b/.test(status)) {
    return false;
  }
  return /\b(delivered|delivery completed|dlvd)\b/.test(status);
}

const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7,
  sep:8, sept:8, oct:9, nov:10, dec:11 };
function formatIstParts({ year, month, day, hour = null, minute = 0 }) {
  const d = new Date(Date.UTC(year, month, day, hour || 0, minute || 0));
  if (Number.isNaN(d.getTime())) return '';
  const date = d.toLocaleDateString('en-IN',
    { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  if (hour === null || hour === undefined) return date;
  const time = d.toLocaleTimeString('en-IN',
    { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' })
    .replace(/\b(am|pm)\b/i, x => x.toUpperCase());
  return `${date}, ${time}`;
}
export function formatDeliveredOn(value) {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date || typeof value === 'number') {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const ist = new Date(d.getTime() + 5.5 * 3600000);
    return formatIstParts({ year: ist.getUTCFullYear(), month: ist.getUTCMonth(),
      day: ist.getUTCDate(), hour: ist.getUTCHours(), minute: ist.getUTCMinutes() });
  }
  const raw = String(value).trim();
  if (!raw) return '';
  // Date-only values have no reliable delivery time; do not invent one.
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return formatIstParts({ year:+m[1], month:+m[2]-1, day:+m[3] });
  // Naive courier timestamps are IST wall time.
  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (m) return formatIstParts({ year:+m[1], month:+m[2]-1, day:+m[3], hour:+m[4], minute:+m[5] });
  m = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T](\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i);
  if (m) {
    let hour = m[4] === undefined ? null : Number(m[4]);
    if (hour !== null && m[6]) {
      const ap = m[6].toUpperCase();
      if (ap === 'PM' && hour < 12) hour += 12;
      if (ap === 'AM' && hour === 12) hour = 0;
    }
    return formatIstParts({ year:+m[3], month:+m[2]-1, day:+m[1],
      hour, minute:m[5] === undefined ? 0 : +m[5] });
  }
  m = raw.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?\s+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i);
  if (m && MONTHS[m[2].slice(0, 4).toLowerCase()] !== undefined || m && MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined) {
    let hour = m[4] === undefined ? null : Number(m[4]);
    if (hour !== null && m[6]) {
      const ap = m[6].toUpperCase();
      if (ap === 'PM' && hour < 12) hour += 12;
      if (ap === 'AM' && hour === 12) hour = 0;
    }
    return formatIstParts({ year:+m[3],
      month:MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()],
      day:+m[1], hour, minute:m[5] === undefined ? 0 : +m[5] });
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return formatIstParts({ year: ist.getUTCFullYear(), month: ist.getUTCMonth(),
    day: ist.getUTCDate(), hour: ist.getUTCHours(), minute: ist.getUTCMinutes() });
}
function deliveredOnValue(fact = {}) {
  return fact.deliveredDate || fact.deliveredAt || fact.deliveryDate ||
    fact.dateOfDelivery || fact.scanTime || fact.lastScanAt || '';
}

export function statusFallbackText(language, facts, { includeHelp = true } = {}) {
  const list = facts || [];
  const labels = language === 'hindi'
    ? { title: '*शिपमेंट स्टेटस अपडेट*', courier: 'कूरियर', status: 'स्टेटस',
        location: 'वर्तमान स्थान', expected: 'अपेक्षित डिलीवरी',
        deliveredOn: 'डिलीवरी तिथि', expectedUnknown: 'जल्द अपडेट किया जाएगा',
        help: 'और सहायता चाहिए तो कृपया बताएं।' }
    : language === 'hinglish'
    ? { title: '*Shipment Status Update*', courier: 'Courier', status: 'Status',
        location: 'Current Location', expected: 'Expected Delivery',
        deliveredOn: 'Delivered On', expectedUnknown: 'Will be updated soon',
        help: 'Aur koi help chahiye to please batayein.' }
    : { title: '*Shipment Status Update*', courier: 'Courier', status: 'Status',
        location: 'Current Location', expected: 'Expected Delivery',
        deliveredOn: 'Delivered On', expectedUnknown: 'Will be updated soon',
        help: 'Please let me know if you need any further help.' };
  const blocks = list.map(f => {
    const delivered = isDeliveredFact(f);
    const deliveredOn = delivered ? formatDeliveredOn(deliveredOnValue(f)) : '';
    return [
      `AWB: ${f.awb}`,
      f.courier ? `${labels.courier}: ${f.courier}` : '',
      `${labels.status}: ${humanizeStatus(f.status) || (delivered ? 'Delivered' :
        (language === 'hindi' ? 'जांच जारी है' : 'Checking'))}`,
      // Delivered shipments never show current location/expected delivery.
      delivered && deliveredOn ? `${labels.deliveredOn}: ${deliveredOn}` : '',
      !delivered && f.location ? `${labels.location}: ${humanizeLocation(f.location)}` : '',
      !delivered ? `${labels.expected}: ${f.expectedDate ?
        formatExpectedDate(f.expectedDate) : labels.expectedUnknown}` : '',
    ].filter(Boolean).join('\n');
  });
  return `${labels.title}\n\n${blocks.join('\n\n')}` +
    (includeHelp ? `\n\n${labels.help}` : '');
}

const GREETING_PREFIX_RE = /^\s*(?:hello|hi+|hey|namaste|namaskar|good\s+(?:morning|afternoon|evening)|नमस्ते)(?:\s*,?\s*(?:thank you for contacting FR U Logistics|FR U Logistics se contact karne ke liye thank you|FR U Logistics से संपर्क करने के लिए धन्यवाद))?\s*[.!]?\s*/i;
export function formatWhatsAppReply(text = '', { language = 'english', greetingMode = 'none', facts = [] } = {}) {
  let s = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!s) return '';
  // Markdown -> WhatsApp formatting; never send tables/pipes.
  s = s.replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm, '');
  const lines = [];
  for (const rawLine of s.split('\n')) {
    let line = rawLine.trim();
    if (!line) { lines.push(''); continue; }
    if (line.includes('|')) {
      // "AWB x | Courier: y | Status: z" -> one labelled fact per line.
      for (const part of line.split('|').map(x => x.trim()).filter(Boolean)) {
        const m = part.match(/^AWB\s+([A-Z0-9-]+)$/i);
        lines.push(m ? `AWB: ${m[1]}` : part);
      }
      continue;
    }
    line = line.replace(/^[-*]\s+/, '• ');
    lines.push(line);
  }
  s = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // Remove sign-offs; Siya speaks on point.
  s = s.replace(/\n?\s*[-–—]\s*(?:FR U Logistics|Siya AI)\s*$/i, '')
    .replace(/\s*[-–—]\s*(?:FR U Logistics|Siya AI)\s*$/i, '').trim();
  // Humanize obvious status/location shouting inside custom replies too.
  s = s.replace(/\bInTransit\b/g, 'In Transit')
    .replace(/\bOutForDelivery\b/g, 'Out for Delivery')
    .replace(/^(Status|स्टेटस):\s*(.+)$/gim, (_, k, v) => `${k}: ${humanizeStatus(v)}`)
    .replace(/^(Location|Current Location|वर्तमान स्थान):\s*(.+)$/gim,
      (_, k, v) => `${k === 'Location' ? 'Current Location' : k}: ${humanizeLocation(v)}`);

  // Deterministically enforce delivered vs not-delivered status facts in
  // labelled status blocks, even when Claude wrote the surrounding reply.
  if (Array.isArray(facts) && facts.length) {
    const byAwb = new Map(facts.map(f => [normalizeAwb(f.awb), f]));
    const sourceLines = s.split('\n');
    const out = [];
    let currentFact = null;
    const flushMissing = () => {
      if (!currentFact) return;
      const delivered = isDeliveredFact(currentFact);
      const block = out.slice(currentFact._blockStart);
      const has = (re) => block.some(line => re.test(line));
      const additions = [];
      if (delivered) {
        const deliveredOn = formatDeliveredOn(deliveredOnValue(currentFact));
        if (deliveredOn && !has(/^(Delivered On|Delivery Date|डिलीवरी तिथि):/i)) {
          additions.push(`${language === 'hindi' ? 'डिलीवरी तिथि' : 'Delivered On'}: ${deliveredOn}`);
        }
      } else {
        if (currentFact.location && !has(/^(Current Location|Location|वर्तमान स्थान):/i)) {
          additions.push(`${language === 'hindi' ? 'वर्तमान स्थान' : 'Current Location'}: ${humanizeLocation(currentFact.location)}`);
        }
        if (!has(/^(Expected Delivery|अपेक्षित डिलीवरी):/i)) {
          additions.push(`${language === 'hindi' ? 'अपेक्षित डिलीवरी' : 'Expected Delivery'}: ${currentFact.expectedDate ? formatExpectedDate(currentFact.expectedDate) : (language === 'hindi' ? 'जल्द अपडेट किया जाएगा' : 'Will be updated soon')}`);
        }
      }
      if (additions.length) {
        // Insert before trailing blank lines of the block.
        let at = out.length;
        while (at > currentFact._blockStart && out[at - 1] === '') at--;
        out.splice(at, 0, ...additions);
      }
      delete currentFact._blockStart;
      currentFact = null;
    };
    for (const line of sourceLines) {
      const awbMatch = line.match(/^AWB:\s*([A-Z0-9-]+)\s*$/i);
      if (awbMatch) {
        flushMissing();
        out.push(line);
        const fact = byAwb.get(normalizeAwb(awbMatch[1]));
        currentFact = fact ? { ...fact, _blockStart: out.length - 1 } : null;
        continue;
      }
      if (currentFact && isDeliveredFact(currentFact) &&
          /^(Current Location|Location|Expected Delivery|वर्तमान स्थान|अपेक्षित डिलीवरी):/i.test(line)) {
        continue;
      }
      // A new heading ends the current AWB block.
      if (currentFact && /^\*[^*]+\*$/.test(line) && !/Shipment Status|शिपमेंट स्टेटस/i.test(line)) {
        flushMissing();
      }
      out.push(line);
    }
    flushMissing();
    s = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // Greeting policy: full once/day, brief only when customer greeted, else none.
  const hadGreeting = GREETING_PREFIX_RE.test(s);
  s = s.replace(GREETING_PREFIX_RE, '').trim();
  // If greeting was its own paragraph, the remainder starts cleanly. If the
  // whole reply was only a greeting, keep a useful ask line.
  if (!s) s = fallbackText(language, greetingMode === 'full' ? 'greeting' : 'briefGreeting')
    .replace(GREETING_PREFIX_RE, '').trim();
  const packLang = L[language] ? language : 'english';
  if (greetingMode === 'full') {
    // Avoid duplicating the full greeting when fallback already contains it
    // in the body after the first line.
    if (!s.toLowerCase().includes('thank you for contacting fr u logistics') &&
        !s.includes('धन्यवाद')) {
      s = `${FULL_GREETING[packLang]}\n\n${s}`;
    } else if (!hadGreeting) {
      s = `${FULL_GREETING[packLang]}\n\n${s}`;
    } else {
      s = `${FULL_GREETING[packLang]}\n\n${s}`;
    }
  } else if (greetingMode === 'brief') {
    s = `${BRIEF_GREETING[packLang]}\n\n${s}`;
  }
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

const PROMISE_RE = /\b(will be delivered today|delivery today guaranteed|guarantee|refund (done|processed|will)|reattempt (done|arranged)|address (changed|updated) successfully|pickup (done|arranged) successfully)\b/i;
const TICKET_CLAIM_RE = /\b(ticket|complaint|request|shikayat)\b[^.\n]{0,60}\b(raised|created|forwarded|noted|registered|darj|bhej|forward kar|raise kar)\b|\b(raised|created|forwarded|registered)\b[^.\n]{0,40}\b(ticket|complaint|request)\b|टिकट[^।\n]{0,40}(बना|दर्ज|भेज)|शिकायत[^।\n]{0,40}(दर्ज|भेज)/i;
export function validateAiReply(reply, { authorizedFacts = [], forbiddenNames = [], allowStatus = false, forbidAskAwb = false, previousReply = '', allowRepeat = false, action = '', gateChecks = [] } = {}) {
  const text = String(reply || '').trim();
  if (!text || text.length > 1600) return { ok: false, reason: 'empty_or_too_long' };
  if (isGenericAcknowledgementOnly(text)) return { ok: false, reason: 'generic_acknowledgement_only' };
  if (isShorthandStatusOnly(text)) return { ok: false, reason: 'shorthand_status_only' };
  if (!allowRepeat && previousReply &&
      normalizeReplyForComparison(text) === normalizeReplyForComparison(previousReply)) {
    return { ok: false, reason: 'repeated_reply' };
  }
  if (PROMISE_RE.test(text)) return { ok: false, reason: 'false_promise' };
  if (action === 'outside_scope_redirect' && !/FR U|shipment|support quer/i.test(text)) {
    return { ok: false, reason: 'outside_scope_answer' };
  }
  if (action === 'capability_answer' && !/(shipment|delivery|pickup|complaint|support)/i.test(text)) {
    return { ok: false, reason: 'capability_answer_missing' };
  }
  if (action === 'personal_redirect' &&
      /\b(i am|i'm|main)\s+(suraj|human|a person|insaan)\b|\bi feel\b|mujhe bura laga/i.test(text)) {
    return { ok: false, reason: 'personal_identity_claim' };
  }
  if (forbidAskAwb && /\b(share|send|give|provide|bata|batayein|share kijiye)\b[^.\n]{0,60}\b(awb|tracking number)\b|\*awb (needed|chahiye)\*/i.test(text)) {
    return { ok: false, reason: 'premature_awb_request' };
  }
  for (const name of forbiddenNames.filter(Boolean)) {
    if (normalizeClientName(text).includes(normalizeClientName(name)) &&
        normalizeClientName(name).length >= 4) return { ok: false, reason: 'forbidden_client_name' };
  }
  if (!allowStatus && /\b(status is|current status|out for delivery|delivered on|expected delivery|in transit at|reached .* hub)\b/i.test(text)) {
    return { ok: false, reason: 'unauthorized_status_claim' };
  }
  // Complaint-gate meanings are code-decided; Claude wording must keep
  // them. A blocked AWB must never sound like a complaint ticket exists,
  // a mismatch must name the tagged client(s) it does not belong to, an
  // untagged complaint must ask the company name, and a forwarded AWB
  // must say the team has it / an update is coming.
  for (const check of gateChecks || []) {
    const awb = normalizeAwb(check.awb);
    if (awb && !normalizeAwb(text).includes(awb)) {
      return { ok: false, reason: 'gate_awb_missing' };
    }
    if (check.gate === 'mismatch_blocked') {
      const names = nonMasterClientTags(check.clientTags || []);
      if (!names.some(n => normalizeClientName(text).includes(normalizeClientName(n)))) {
        return { ok: false, reason: 'gate_mismatch_tag_missing' };
      }
      if (!/(does not belong|doesn't belong|not belong|nahi hai|nahin hai|ka nahi|ki nahi|नहीं है|का नहीं|की नहीं|can't raise|cannot raise|can not raise|raise nahi|दर्ज नहीं)/i.test(text)) {
        return { ok: false, reason: 'gate_mismatch_meaning_missing' };
      }
      if (TICKET_CLAIM_RE.test(text) && !(gateChecks || []).some(c =>
          c.gate === 'eligible' || String(c.gate || '').endsWith('_forwarded'))) {
        return { ok: false, reason: 'gate_blocked_ticket_claim' };
      }
    }
    if (check.gate === 'untagged_blocked') {
      if (!/(company name|company ka naam|कंपनी का नाम)/i.test(text)) {
        return { ok: false, reason: 'gate_untagged_company_missing' };
      }
      if (TICKET_CLAIM_RE.test(text) && !(gateChecks || []).some(c =>
          c.gate === 'eligible' || String(c.gate || '').endsWith('_forwarded'))) {
        return { ok: false, reason: 'gate_blocked_ticket_claim' };
      }
    }
    if (check.gate === 'eligible' || String(check.gate || '').endsWith('_forwarded')) {
      if (!/(forwarded|forward kar|team ko|our team|टीम को|update you soon|jald update|जल्द)/i.test(text)) {
        return { ok: false, reason: 'gate_forwarded_meaning_missing' };
      }
    }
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
function aggregate(rows, keyFn, labelFn, extraFn = null) {
  const map = new Map();
  for (const r of rows) {
    const key = keyFn(r);
    const cur = map.get(key) || { key, label: labelFn(r), calls: 0, inputTokens: 0,
      outputTokens: 0, totalTokens: 0, estimatedCost: 0, phones: new Set(),
      tickets: new Set(), allTags: new Set() };
    cur.calls++; cur.inputTokens += Number(r.inputTokens || 0);
    cur.outputTokens += Number(r.outputTokens || 0);
    cur.totalTokens += Number(r.totalTokens || ((r.inputTokens || 0) + (r.outputTokens || 0)));
    cur.estimatedCost += Number(r.estimatedCost || 0);
    if (r.phone) cur.phones.add(r.phone);
    if (r.ticketId) cur.tickets.add(r.ticketId);
    for (const t of clientTagsFromRecord(r)) cur.allTags.add(t);
    if (extraFn) Object.assign(cur, extraFn(r, cur));
    map.set(key, cur);
  }
  return [...map.values()].map(x => ({ ...x, phones: undefined, tickets: undefined,
    clientTags: [...x.allTags], allTags: undefined,
    conversations: x.phones.size, ticketCount: x.tickets.size,
    avgTokensPerConversation: x.phones.size ? Math.round(x.totalTokens / x.phones.size) : x.totalTokens,
    estimatedCost: Math.round(x.estimatedCost * 10000) / 10000 }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}
export function aggregateAiUsage(rows = [], { now = Date.now(), period = '30d' } = {}) {
  const start = periodStart(period, now);
  const filtered = (rows || []).filter(r => new Date(r.at || 0).getTime() >= start);
  // byClient is the additive panel view: each call counts once, under its
  // PRIMARY tag (first non-Master tag, else Master Access, else untagged),
  // so byClient rows sum exactly to totals — multi-tag chats never double
  // count. byClientAllTags gives every tag full credit for the same call
  // and is explicitly non-additive; never sum it into totals.
  const byClient = aggregate(filtered,
    r => normalizeClientName(primaryClientTag(clientTagsFromRecord(r))) || '__untagged__',
    r => primaryClientTag(clientTagsFromRecord(r)) || 'Untagged / Walk-in',
    () => ({ tagBasis: 'primary-tag', additive: true }));
  const expanded = [];
  for (const r of filtered) {
    const tags = clientTagsFromRecord(r);
    if (!tags.length) expanded.push({ ...r, _allTag: '' });
    else for (const tag of tags) expanded.push({ ...r, _allTag: tag });
  }
  const byClientAllTags = aggregate(expanded,
    r => normalizeClientName(r._allTag) || '__untagged__',
    r => `${r._allTag || 'Untagged / Walk-in'} (all-tags, non-additive)`,
    () => ({ tagBasis: 'all-tags', additive: false }));
  const byPhone = aggregate(filtered, r => r.phone || '__unknown__',
    r => `${clientTagsFromRecord(r).join(' + ') || 'Untagged / Walk-in'} · ${r.phone || 'unknown'}`);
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
  return { period, totals, byClient, byClientAllTags, byPhone, byTicket,
    clientTagBasis: 'primary-tag (additive; byClientAllTags is non-additive)',
    topClients: clientTotals.slice(0, 10),
    bottomClients: [...clientTotals].reverse().slice(0, 10) };
}
export function estimateTokenCost(inputTokens, outputTokens, env = process.env) {
  const inPrice = Number(env.AI_INPUT_TOKEN_PRICE_PER_1M);
  const outPrice = Number(env.AI_OUTPUT_TOKEN_PRICE_PER_1M);
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice) || inPrice < 0 || outPrice < 0) return null;
  return Math.round(((inputTokens * inPrice + outputTokens * outPrice) / 1e6) * 10000) / 10000;
}
