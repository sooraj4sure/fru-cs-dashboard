import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { list, get, update, addAudit, STORAGE_MODE } from '@/lib/db';
import { canSeeTicket, resolveAssignee } from '@/lib/tickets';
import { CATEGORIES, STATUSES, PARTNERS, SERVICE_TYPES } from '@/lib/constants';
import { whatsappEnabled, ticketVisible } from '@/lib/features';
import { normalizeTicketQueueSection, ticketQueueSection } from '@/lib/ticket-sections';
import { ticketFieldLockError } from '@/lib/ticket-field-lock';

export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const tickets = (await list('tickets')).filter(t => canSeeTicket(user, t) && ticketVisible(t) && !t.ignoredAt).map(normalizeTicketQueueSection)
    .sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return NextResponse.json({ ok: true, tickets, storage: STORAGE_MODE, whatsappEnabled: whatsappEnabled() });
}

export async function PATCH(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const ticket = await get('tickets', body.id);
  const isAdminMgr = ['admin','manager'].includes(user.role);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket) || (ticket.ignoredAt && !isAdminMgr)) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  // Admin-only ticket fields: Category/Assignee/Status/Courier partner/
  // Service type. Manager/Agent changes are rejected whole, even combined
  // with a note/Ignore. Internal system updates bypass this route.
  const lockError = ticketFieldLockError(user, body, ticket);
  if (lockError) return NextResponse.json({ ok: false, error: lockError.error, fields: lockError.fields }, { status: 403 });
  const now = new Date().toISOString();
  const patch = { updatedAt: now, queueSection: ticketQueueSection(ticket) };
  const history = [...(ticket.history || [])];
  const log = (action, details='') => history.push({ at: now, actor: user.email, action, details });
  let auditAction = 'ticket-patch';
  let auditDetails = '';

  // Ignore: any viewer (agent included) can ignore a ticket they can see.
  // It leaves every normal queue/KPI/report immediately and is visible
  // only to Admin/Manager in Admin > Ignored tickets. Distinct from
  // Closed and Deleted; original status is preserved for restore.
  if (body.ignore === true) {
    if (ticket.deletedAt) return NextResponse.json({ ok: false, error: 'Deleted ticket cannot be ignored' }, { status: 400 });
    if (ticket.ignoredAt) return NextResponse.json({ ok: false, error: 'Ticket is already ignored' }, { status: 409 });
    const reason = String(body.ignoreReason || '').trim().slice(0, 300);
    patch.ignoredAt = now; patch.ignoredBy = user.id; patch.ignoredByName = user.name;
    patch.ignoredByEmail = user.email; patch.ignoreReason = reason;
    log('ignored', reason || 'Ignored by ' + user.name);
    auditAction = 'ticket-ignored'; auditDetails = reason;
  }
  // Add back from Ignored: Admin/Manager only, note required, saved to
  // internal notes + history with who restored it.
  if (body.restoreIgnored === true) {
    if (!isAdminMgr) return NextResponse.json({ ok: false, error: 'Only admin/manager can restore ignored tickets' }, { status: 403 });
    if (!ticket.ignoredAt) return NextResponse.json({ ok: false, error: 'Ticket is not ignored' }, { status: 400 });
    const note = String(body.restoreNote || '').trim().slice(0, 500);
    if (!note) return NextResponse.json({ ok: false, error: 'Restore note is required' }, { status: 400 });
    patch.ignoredAt = ''; patch.ignoredBy = ''; patch.ignoredByName = ''; patch.ignoredByEmail = ''; patch.ignoreReason = '';
    patch.restoredFromIgnoredAt = now; patch.restoredFromIgnoredBy = user.id;
    patch.notes = [...(ticket.notes || []), { at: now, by: user.name, email: user.email, text: 'Restored from Ignored: ' + note }];
    log('restored-from-ignored', note);
    auditAction = 'ticket-restored-from-ignored'; auditDetails = note;
  }
  if (ticket.ignoredAt && body.ignore !== true && body.restoreIgnored !== true && body.deleted !== true) {
    return NextResponse.json({ ok: false, error: 'Ticket is ignored. Restore it from Admin > Ignored tickets first.' }, { status: 409 });
  }

  if (body.deleted !== undefined) {
    if (!isAdminMgr) return NextResponse.json({ ok: false, error: 'Only admin/manager can delete or restore' }, { status: 403 });
    const fromIgnored = Boolean(ticket.ignoredAt && body.deleted);
    patch.deletedAt = body.deleted ? now : '';
    if (fromIgnored) {
      // Move to Trash proper: clear ignored flag so it shows in Trash,
      // history/audit keep the ignored origin.
      patch.ignoredAt = ''; patch.ignoredBy = ''; patch.ignoredByName = ''; patch.ignoredByEmail = ''; patch.ignoreReason = '';
      log('deleted-from-ignored', ticket.ignoreReason || '');
      auditAction = 'ticket-deleted-from-ignored'; auditDetails = ticket.ignoreReason || '';
    } else {
      log(body.deleted ? 'deleted' : 'restored');
      auditAction = body.deleted ? 'ticket-deleted' : 'ticket-restored-from-trash';
    }
  }
  if (body.category && CATEGORIES.includes(body.category) && body.category !== ticket.category) {
    patch.category = body.category;
    patch.assigneeId = await resolveAssignee(body.category, 90);
    log('category-changed', `${ticket.category} -> ${body.category}, assignee ${patch.assigneeId || 'unassigned'}`);
  }
  if (body.assigneeId !== undefined && body.assigneeId !== (ticket.assigneeId || '')) {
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
    patch.notes = [...(patch.notes || ticket.notes || []), { at: now, by: user.name, email: user.email, text: String(body.note) }];
    log('note-added', String(body.note).slice(0,120));
  }
  patch.history = history;
  const updated = await update('tickets', ticket.id, patch);
  await addAudit(user, auditAction, ticket.id, auditDetails || history[history.length-1]?.action || 'updated');
  return NextResponse.json({ ok: true, ticket: updated });
}
