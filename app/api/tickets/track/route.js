import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { canSeeTicket } from '@/lib/tickets';
import { trackShipmentsBulk } from '@/lib/courier';
import { ticketVisible } from '@/lib/features';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const { id } = await req.json().catch(() => ({}));
  const ticket = await get('tickets', id);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket) || ticket.ignoredAt) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  const awbs = [...new Set((ticket.awbs && ticket.awbs.length ? ticket.awbs : [ticket.awb]).filter(a => a && a !== 'AWB pending'))];
  if (!awbs.length) return NextResponse.json({ ok: false, error: 'AWB not given yet' }, { status: 422 });
  const results = await trackShipmentsBulk(awbs.map(awb => ({ awb, partnerHint: ticket.partner || 'Delhivery', serviceType: ticket.serviceType || 'C2C' })));
  const shipments = awbs.map(awb => ({ awb, ...(results.get(String(awb).replace(/[^A-Za-z0-9]/g, '').toUpperCase()) || results.get(awb) || { status: 'Tracking unavailable', found: false }) }));
  const shipment = shipments[0];
  const updated = await update('tickets', id, { shipment, shipments,
    ...(shipment.found && shipment.courierPartner ? { partner: shipment.courierPartner } : {}),
    updatedAt: new Date().toISOString(),
    history: [...(ticket.history||[]), { at: new Date().toISOString(), actor: user.email, action: 'tracking-refreshed',
      details: shipments.map(x => `${x.awb}: ${x.status}`).join(' | ') }] });
  await addAudit(user, 'tracking-refreshed', id, shipments.map(x => `${x.awb}: ${x.status}`).join(' | '));
  return NextResponse.json({ ok: true, ticket: updated, shipment, shipments });
}
