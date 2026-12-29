import { NextResponse } from 'next/server';
import { sendEveningMails } from '@/lib/evening-mails';

// 5 PM IST trigger for evening client MIS + courier chasing mails.
// Called by local n8n Workflow 07 (no third Vercel cron - Hobby limit).
// Protected by CRON_SECRET (Bearer or x-cron-secret header). Runs live
// ONLY when evening mails are enabled in AWB Master settings; duplicate
// guard makes repeat calls on the same IST date safe.
async function handle(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ ok: false, error: 'CRON_SECRET is not configured on the dashboard' }, { status: 503 });
  }
  const auth = req.headers.get('authorization') || '';
  const headerSecret = req.headers.get('x-cron-secret') || '';
  if (auth !== 'Bearer ' + secret && headerSecret !== secret) {
    return NextResponse.json({ ok: false, error: 'Unauthorized cron' }, { status: 401 });
  }
  try {
    const result = await sendEveningMails({ mode: 'live', actor: 'cron-evening-mails' });
    return NextResponse.json({ ok: result.ok, ...result }, { status: result.blocked ? 409 : 200 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Evening mails failed: ' + e.message }, { status: 502 });
  }
}

export async function GET(req) { return handle(req); }
export async function POST(req) { return handle(req); }
