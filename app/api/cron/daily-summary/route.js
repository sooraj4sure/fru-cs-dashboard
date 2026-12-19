import { NextResponse } from 'next/server';
import { sendDailySummary } from '@/lib/report';

// Vercel Cron: daily 13:30 UTC = 19:00 IST (see vercel.json).
// If CRON_SECRET is set, require Authorization: Bearer <CRON_SECRET>
// (Vercel sends this automatically) or ?secret= for manual test.
export async function GET(req) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.get('authorization') || '';
    const url = new URL(req.url);
    if (auth !== 'Bearer ' + secret && url.searchParams.get('secret') !== secret) {
      return NextResponse.json({ ok: false, error: 'Unauthorized cron' }, { status: 401 });
    }
  }
  try {
    const result = await sendDailySummary('cron');
    return NextResponse.json({ ok: result.ok, configured: result.configured, mode: result.mode,
      subject: result.subject, message: result.message || 'Evening summary sent.' });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Summary send failed: ' + e.message }, { status: 502 });
  }
}
