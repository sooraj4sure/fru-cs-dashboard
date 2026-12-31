import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { list, update, addAudit } from '@/lib/db';
import { ticketVisible } from '@/lib/features';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Only Admin can bulk transfer tickets (Assignee is Admin-only)' }, { status: 403 });
  const { fromUserId, toUserId } = await req.json().catch(() => ({}));
  if (!fromUserId || !toUserId || fromUserId === toUserId) return NextResponse.json({ ok: false, error: 'Choose different from/to users' }, { status: 400 });
  const tickets = await list('tickets');
  const open = tickets.filter(t => t.assigneeId === fromUserId && !t.deletedAt && !t.ignoredAt && ticketVisible(t) && !['Closed','Sent'].includes(t.status));
  const now = new Date().toISOString();
  for (const t of open) {
    await update('tickets', t.id, { assigneeId: toUserId, updatedAt: now,
      history: [...(t.history||[]), { at: now, actor: user.email, action: 'bulk-transfer', details: `${fromUserId} -> ${toUserId}` }] });
  }
  await addAudit(user, 'bulk-transfer', '', `${open.length} tickets ${fromUserId} -> ${toUserId}`);
  return NextResponse.json({ ok: true, transferred: open.length });
}
