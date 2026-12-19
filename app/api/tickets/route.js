import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { list, get, update, addAudit, STORAGE_MODE } from '@/lib/db';
import { canSeeTicket, resolveAssignee } from '@/lib/tickets';
import { CATEGORIES, STATUSES, PARTNERS, SERVICE_TYPES } from '@/lib/constants';
import { whatsappEnabled, ticketVisible } from '@/lib/features';

export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const tickets = (await list('tickets')).filter(t => canSeeTicket(user, t) && ticketVisible(t))
    .sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return NextResponse.json({ ok: true, tickets, storage: STORAGE_MODE, whatsappEnabled: whatsappEnabled() });
}

export async function PATCH(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const ticket = await get('tickets', body.id);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket)) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  const isAdminMgr = ['admin','manager'].includes(user.role);
  const now = new Date().toISOString();
  const patch = { updatedAt: now };
  const history = [...(ticket.history || [])];
  const log = (action, details='') => history.push({ at: now, actor: user.email, action, details });

  if (body.deleted !== undefined) {
    if (!isAdminMgr) return NextResponse.json({ ok: false, error: 'Only admin/manager can delete or restore' }, { status: 403 });
    patch.deletedAt = body.deleted ? now : '';
    log(body.deleted ? 'deleted' : 'restored');
  }
  if (body.category && CATEGORIES.includes(body.category) && body.category !== ticket.category) {
    if (!isAdminMgr && ticket.assigneeId && ticket.assigneeId !== user.id) return NextResponse.json({ ok: false, error: 'Not allowed' }, { status: 403 });
    patch.category = body.category;
    patch.assigneeId = await resolveAssignee(body.category, 90);
    log('category-changed', `${ticket.category} -> ${body.category}, assignee ${patch.assigneeId || 'unassigned'}`);
  }
  if (body.assigneeId !== undefined && body.assigneeId !== ticket.assigneeId) {
    if (!isAdminMgr && body.assigneeId !== user.id) return NextResponse.json({ ok: false, error: 'Only admin/manager can assign to others' }, { status: 403 });
    patch.assigneeId = body.assigneeId;
    log('assigned', `Assignee -> ${body.assigneeId || 'unassigned'}`);
  }
  if (body.status && STATUSES.includes(body.status) && body.status !== ticket.status) {
    patch.status = body.status;
    if (body.status === 'Closed') { patch.closedAt = now; patch.completedBy = user.id; }
    if (ticket.status === 'Closed' && body.status !== 'Closed') { patch.closedAt = ''; patch.completedBy = ''; }
    log('status-changed', `${ticket.status} -> ${body.status}`);
  }
  if (body.awb) {
    patch.awb = String(body.awb).toUpperCase();
    if (ticket.status === 'Waiting for AWB') patch.status = 'Waiting';
    log('awb-added', patch.awb);
  }
  if (body.partner && PARTNERS.includes(body.partner) && body.partner !== ticket.partner) {
    patch.partner = body.partner;
    log('partner-changed', `${ticket.partner || 'Delhivery'} -> ${body.partner}`);
  }
  if (body.serviceType && SERVICE_TYPES.includes(body.serviceType) && body.serviceType !== (ticket.serviceType || 'C2C')) {
    patch.serviceType = body.serviceType;
    log('service-type-changed', `${ticket.serviceType || 'C2C'} -> ${body.serviceType}`);
  }
  if (body.pickupArranged) {
    patch.pickupStatus = 'Arranged'; patch.pickupArrangedAt = now; patch.pickupArrangedBy = user.id;
    if (ticket.status === 'Waiting') patch.status = 'In Progress';
    log('pickup-arranged', 'Pickup arranged by ' + user.name);
  }
  if (body.sentMessage !== undefined) { patch.sentMessage = body.sentMessage; log('reply-sent', String(body.sentMessage).slice(0,120)); }
  if (body.note) {
    patch.notes = [...(ticket.notes || []), { at: now, by: user.name, email: user.email, text: String(body.note) }];
    log('note-added', String(body.note).slice(0,120));
  }
  patch.history = history;
  const updated = await update('tickets', ticket.id, patch);
  await addAudit(user, 'ticket-patch', ticket.id, history[history.length-1]?.action || 'updated');
  return NextResponse.json({ ok: true, ticket: updated });
}
