// Ticket detail fields locked to Admin only (Millie, 2026-12-31).
// Manager/Agent/Accounts see read-only values; a user-initiated PATCH that
// changes any of these is rejected whole (403), even combined with an
// otherwise-allowed change such as a note or Ignore.
//
// Internal/system updates do not go through PATCH /api/tickets and keep
// working: Siya AI / auto-ack ticket updates, tracking-refresh partner
// correction, reply-route Sent status, pickup-arranged status, add-AWB
// status, AWB-lot Trash moves, and user-delete ticket transfer (Admin-only
// route). Bulk transfer is Admin-only in its own route.
export const ADMIN_ONLY_TICKET_FIELDS = [
  'category', 'assigneeId', 'status', 'partner', 'serviceType',
];

const currentValue = (ticket, field) => {
  if (field === 'assigneeId') return ticket?.assigneeId || '';
  if (field === 'partner') return ticket?.partner || 'Delhivery';
  if (field === 'serviceType') return ticket?.serviceType || 'C2C';
  return ticket?.[field] ?? '';
};

export function lockedTicketFieldChanges(body = {}, ticket = {}) {
  return ADMIN_ONLY_TICKET_FIELDS.filter(field =>
    body[field] !== undefined &&
    String(body[field] ?? '') !== String(currentValue(ticket, field) ?? ''));
}

export function ticketFieldLockError(user, body = {}, ticket = {}) {
  if (user?.role === 'admin') return null;
  const changed = lockedTicketFieldChanges(body, ticket);
  if (!changed.length) return null;
  return {
    status: 403,
    fields: changed,
    error: 'Only Admin can change ticket Category, Assignee, Status, ' +
      'Courier partner, or Service type. Changed field(s): ' +
      changed.join(', ') + '. Nothing was updated.',
  };
}
