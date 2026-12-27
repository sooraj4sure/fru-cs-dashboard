import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { handleIncoming, handleDeliveryStatuses, logWebhookAttempt } from '@/lib/tickets';
import { whatsappEnabled } from '@/lib/features';

// Meta WhatsApp Cloud API webhook.
// Callback URL: https://fru-cs-dashboard.vercel.app/api/webhooks/whatsapp
// Verify token must match WHATSAPP_VERIFY_TOKEN in Vercel env.
export async function GET(req) {
  const url = new URL(req.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  if (mode === 'subscribe' && challenge && token &&
      process.env.WHATSAPP_VERIFY_TOKEN && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return NextResponse.json({ ok: false, error: 'Verification failed' }, { status: 403 });
}

function signatureOk(req, raw) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) return true;
  const sig = req.headers.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  try {
    return sig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch { return false; }
}

export async function POST(req) {
  const raw = await req.text().catch(() => '');
  if (!signatureOk(req, raw)) {
    await logWebhookAttempt({ at: new Date().toISOString(), body: { signature: 'bad' }, result: { ok: false, action: 'bad_signature' } });
    return NextResponse.json({ ok: false, error: 'Bad signature' }, { status: 401 });
  }
  let body = {};
  try { body = JSON.parse(raw); } catch {}
  if (!whatsappEnabled()) {
    const result = { ok: true, ignored: true, action: 'whatsapp_paused' };
    await logWebhookAttempt({ at: new Date().toISOString(), body, result });
    return NextResponse.json(result, { status: 200 });
  }
  const statusResult = await handleDeliveryStatuses(body);
  const hasMessages = (body?.entry || []).some(e => (e?.changes || []).some(c => c?.value?.messages?.length));
  const result = hasMessages ? await handleIncoming(body, 'WhatsApp') : (statusResult || await handleIncoming(body, 'WhatsApp'));
  await logWebhookAttempt({ at: new Date().toISOString(), body, result });
  return NextResponse.json(result, { status: 200 });
}
