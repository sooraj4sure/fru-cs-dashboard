// Outgoing WhatsApp sender identification, shared by Conversations and
// the ticket conversation log. Dashboard sends are labelled Siya AI,
// Auto reply, or simply Agent (Millie correction 2026-12-31: do NOT show
// the agent's name on messages; the acting user stays in internal audit).
export function outgoingSenderLabel(message = {}) {
  if (message.direction === 'in') return '';
  const stored = String(message.senderLabel || '').trim();
  if (stored) return /^agent\b/i.test(stored) ? 'Agent' : stored;
  const source = String(message.source || message.from || '').trim().toLowerCase();
  if (['ai', 'siya-ai', 'siya'].includes(source)) return 'Siya AI';
  if (['auto', 'system-auto', 'auto-reply', 'auto_reply'].includes(source)) {
    return 'Auto reply';
  }
  if (['agent', 'support', 'team', 'staff', 'ask_awb', 'ask-awb'].includes(source) ||
      message.agentName || message.senderName || message.byName ||
      message.direction === 'out') {
    return 'Agent';
  }
  return '';
}

export function senderKind(message = {}) {
  const source = String(message.source || message.from || '').trim().toLowerCase();
  if (['ai', 'siya-ai', 'siya'].includes(source)) return 'ai';
  if (['auto', 'system-auto', 'auto-reply', 'auto_reply'].includes(source)) return 'auto';
  return 'agent';
}
