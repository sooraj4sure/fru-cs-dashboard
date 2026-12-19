import { NextResponse } from 'next/server';
import { handleIncoming, logWebhookAttempt } from '@/lib/tickets';
import { whatsappEnabled } from '@/lib/features';

// Paste this URL in Chatomatic webhook settings:
//   https://YOUR-CRM-DOMAIN/api/webhooks/chatomatic
// If CHATOMATIC_WEBHOOK_SECRET is set in .env.local, Chatomatic must send
// header  x-webhook-secret: <secret>  (or add ?secret=<secret> to the URL).
function secretOk(req) {
  const secret = process.env.CHATOMATIC_WEBHOOK_SECRET;
  if (!secret) return true;
  const url = new URL(req.url);
  return req.headers.get('x-webhook-secret') === secret || url.searchParams.get('secret') === secret;
}

// Chatomatic/Meta-style verification: GET with hub.challenge (or challenge)
// must echo the challenge value back as plain text.
export async function GET(req) {
  const url = new URL(req.url);
  const challenge = url.searchParams.get('hub.challenge') || url.searchParams.get('challenge') || url.searchParams.get('validationToken') || url.searchParams.get('challange') || url.searchParams.get('hub.challange');
  if (challenge) {
    return new NextResponse(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return NextResponse.json({ ok: true, service: 'FR U Support Chatomatic webhook', expects: 'POST JSON with customer phone, name and message text' });
}

export async function POST(req) {
  let body;
  const raw = await req.text().catch(() => '');
  try { body = JSON.parse(raw); } catch {
    // Accept form-encoded verification/message posts too.
    body = Object.fromEntries(new URLSearchParams(raw));
  }
  // Verification challenge sent in POST body: echo it back.
  // Done before secret check: verification requests may be unsigned or
  // may drop the ?secret= query string.
  const challenge = body?.challenge || body?.hub?.challenge || body?.['hub.challenge'] || body?.validationToken || body?.challange || body?.['hub.challange'];
  if (challenge && !body.message && !body.text && !body.body) {
    return NextResponse.json({ challenge, challange: challenge });
  }
  // Mail-only mode (WHATSAPP_ENABLED not "true"): acknowledge so Chatomatic
  // does not retry, but create no ticket. GET challenge above still works.
  if (!whatsappEnabled()) {
    const result = { ok: true, ignored: true, action: 'whatsapp_paused', reason: 'whatsapp_paused' };
    console.log('[chatomatic-webhook] whatsapp_paused - mail-only mode, no ticket created');
    await logWebhookAttempt({ at: new Date().toISOString(), body, result });
    return NextResponse.json(result, { status: 200 });
  }
  if (!secretOk(req)) return NextResponse.json({ ok: false, error: 'Bad webhook secret' }, { status: 401 });
  if (!body || !Object.keys(body).length) {
    return NextResponse.json({ ok: true, ignored: true, action: 'empty_ping' });
  }
  const result = await handleIncoming(body, 'WhatsApp');
  console.log('[chatomatic-webhook]', JSON.stringify({ keys: Object.keys(body || {}), ok: result.ok, action: result.action, error: result.error, ticketId: result.ticketId, awb: result.awb, storage: result.storage }));
  await logWebhookAttempt({ at: new Date().toISOString(), body, result });
  // Always 200 for unknown/test payloads so Chatomatic verification and
  // retries do not fail; only real messages create tickets.
  return NextResponse.json(result, { status: 200 });
}
