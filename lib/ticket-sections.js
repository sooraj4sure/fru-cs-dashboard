// Shared ticket queue-section rules. AWB Master anomaly tickets are a
// separate Proactive Ticket section and must never merge into, or display
// inside, Main Support Queue. Existing proactive tickets may have no
// queueSection (or legacy "main"), so classification also uses the durable
// proactive/source/channel/tag markers without requiring a data migration.
export const PROACTIVE_QUEUE_SECTION = 'proactive';
export const PROACTIVE_TICKET_LABEL = 'Proactive Ticket';

export function isProactiveTicket(ticket) {
  if (!ticket) return false;
  if (ticket.queueSection === PROACTIVE_QUEUE_SECTION) return true;
  if (ticket.proactive === true) return true;
  if (ticket.source === 'AWB Watch' || ticket.channel === 'AWB Watch') return true;
  const tags = Array.isArray(ticket.tags) ? ticket.tags : [];
  return tags.some(tag => ['PROACTIVE', 'AWB WATCH'].includes(String(tag || '').trim().toUpperCase()));
}

export function ticketQueueSection(ticket) {
  if (isProactiveTicket(ticket)) return PROACTIVE_QUEUE_SECTION;
  return ticket?.queueSection || 'main';
}

export function normalizeTicketQueueSection(ticket) {
  if (!ticket) return ticket;
  const queueSection = ticketQueueSection(ticket);
  return ticket.queueSection === queueSection ? ticket : { ...ticket, queueSection };
}

const ACTIVE = (ticket) => !ticket.deletedAt && !ticket.ignoredAt &&
  !['Sent', 'Closed'].includes(ticket.status);

export function ticketQueueCounts(tickets = []) {
  const active = (tickets || []).filter(ACTIVE);
  return {
    main: active.filter(t => ticketQueueSection(t) === 'main').length,
    multiAwb: active.filter(t => ticketQueueSection(t) === 'multi-awb').length,
    noAwb: active.filter(t => ticketQueueSection(t) === 'no-awb').length,
    proactive: active.filter(t => ticketQueueSection(t) === PROACTIVE_QUEUE_SECTION).length,
  };
}

// Queue-page filter semantics:
// - Main/All and generic work filters exclude proactive tickets.
// - Proactive Ticket shows active proactive tickets only.
// - Sent/Closed/Trash retain proactive tickets in their lifecycle section.
export function ticketMatchesQueueFilter(ticket, filter = 'All', userId = '') {
  if (!ticket) return false;
  if (filter === 'Trash') return Boolean(ticket.deletedAt);
  if (ticket.deletedAt || ticket.ignoredAt) return false;

  const section = ticketQueueSection(ticket);
  const proactive = section === PROACTIVE_QUEUE_SECTION;

  if (filter === PROACTIVE_TICKET_LABEL) {
    return proactive && !['Sent', 'Closed'].includes(ticket.status);
  }
  if (filter === 'Sent Tickets') return ticket.status === 'Sent';
  if (filter === 'Closed Tickets') return ticket.status === 'Closed';
  if (['Sent', 'Closed'].includes(ticket.status)) return false;
  if (proactive) return false;

  switch (filter) {
    case 'All': return true;
    case 'Main Support Queue': return section === 'main';
    case 'Multi-AWB Queue': return section === 'multi-awb';
    case 'No-AWB Queue': return section === 'no-awb';
    case 'My Tasks': return Boolean(userId) && ticket.assigneeId === userId;
    case 'Unassigned': return !ticket.assigneeId;
    case 'Waiting': return ticket.status === 'Waiting';
    case 'Waiting for AWB': return ticket.status === 'Waiting for AWB';
    case 'In Progress': return ticket.status === 'In Progress';
    case 'High': return ticket.priority === 'High';
    default: return true;
  }
}
