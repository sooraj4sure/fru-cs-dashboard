import { NextResponse } from 'next/server';
import { refreshAwbRows } from '@/lib/awb';

// Vercel Cron: once daily on Hobby plan (see vercel.json), 10:00 IST.
// Same CRON_SECRET pattern as the evening summary cron. POST is accepted
// too so the optional n8n 3-hourly schedule can call the same endpoint.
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
    const result = await refreshAwbRows({ actor: 'cron' });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'AWB refresh failed: ' + e.message }, { status: 502 });
  }
}

export async function POST(req) {
  return GET(req);
}
