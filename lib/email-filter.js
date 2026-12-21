// Strict email-ticket filter approved by Millie:
// "1 AWB ticket, zyada AWB no ticket".
//
// Only a mail containing exactly one unique FR U AWB becomes a ticket:
//   36... = Delhivery
//   15... = Xpressbees
// Zero AWBs, or two or more different AWBs (the usual info/status mail
// listing many shipments), creates no ticket.
//
// AWB shape: 11-18 digits in total. This aligns with the existing long
// numeric AWB extraction (11-15 digits) while allowing longer courier
// numbers, and deliberately excludes 10-digit phone-like numbers and
// 6-digit pincodes. Digit boundaries on both sides mean a 15/36 sequence
// buried inside a longer digit string (order/reference number) is not
// counted as an AWB.
export const EMAIL_AWB_MIN_LENGTH = 11;
export const EMAIL_AWB_MAX_LENGTH = 18;

export function extractUniqueEmailAwbs(...parts) {
  const text = parts.filter(Boolean).join('\n');
  const matches = text.match(/(?<!\d)(?:15|36)\d{9,16}(?!\d)/g) || [];
  return [...new Set(matches)];
}

export function courierForAwb(awb) {
  const value = String(awb || '');
  if (value.startsWith('36')) return 'Delhivery';
  if (value.startsWith('15')) return 'Xpressbees';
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
