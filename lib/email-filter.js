// Strict email-ticket filter approved by Millie:
// "1 AWB ticket, zyada AWB no ticket".
//
// Only a mail containing exactly one unique FR U AWB becomes a ticket:
//   36...        = Delhivery
//   15...        = Xpressbees (accounts 1/2)
//   D1.../X1...  = DTDC (letter D/X, then digit 1, then more digits;
//                  examples D1023659017, X1005391104)
//   9-digit near LR context words (LR, L.R., lr number, bulk)
//                = Delhivery B2B bulk LR (example LR 323444260). A bare
//                  9-digit number with no LR context is NOT counted, so
//                  order/invoice numbers do not become tickets.
// Zero AWBs, or two or more different AWBs (the usual info/status mail
// listing many shipments), creates no ticket. A mail mixing e.g. one
// Delhivery AWB and one DTDC AWB also counts as multiple.
//
// Xpressbees B2B AWBs are deliberately NOT counted here (Millie's rule):
// they are long numeric numbers and phone numbers also start with 91/95,
// so counting 91/95 or other long numeric strings would turn every mail
// containing a phone number into a ticket. B2B orders are tracked from
// AWB Master (vendor/type hint or 11/15-digit length), not from mail.
//
// Numeric AWB shape: 11-18 digits in total. This aligns with the existing
// long numeric AWB extraction (11-15 digits) while allowing longer courier
// numbers, and deliberately excludes 10-digit phone-like numbers and
// 6-digit pincodes. Digit boundaries on both sides mean a 15/36 sequence
// buried inside a longer digit string (order/reference number) is not
// counted as an AWB.
//
// DTDC shape is deliberately narrow: only D1 or X1 followed by 6-12 more
// digits (7-13 digits total), with non-alphanumeric boundaries, so
// order/invoice references like ABC1234567 or D2345678901 do not become
// tickets. The same AWB in different case (subject vs body) counts once.
export const EMAIL_AWB_MIN_LENGTH = 11;
export const EMAIL_AWB_MAX_LENGTH = 18;

const LR_CONTEXT_RE = /\b(l\.?r\.?|bulk)\b/i;

export function extractUniqueEmailAwbs(...parts) {
  const text = parts.filter(Boolean).join('\n');
  const numeric = text.match(/(?<!\d)(?:15|36)\d{9,16}(?!\d)/g) || [];
  const dtdc = (text.match(/(?<![A-Za-z0-9])[DX]1\d{6,12}(?![0-9A-Za-z])/gi) || [])
    .map((v) => v.toUpperCase());
  // Delhivery B2B LR: exactly 9 digits, counted ONLY with LR context words
  // nearby (within ~40 chars either side, e.g. "LR 323444260",
  // "lr number: 323444260", "bulk shipment 323444260 delayed").
  const lr = [];
  for (const m of text.matchAll(/(?<!\d)\d{9}(?!\d)/g)) {
    const start = Math.max(0, m.index - 40);
    const context = text.slice(start, m.index) + ' ' + text.slice(m.index + 9, m.index + 49);
    if (LR_CONTEXT_RE.test(context)) lr.push(m[0]);
  }
  return [...new Set([...numeric, ...dtdc, ...lr])];
}

export function courierForAwb(awb) {
  const value = String(awb || '').trim().toUpperCase();
  if (value.startsWith('36')) return 'Delhivery';
  if (value.startsWith('15')) return 'Xpressbees';
  if (/^[DX]1\d{6,12}$/.test(value)) return 'DTDC';
  if (/^\d{9}$/.test(value)) return 'Delhivery'; // B2B bulk LR
  return '';
}

export function emailSingleAwbFilterEnabled(env = process.env) {
  const value = String(env.EMAIL_REQUIRE_SINGLE_AWB ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(value);
}

export function evaluateEmailAwbFilter(subject, body) {
  const awbs = extractUniqueEmailAwbs(subject, body);
  if (awbs.length === 1) {
    return { accepted: true, awb: awbs[0], awbs, awbCount: 1, partner: courierForAwb(awbs[0]) };
  }
  return {
    accepted: false,
    awb: '',
    awbs,
    awbCount: awbs.length,
    reason: awbs.length === 0 ? 'no_awb' : 'multiple_awbs',
    partner: '',
  };
}
