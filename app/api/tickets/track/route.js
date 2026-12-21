import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { canSeeTicket } from '@/lib/tickets';
import { trackShipment } from '@/lib/courier';
import { ticketVisible } from '@/lib/features';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const { id } = await req.json().catch(() => ({}));
  const ticket = await get('tickets', id);
  if (!ticket || !canSeeTicket(user, ticket) || !ticketVisible(ticket) || ticket.ignoredAt) return NextResponse.json({ ok: false, error: 'Ticket not found' }, { status: 404 });
  const shipment = await trackShipment(ticket.awb, ticket.partner || 'Delhivery', ticket.serviceType || 'C2C');
  if (shipment.error) return NextResponse.json({ ok: false, error: shipment.error }, { status: 422 });
  const updated = await update('tickets', id, { shipment,
    ...(shipment.found && shipment.courierPartner ? { partner: shipment.courierPartner } : {}),
    updatedAt: new Date().toISOString(),
    history: [...(ticket.history||[]), { at: new Date().toISOString(), actor: user.email, action: 'tracking-refreshed',
      details: `${shipment.accountLabel || shipment.courierPartner || shipment.serviceType || ticket.serviceType || 'C2C'}: ${shipment.status}` }] });
  await addAudit(user, 'tracking-refreshed', id, shipment.status);
  return NextResponse.json({ ok: true, ticket: updated, shipment });
}
