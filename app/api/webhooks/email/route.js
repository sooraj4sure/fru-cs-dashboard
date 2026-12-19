import { NextResponse } from 'next/server';
import { handleIncoming, logWebhookAttempt } from '@/lib/tickets';

// n8n posts support emails here. Optional shared secret:
// EMAIL_WEBHOOK_SECRET env, n8n sends header x-webhook-secret.
export async function POST(req) {
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  if (secret && req.headers.get('x-webhook-secret') !== secret) {
    return NextResponse.json({ ok: false, error: 'Bad webhook secret' }, { status: 401 });
  }
  let body;
  const raw = await req.text().catch(() => '');
  try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  if (!body || !Object.keys(body).length) return NextResponse.json({ ok: true, ignored: true, action: 'empty_ping' });
  const result = await handleIncoming(body, 'Email');
  console.log('[email-webhook]', JSON.stringify({ keys: Object.keys(body), ok: result.ok, action: result.action, ticketId: result.ticketId, category: result.category, assigneeId: result.assigneeId, storage: result.storage }));
  await logWebhookAttempt({ at: new Date().toISOString(), channel: 'Email', body, result });
  return NextResponse.json(result, { status: 200 });
}
