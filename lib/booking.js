import { insert, addAudit, STORAGE_MODE } from './db';
import { ensureSeed } from './seed';
import { resolveAssignee } from './tickets';
import { SERVICE_TYPES, DEFAULT_SERVICE_TYPE } from './constants';

const clean = (v, max = 300) => String(v ?? '').trim().slice(0, max);
export function istToday() {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
}

export function validateBooking(b = {}) {
  const pickup = {
    client: clean(b.client, 120), contact: clean(b.contact, 120),
    mobile: clean(b.mobile, 20).replace(/[^\d+]/g, ''), email: clean(b.email, 160),
    address: clean(b.address, 500), landmark: clean(b.landmark, 200), pincode: clean(b.pincode, 10),
    boxes: clean(b.boxes, 20), weight: clean(b.weight, 30), size: clean(b.size, 80),
    product: clean(b.product, 200), destination: clean(b.destination, 200),
    destinationPincode: clean(b.destinationPincode, 10),
    serviceType: SERVICE_TYPES.includes(String(b.serviceType || b.shipmentType || '').toUpperCase())
      ? String(b.serviceType || b.shipmentType).toUpperCase() : DEFAULT_SERVICE_TYPE,
    payment: b.payment === 'Prepaid' ? 'Prepaid' : 'COD',
    codAmount: clean(b.codAmount, 30), pickupDate: clean(b.pickupDate, 20),
    slot: clean(b.slot, 60), notes: clean(b.notes, 600),
  };
  const errors = [];
  for (const [field, label] of [['client','Client/company'],['contact','Contact person'],['mobile','Mobile'],
    ['address','Pickup address'],['pincode','Pincode'],['boxes','Number of boxes'],['weight','Weight'],
    ['destination','Destination'],['pickupDate','Pickup date']]) {
    if (!pickup[field]) errors.push(label + ' is required');
  }
  if (pickup.mobile && pickup.mobile.replace(/\D/g, '').length < 10) errors.push('Mobile must have at least 10 digits');
  if (pickup.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(pickup.email)) errors.push('Email looks invalid');
  if (pickup.payment === 'COD' && !(Number(pickup.codAmount) > 0)) errors.push('COD amount is required for COD');
  if (pickup.pickupDate && !/^\d{4}-\d{2}-\d{2}$/.test(pickup.pickupDate)) errors.push('Pickup date must be YYYY-MM-DD');
  return { pickup, errors };
}

export function formatBookingMessage(p) {
  return [
    'Pickup / shipment booking request',
    `Client: ${p.client}`, `Contact: ${p.contact}`, `Mobile: ${p.mobile}`,
    p.email ? `Email: ${p.email}` : '',
    `Pickup address: ${p.address}${p.landmark ? ', Landmark: ' + p.landmark : ''} - ${p.pincode}`,
    `Boxes: ${p.boxes} | Weight: ${p.weight}${p.size ? ' | Size: ' + p.size : ''}`,
    p.product ? `Product: ${p.product}` : '',
    `Destination: ${p.destination}${p.destinationPincode ? ' - ' + p.destinationPincode : ''}`,
    `Payment: ${p.payment}${p.payment === 'COD' ? ' | COD amount: Rs ' + p.codAmount : ''}`,
    `Shipment type: ${p.serviceType || 'C2C'}`,
    `Pickup date: ${p.pickupDate}${p.slot ? ' | Slot: ' + p.slot : ''}`,
    p.notes ? `Notes: ${p.notes}` : '',
  ].filter(Boolean).join('\n');
}

export async function createPickupTicket(body) {
  await ensureSeed();
  const { pickup, errors } = validateBooking(body);
  if (errors.length) return { ok: false, errors };
  const now = new Date().toISOString();
  const assigneeId = await resolveAssignee('Pickup', 100);
  const priority = pickup.pickupDate === istToday() ? 'High' : 'Normal';
  const message = formatBookingMessage(pickup);
  const ticket = {
    id: 'PKP-' + Date.now().toString().slice(-8), channel: 'Booking Form', client: pickup.client,
    phone: pickup.mobile.replace(/\D/g, ''), email: pickup.email, subject: 'Pickup booking - ' + pickup.client,
    threadId: '', awb: 'AWB pending', partner: 'Delhivery', serviceType: pickup.serviceType, category: 'Pickup', confidence: 100,
    tags: ['booking-form'], priority, message,
    summary: `${pickup.serviceType} pickup requested by ${pickup.client} on ${pickup.pickupDate}${pickup.slot ? ' (' + pickup.slot + ')' : ''}: ${pickup.boxes} box(es), ${pickup.weight}, to ${pickup.destination}, ${pickup.payment}${pickup.payment === 'COD' ? ' Rs ' + pickup.codAmount : ''}.`,
    assigneeId, status: 'Waiting', source: 'Booking form', pickup, pickupStatus: 'Requested',
    pickupArrangedAt: '', pickupArrangedBy: '',
    messages: [{ from: 'customer', text: message, at: now, messageId: '' }],
    notes: [], shipment: null, sentMessage: '', deletedAt: '', ignoredAt: '', ignoredBy: '', ignoreReason: '', closedAt: '', completedBy: '',
    history: [{ at: now, actor: 'booking-form', action: 'created', details: `${pickup.serviceType} pickup booking, assignee ${assigneeId || 'unassigned'}` }],
    createdAt: now, updatedAt: now, replyWindowExpiresAt: new Date(Date.now() + 24 * 3600000).toISOString(),
  };
  await insert('tickets', ticket);
  await addAudit('booking-form', 'pickup-booking-created', ticket.id, `${pickup.serviceType} ${pickup.client} ${pickup.pickupDate} -> ${assigneeId || 'unassigned'}`);
  return { ok: true, ticket, reference: ticket.id, storage: STORAGE_MODE };
}
