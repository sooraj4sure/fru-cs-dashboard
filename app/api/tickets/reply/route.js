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
import { isProactiveTicket } from '@/lib/ticket-sections';
import { canReplyOrClose, replyOutcomeStatus } from '@/lib/ticket-lifecycle';

// Manual ticket reply lifecycle:
// - Reply only: send, then non-proactive ticket moves to Sent with full
//   logs (proactive stays in Proactive queue).
// - Reply and Close (closeAfterReply): send first; close only on send
//   success. A send failure returns an error and the ticket is untouched
//   (not closed, no log entry claiming a reply was sent).
// - The reply is appended to the ticket conversation log; WhatsApp also
//   to WhatsApp Conversations history; email replies are logged on the
//   ticket. Audit and delivery ticks are preserved.
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!canReplyOrClose(user)) {
    return NextResponse.json({ ok: false,
      error: 'Reply and Close are available to Agent, Manager and Admin ticket viewers.' },
      { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const { id, kind } = body;
  const message = String(body.message || '').trim();
  const closeAfterReply = Boolean(body.closeAfterReply || body.close === true ||
    body.action === 'reply_and_close');
  if (!message) return NextResponse.json({ ok: false, error: 'Reply message is required' }, { status: 400 });
  if (kind === 'ask_awb' && closeAfterReply) {
    return NextResponse.json({ ok: false, error: 'Ask-AWB cannot close the ticket. Send a substantive reply first.' }, { status: 400 });
  }
  const ticket = await get('tickets', id);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket) || ticket.ignoredAt) {
    return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  }
  if (ticket.deletedAt) {
    return NextResponse.json({ ok: false, error: 'Deleted ticket cannot be replied to. Restore it from Trash first.' }, { status: 400 });
  }
  const proactive = isProactiveTicket(ticket);
  const subject = 'Re: ' + (String(ticket.subject || '')
    .replace(/^(\s*subject\s*:\s*)+/i, '').trim() ||
    'FR U Logistics support ' + ticket.awb);
  let mode = 'manual';
  let outgoingMessageId = '';
  let actuallySent = false;

  if (ticket.channel === 'WhatsApp') {
    if (!(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)) {
      return NextResponse.json({ ok: false, error: 'Meta WhatsApp sending env missing in production: WHATSAPP_ACCESS_TOKEN and/or WHATSAPP_PHONE_NUMBER_ID. Add both in Vercel Production env and redeploy.' }, { status: 503 });
    }
    if (!ticket.phone) {
      return NextResponse.json({ ok: false, error: 'WhatsApp recipient phone is missing on this ticket. Ticket was not closed.' }, { status: 400 });
    }
    try {
      const sent = await sendWhatsAppText({ to: ticket.phone, message });
      mode = sent.mode;
      outgoingMessageId = sent.outgoingMessageId;
      actuallySent = true;
    } catch (e) {
      return NextResponse.json({ ok: false, error: 'WhatsApp direct send failed: ' + e.message + (closeAfterReply ? ' Ticket was not closed.' : '') }, { status: 502 });
    }
  } else if (ticket.channel === 'Email' || ticket.email) {
    // Email tickets (and booking/proactive tickets with a recipient email
    // address) send by email when a sender is configured.
    if (!ticket.email) {
      if (closeAfterReply) {
        return NextResponse.json({ ok: false, error: 'Recipient email address is missing on this ticket. Ticket was not closed.' }, { status: 400 });
      }
      mode = 'manual';
    } else if (smtpConfigured()) {
      try {
        await sendMail({ to: ticket.email, subject, text: message });
        mode = 'zoho-smtp-sent';
        actuallySent = true;
      } catch (e) {
        return NextResponse.json({ ok: false, error: 'Email send failed: ' + e.message + (closeAfterReply ? ' Ticket was not closed.' : '') }, { status: 502 });
      }
    } else if (process.env.N8N_EMAIL_SEND_WEBHOOK) {
      try {
        const res = await fetch(process.env.N8N_EMAIL_SEND_WEBHOOK, { method: 'POST',
          headers: { 'content-type': 'application/json', ...(process.env.EMAIL_WEBHOOK_SECRET ? { 'x-webhook-secret': process.env.EMAIL_WEBHOOK_SECRET } : {}) },
          body: JSON.stringify({ ticketId: id, to: ticket.email, subject,
            message, threadId: ticket.threadId || '', awb: ticket.awb }) });
        if (!res.ok) throw new Error('n8n ' + res.status);
        mode = 'n8n-email-sent';
        actuallySent = true;
      } catch (e) {
        return NextResponse.json({ ok: false, error: 'n8n email send failed: ' + e.message + (closeAfterReply ? ' Ticket was not closed.' : '') }, { status: 502 });
      }
    } else if (ticket.channel === 'Email' && closeAfterReply) {
      // No configured email sender: the reply would only open prefilled
      // in a mail app, so send success cannot be confirmed here.
      return NextResponse.json({ ok: false, error: 'Email sender is not configured, so the reply cannot be sent from the dashboard. Ticket was not closed. Use Reply to open the mail app, send it, then Close ticket.' }, { status: 503 });
    } else {
      mode = 'manual';
    }
  }
  // Booking-form / proactive tickets without a configured send route:
  // the reply is recorded in the ticket log as a manual reply (agent
  // contacts the customer by phone/email outside the dashboard).

  const now = new Date().toISOString();
  const isAskAwb = kind === 'ask_awb';
  const status = replyOutcomeStatus(ticket, { closeAfterReply, kind });
  const ticketAwbs = [...new Set([ticket.awb, ...(ticket.awbs || [])]
    .filter(a => a && a !== 'AWB pending'))];
  const agentEntry = { from: 'agent',
    source: isAskAwb ? 'ask_awb' : 'agent',
    kind: isAskAwb ? 'ask_awb' : 'reply',
    channel: ticket.channel || '',
    to: ticket.channel === 'WhatsApp' ? (ticket.phone || '') : (ticket.email || ticket.phone || ''),
    agentName: user.name || 'Agent', senderName: user.name || 'Agent',
    senderLabel: outgoingSenderLabel({ direction: 'out', source: 'agent', agentName: user.name }),
    text: message, at: now, messageId: outgoingMessageId || '', ticketId: id,
    awb: ticketAwbs[0] || '', awbs: ticketAwbs,
    deliveryStatus: outgoingMessageId ? 'sent' : (actuallySent && ticket.channel === 'WhatsApp' ? 'sent' : '') };
  const history = [...(ticket.history || []),
    { at: now, actor: user.email,
      action: isAskAwb ? 'ask-awb-sent' : closeAfterReply ? 'reply-and-close' : 'reply-sent',
      details: mode + ': ' + message.slice(0, 120) }];
  if (closeAfterReply && !isAskAwb) {
    history.push({ at: now, actor: user.email, action: 'ticket-closed',
      details: 'Closed after reply by ' + (user.name || user.email) });
  }
  const updated = await update('tickets', id, {
    status,
    sentMessage: message,
    ...(!isAskAwb ? { sentAt: now, sentBy: user.id } : {}),
    ...(status === 'Closed'
      ? { closedAt: now, completedBy: user.id, closedBy: user.id }
      : status === 'Sent' ? { closedAt: '', completedBy: '', closedBy: '' } : {}),
    updatedAt: now,
    messages: [...(ticket.messages || []), agentEntry],
    conversationLog: [...(ticket.conversationLog || ticket.messages || []), agentEntry],
    ...(mode === 'meta-whatsapp-sent'
      ? { deliveryStatus: 'sent', deliveryStatusAt: now, deliveryError: '',
          ...(outgoingMessageId ? { outgoingMessageId } : {}) }
      : {}),
    history });
  if (ticket.channel === 'WhatsApp' && mode === 'meta-whatsapp-sent') {
    try { await recordConversationMessage({ phone: ticket.phone, name: ticket.client,
      direction: 'out', text: message, at: now, messageId: outgoingMessageId || '',
      status: 'sent', ticketId: id, awbs: ticketAwbs,
      source: isAskAwb ? 'ask_awb' : 'agent',
      agentName: user.name || 'Agent', senderName: user.name || 'Agent', countUnread: false });
    // Manual ticket replies do not pause Siya AI; both human and AI can
    // send unless a user explicitly clicks Pause AI / Take over.
    } catch {}
  }
  await addAudit(user,
    isAskAwb ? 'ask-awb-sent' : closeAfterReply ? 'reply-and-close' : 'reply-sent', id,
    `Agent: ${user.name || 'Agent'} (${user.email || 'unknown'}) · ${mode}: ${message.slice(0, 120)}`);
  return NextResponse.json({ ok: true, mode, ticket: updated,
    closed: status === 'Closed', proactive });
}
