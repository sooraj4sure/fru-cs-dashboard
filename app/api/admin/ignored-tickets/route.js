import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { list, STORAGE_MODE } from '@/lib/db';
import { ticketVisible } from '@/lib/features';

// Manager/Admin only: tickets agents ignored. They are excluded from every
// normal queue/KPI/report; restore (with note) or delete happens through
// PATCH /api/tickets, which enforces the same role check server-side.
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!['admin', 'manager'].includes(user.role)) {
    return NextResponse.json({ ok: false, error: 'Ignored tickets are manager/admin only' }, { status: 403 });
  }
  const tickets = (await list('tickets'))
    .filter(t => t.ignoredAt && !t.deletedAt && ticketVisible(t))
    .sort((a, b) => String(b.ignoredAt).localeCompare(String(a.ignoredAt)));
  return NextResponse.json({ ok: true, tickets, count: tickets.length, storage: STORAGE_MODE });
}
