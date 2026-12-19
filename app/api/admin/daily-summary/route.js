import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { buildDailyReport, sendDailySummary } from '@/lib/report';

async function guard(req) {
  await ensureSeed();
  const user = await currentUser(req);
  return user && ['admin', 'manager'].includes(user.role) ? user : null;
}
export async function GET(req) {
  const user = await guard(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Admin/manager only' }, { status: 403 });
  const { report, subject, text, html } = await buildDailyReport();
  return NextResponse.json({ ok: true, configured: Boolean(process.env.N8N_ADMIN_SUMMARY_WEBHOOK),
    to: process.env.ADMIN_EMAIL || '', subject, text, html, report });
}
export async function POST(req) {
  const user = await guard(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Admin/manager only' }, { status: 403 });
  try {
    const result = await sendDailySummary(user);
    return NextResponse.json(result, { status: result.ok ? 200 : 200 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Summary send failed: ' + e.message }, { status: 502 });
  }
}
