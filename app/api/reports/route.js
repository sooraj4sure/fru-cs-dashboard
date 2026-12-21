import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser, safeUser } from '@/lib/auth';
import { list } from '@/lib/db';
import { CATEGORIES } from '@/lib/constants';
import { ticketVisible } from '@/lib/features';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || !['admin','manager'].includes(user.role)) return NextResponse.json({ ok: false, error: 'Admin/manager only' }, { status: 403 });
  const [users, tickets] = await Promise.all([list('users'), list('tickets')]);
  const now = Date.now(), day = 86400000;
  const visible = tickets.filter(ticketVisible);
  const active = visible.filter(t => !t.deletedAt && !t.ignoredAt);
  const perUser = users.filter(u => u.active !== false && !u.deletedAt).map(u => {
    const mine = active.filter(t => t.assigneeId === u.id);
    const completed = active.filter(t => t.completedBy === u.id || (t.assigneeId === u.id && t.status === 'Closed'));
    const doneToday = completed.filter(t => t.closedAt && now - new Date(t.closedAt) < day).length;
    const doneWeek = completed.filter(t => t.closedAt && now - new Date(t.closedAt) < 7 * day).length;
    const durations = completed.filter(t => t.closedAt && t.createdAt).map(t => (new Date(t.closedAt) - new Date(t.createdAt)) / 3600000);
    const byCategory = {};
    for (const t of mine) byCategory[t.category] = (byCategory[t.category] || 0) + 1;
    return { user: safeUser(u), open: mine.filter(t => !['Closed','Sent'].includes(t.status)).length,
      total: mine.length, completed: completed.length, doneToday, doneWeek,
      avgResolutionHours: durations.length ? Math.round(durations.reduce((a,b)=>a+b,0)/durations.length*10)/10 : null, byCategory };
  });
  const categoryCounts = Object.fromEntries(CATEGORIES.map(c => [c, active.filter(t => t.category === c && !['Closed','Sent'].includes(t.status)).length]));
  return NextResponse.json({ ok: true, perUser, categoryCounts,
    totals: { tickets: active.length, open: active.filter(t=>!['Closed','Sent'].includes(t.status)).length,
      unassigned: active.filter(t=>!t.assigneeId && !['Closed','Sent'].includes(t.status)).length,
      waitingAwb: active.filter(t=>t.status==='Waiting for AWB').length,
      high: active.filter(t=>t.priority==='High' && !['Closed','Sent'].includes(t.status)).length,
      closed: active.filter(t=>t.status==='Closed').length, deleted: visible.filter(t=>t.deletedAt).length,
      ignored: visible.filter(t=>t.ignoredAt && !t.deletedAt).length } });
}
