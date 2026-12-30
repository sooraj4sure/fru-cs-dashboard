// Pure decision logic for WhatsApp auto greeting / AWB gate.
// No DB or network imports: directly unit-testable.

export function istDateKey(value = Date.now()) {
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  const ms = Number.isFinite(t) ? t : Date.now();
  return new Date(ms + 5.5 * 3600000).toISOString().slice(0, 10);
}

export function whatsappDayId(phone, value = Date.now()) {
  return `${String(phone || '').replace(/\D/g, '')}_${istDateKey(value)}`;
}

export function formatAwbList(awbs = []) {
  const list = [...new Set((awbs || []).map((a) => String(a).trim()).filter(Boolean))];
  if (list.length <= 1) return list[0] || '';
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

export function greetingNotedText(awbs) {
  const list = [...new Set(awbs || [])];
  const label = list.length > 1 ? 'AWBs' : 'AWB';
  return `Hello, thank you for contacting FR U Logistics.\n\n*Request Noted*\n\n${label}: ${formatAwbList(list)}\n\nWe will check and resolve this, and update you soon.`;
}

export function askAwbAutoText() {
  return 'Hello, thank you for contacting FR U Logistics.\n\nPlease share your AWB / tracking number so we can check and assist you.';
}

export function notedText(awbs) {
  return `*Request Noted*\n\nAWB: ${formatAwbList(awbs)}\n\nWe will resolve this as soon as possible and update you.`;
}

// state: existing whatsapp_days row or null. awbs: strict detected AWBs.
// Returns action + auto text. Duplicate message IDs are handled by caller
// before this decision (state.messageIds / ticket messages).
export function decideWhatsAppAutoAck(state, awbs = []) {
  const uniqueAwbs = [...new Set((awbs || []).map((a) => String(a).toUpperCase()))];
  const isFirst = !state?.firstMessageAt;
  if (!uniqueAwbs.length) {
    return {
      isFirst,
      createTicket: false,
      autoKind: isFirst && !state?.askAwbSentAt ? 'ask_awb' : '',
      autoText: isFirst && !state?.askAwbSentAt ? askAwbAutoText() : '',
      newAwbs: [],
    };
  }
  if (isFirst) {
    return {
      isFirst,
      createTicket: true,
      autoKind: 'greeting_noted',
      autoText: greetingNotedText(uniqueAwbs),
      newAwbs: uniqueAwbs,
    };
  }
  const noted = new Set((state.notedAwbs || []).map((a) => String(a).toUpperCase()));
  const newAwbs = uniqueAwbs.filter((a) => !noted.has(a));
  return {
    isFirst,
    createTicket: true,
    autoKind: newAwbs.length ? 'noted' : '',
    autoText: newAwbs.length ? notedText(newAwbs) : '',
    newAwbs,
  };
}
