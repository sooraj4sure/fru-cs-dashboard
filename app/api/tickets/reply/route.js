import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { canSeeTicket } from '@/lib/tickets';
import { ticketVisible } from '@/lib/features';
import { sendMail, smtpConfigured } from '@/lib/mailer';
import { sendWhatsAppText } from '@/lib/whatsapp';
import { recordConversationMessage } from '@/lib/conversations';
import { outgoingSenderLabel } from '@/lib/sender-label';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const { id, message, kind } = await req.json().catch(() => ({}));
  const ticket = await get('tickets', id);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket) || ticket.ignoredAt) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  let mode = 'manual';
  if (ticket.channel === 'WhatsApp' && !(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)) {
    return NextResponse.json({ ok: false, error: 'Meta WhatsApp sending env missing in production: WHATSAPP_ACCESS_TOKEN and/or WHATSAPP_PHONE_NUMBER_ID. Add both in Vercel Production env and redeploy.' }, { status: 503 });
  }
  let outgoingMessageId = '';
  if (ticket.channel === 'WhatsApp' && process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
    try {
      const sent = await sendWhatsAppText({ to: ticket.phone, message });
      mode = sent.mode;
      outgoingMessageId = sent.outgoingMessageId;
    } catch (e) { return NextResponse.json({ ok: false, error: 'WhatsApp direct send failed: ' + e.message }, { status: 502 }); }
  } else if (ticket.channel === 'WhatsApp' && process.env.CHATOMATIC_SEND_WEBHOOK) {
    try {
      const res = await fetch(process.env.CHATOMATIC_SEND_WEBHOOK, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(process.env.CHATOMATIC_SEND_SECRET ? { 'x-webhook-secret': process.env.CHATOMATIC_SEND_SECRET } : {}) },
        body: JSON.stringify({ ticketId: id, to: ticket.phone, message, awb: ticket.awb,
          category: ticket.category, serviceType: ticket.serviceType || 'C2C', client: ticket.client }) });
      if (!res.ok) throw new Error('Chatomatic send webhook ' + res.status);
      mode = 'chatomatic-whatsapp-sent';
      const data = await res.json().catch(() => null);
      outgoingMessageId = String(data?.messages?.[0]?.id || data?.messageId || data?.message_id ||
        data?.wamid || data?.id || data?.data?.messages?.[0]?.id || data?.data?.id || '');
    } catch (e) { return NextResponse.json({ ok: false, error: 'WhatsApp direct send failed: ' + e.message }, { status: 502 }); }
  }
  if (ticket.channel === 'Email' && smtpConfigured()) {
    try {
      await sendMail({ to: ticket.email,
        subject: 'Re: ' + (String(ticket.subject || '').replace(/^(\s*subject\s*:\s*)+/i, '').trim() || 'FR U Logistics support ' + ticket.awb),
        text: message });
      mode = 'zoho-smtp-sent';
    } catch (e) { return NextResponse.json({ ok: false, error: 'Email send failed: ' + e.message }, { status: 502 }); }
  } else if (ticket.channel === 'Email' && process.env.N8N_EMAIL_SEND_WEBHOOK) {
    try {
      const res = await fetch(process.env.N8N_EMAIL_SEND_WEBHOOK, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(process.env.EMAIL_WEBHOOK_SECRET ? { 'x-webhook-secret': process.env.EMAIL_WEBHOOK_SECRET } : {}) },
        body: JSON.stringify({ ticketId: id, to: ticket.email, subject: 'Re: ' + (String(ticket.subject || '').replace(/^(\s*subject\s*:\s*)+/i, '').trim() || 'FR U Logistics support ' + ticket.awb),
          message, threadId: ticket.threadId || '', awb: ticket.awb }) });
      if (!res.ok) throw new Error('n8n ' + res.status);
      mode = 'n8n-email-sent';
    } catch (e) { return NextResponse.json({ ok: false, error: 'n8n email send failed: ' + e.message }, { status: 502 }); }
  }
  const now = new Date().toISOString();
  const isAskAwb = kind === 'ask_awb';
  const ticketAwbs = [...new Set([ticket.awb, ...(ticket.awbs || [])].filter(a => a && a !== 'AWB pending'))];
  const agentEntry = { from: 'agent', agentName: user.name || 'Agent', senderName: user.name || 'Agent', senderLabel: outgoingSenderLabel({ direction:'out', source:'agent', agentName:user.name }), text: message, at: now, messageId: outgoingMessageId || '', ticketId: id, awb: ticketAwbs[0] || '', awbs: ticketAwbs, deliveryStatus: outgoingMessageId ? 'sent' : '' };
  const updated = await update('tickets', id, { status: isAskAwb ? ticket.status : 'Sent', sentMessage: message, updatedAt: now,
    messages: [...(ticket.messages || []), agentEntry],
    conversationLog: [...(ticket.conversationLog || ticket.messages || []), agentEntry],
    ...(['chatomatic-whatsapp-sent','meta-whatsapp-sent'].includes(mode) ? { deliveryStatus: 'sent', deliveryStatusAt: now, deliveryError: '',
      ...(outgoingMessageId ? { outgoingMessageId } : {}) } : {}),
    history: [...(ticket.history||[]), { at: now, actor: user.email, action: isAskAwb ? 'ask-awb-sent' : 'reply-sent', details: mode + ': ' + String(message).slice(0,120) }] });
  if (ticket.channel === 'WhatsApp' && ['meta-whatsapp-sent','chatomatic-whatsapp-sent'].includes(mode)) {
    try { await recordConversationMessage({ phone: ticket.phone, name: ticket.client,
      direction: 'out', text: message, at: now, messageId: outgoingMessageId || '',
      status: 'sent', ticketId: id, awbs: ticketAwbs, source: kind === 'ask_awb' ? 'ask_awb' : 'agent',
      agentName: user.name || 'Agent', senderName: user.name || 'Agent', countUnread: false });
    // Manual ticket replies do not pause Siya AI; both human and AI can
    // send unless a user explicitly clicks Pause AI / Take over.
  } catch {}
  }
  await addAudit(user, kind === 'ask_awb' ? 'ask-awb-sent' : 'reply-sent', id,
    `Agent: ${user.name || 'Agent'} (${user.email || 'unknown'}) · ${mode}: ${String(message).slice(0, 120)}`);
  return NextResponse.json({ ok: true, mode, ticket: updated });
}
