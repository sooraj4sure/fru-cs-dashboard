import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { canSeeTicket } from '@/lib/tickets';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const { id, message } = await req.json().catch(() => ({}));
  const ticket = await get('tickets', id);
  if (!ticket || !canSeeTicket(user, ticket)) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  let mode = 'manual';
  if (ticket.channel === 'Email' && process.env.N8N_EMAIL_SEND_WEBHOOK) {
    try {
      const res = await fetch(process.env.N8N_EMAIL_SEND_WEBHOOK, { method: 'POST',
        headers: { 'content-type': 'application/json', ...(process.env.EMAIL_WEBHOOK_SECRET ? { 'x-webhook-secret': process.env.EMAIL_WEBHOOK_SECRET } : {}) },
        body: JSON.stringify({ ticketId: id, to: ticket.email, subject: 'Re: ' + (ticket.subject || 'FR U Logistics support ' + ticket.awb),
          message, threadId: ticket.threadId || '', awb: ticket.awb }) });
      if (!res.ok) throw new Error('n8n ' + res.status);
      mode = 'n8n-email-sent';
    } catch (e) { return NextResponse.json({ ok: false, error: 'n8n email send failed: ' + e.message }, { status: 502 }); }
  }
  const now = new Date().toISOString();
  const updated = await update('tickets', id, { status: 'Sent', sentMessage: message, updatedAt: now,
    history: [...(ticket.history||[]), { at: now, actor: user.email, action: 'reply-sent', details: mode + ': ' + String(message).slice(0,120) }] });
  await addAudit(user, 'reply-sent', id, mode);
  return NextResponse.json({ ok: true, mode, ticket: updated });
}
