// Delivered-status formatting + separate Proactive Ticket section.
// Fake courier/Claude/sender and temp DB; no real external calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-proactive-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI; delete process.env.ANTHROPIC_API_KEY;

const { insert, get, list } = await import('../lib/db.js');
const { statusFallbackText, formatWhatsAppReply, formatDeliveredOn, isDeliveredFact } =
  await import('../lib/whatsapp-ai-core.js');
const { templateDraft } = await import('../lib/claude.js');
const { isProactiveTicket, ticketQueueSection, ticketQueueCounts,
  ticketMatchesQueueFilter, PROACTIVE_TICKET_LABEL } = await import('../lib/ticket-sections.js');
const { raiseAnomalies } = await import('../lib/awb.js');
const { handleIncoming, canSeeTicket } = await import('../lib/tickets.js');
const { recordConversationMessage, setConversationClientTag } = await import('../lib/conversations.js');

test('delivered status: no location/expected, delivered date/time IST', () => {
  const text = statusFallbackText('english', [{
    awb: '154015660001570', courier: 'Xpressbees', status: 'Delivered',
    location: 'Lanka, Assam', expectedDate: '2026-12-31',
    scanTime: '2026-12-30T10:18:00.000Z',
  }]);
  assert.equal(text, [
    '*Shipment Status Update*', '',
    'AWB: 154015660001570',
    'Courier: Xpressbees',
    'Status: Delivered',
    'Delivered On: 30 Dec 2026, 3:48 PM', '',
    'Please let me know if you need any further help.',
  ].join('\n'));
  assert.doesNotMatch(text, /Current Location|Lanka|Expected Delivery/);
  assert.equal(formatDeliveredOn('2026-12-30'), '30 Dec 2026');
  assert.equal(formatDeliveredOn('30-12-2026 15:48'), '30 Dec 2026, 3:48 PM');
  assert.equal(isDeliveredFact({ status: 'Not Delivered' }), false);
  assert.equal(isDeliveredFact({ status: 'RTO Delivered', stage: 'RTO' }), false);
  // No reliable delivered date: omit instead of inventing one.
  const noDate = statusFallbackText('english', [{ awb: '1', status: 'Delivered', location: 'Assam' }]);
  assert.doesNotMatch(noDate, /Delivered On|Current Location/);
});

test('not delivered: location + expected; unknown expected is not faked', () => {
  const known = statusFallbackText('english', [{
    awb: '36170000000101', courier: 'Delhivery', status: 'InTransit',
    location: 'DELHI, DELHI', expectedDate: '2027-01-03',
  }]);
  assert.match(known, /Status: In Transit\nCurrent Location: Delhi, Delhi\nExpected Delivery: 3 Jan 2027/);
  const unknown = statusFallbackText('english', [{
    awb: '36170000000101', courier: 'Delhivery', status: 'In Transit', location: 'Delhi Hub',
  }]);
  assert.match(unknown, /Current Location: Delhi Hub\nExpected Delivery: Will be updated soon/);
});

test('Claude/custom and draft formatting enforce delivered rules; multi-AWB mixed', () => {
  const facts = [
    { awb: '154015660001570', courier: 'Xpressbees', status: 'Delivered',
      location: 'Lanka, Assam', expectedDate: '2026-12-31', scanTime: '2026-12-30' },
    { awb: '36170000000101', courier: 'Delhivery', status: 'In Transit', location: 'Delhi Hub' },
  ];
  const custom = formatWhatsAppReply([
    '*Shipment Status Update*', '',
    'AWB: 154015660001570', 'Courier: Xpressbees', 'Status: Delivered',
    'Current Location: Lanka, Assam', 'Expected Delivery: 31 Dec 2026', '',
    'AWB: 36170000000101', 'Courier: Delhivery', 'Status: In Transit',
  ].join('\n'), { facts });
  assert.doesNotMatch(custom, /Lanka|31 Dec 2026/);
  assert.match(custom, /Delivered On: 30 Dec 2026/);
  assert.match(custom, /AWB: 36170000000101[\s\S]*Current Location: Delhi Hub\nExpected Delivery: Will be updated soon/);

  const draft = templateDraft({ client: 'ABC', awb: facts[0].awb,
    shipment: { courierPartner: 'Xpressbees', status: 'Delivered', location: 'Lanka, Assam',
      expectedDate: '2026-12-31', scanTime: '2026-12-30T10:18:00Z' } });
  assert.match(draft, /Delivered On: 30 Dec 2026, 3:48 PM/);
  assert.doesNotMatch(draft, /Current Location|Lanka|Expected Delivery/);
});

test('legacy proactive routing, counts, filters and lifecycle sections', () => {
  const legacy = { id: 'P1', channel: 'AWB Watch', source: 'AWB Watch', proactive: true,
    queueSection: 'main', status: 'Waiting', assigneeId: 'agent-1', tags: ['PROACTIVE'] };
  const main = { id: 'M1', channel: 'WhatsApp', queueSection: 'main', status: 'Waiting', assigneeId: 'agent-1' };
  const sentProactive = { ...legacy, id: 'P2', status: 'Sent' };
  const closedProactive = { ...legacy, id: 'P3', status: 'Closed' };
  const trashProactive = { ...legacy, id: 'P4', deletedAt: '2026-12-30T00:00:00Z' };
  const ignoredProactive = { ...legacy, id: 'P5', ignoredAt: '2026-12-30T00:00:00Z' };
  assert.equal(isProactiveTicket(legacy), true);
  assert.equal(ticketQueueSection(legacy), 'proactive');
  assert.deepEqual(ticketQueueCounts([legacy, main, sentProactive, closedProactive, trashProactive, ignoredProactive]),
    { main: 1, multiAwb: 0, noAwb: 0, proactive: 1 });
  for (const filter of ['All', 'Main Support Queue', 'My Tasks', 'Waiting', 'High', 'Unassigned']) {
    assert.equal(ticketMatchesQueueFilter(legacy, filter, 'agent-1'), false, filter);
  }
  assert.equal(ticketMatchesQueueFilter(legacy, PROACTIVE_TICKET_LABEL, 'agent-1'), true);
  assert.equal(ticketMatchesQueueFilter(main, 'Main Support Queue', 'agent-1'), true);
  assert.equal(ticketMatchesQueueFilter(sentProactive, 'Sent Tickets'), true);
  assert.equal(ticketMatchesQueueFilter(sentProactive, PROACTIVE_TICKET_LABEL), false);
  assert.equal(ticketMatchesQueueFilter(closedProactive, 'Closed Tickets'), true);
  assert.equal(ticketMatchesQueueFilter(trashProactive, 'Trash'), true);
  assert.equal(ticketMatchesQueueFilter(ignoredProactive, PROACTIVE_TICKET_LABEL), false);
});

test('proactive visibility preserves assignee/admin/unassigned rules', () => {
  const ticket = { channel: 'AWB Watch', source: 'AWB Watch', proactive: true,
    queueSection: 'proactive', category: 'Delay / Stuck', assigneeId: 'agent-1' };
  assert.equal(canSeeTicket({ id: 'agent-1', role: 'agent' }, ticket), true);
  assert.equal(canSeeTicket({ id: 'agent-2', role: 'agent' }, ticket), false);
  assert.equal(canSeeTicket({ id: 'mgr', role: 'manager' }, ticket), true);
  assert.equal(canSeeTicket({ id: 'agent-2', role: 'agent' }, { ...ticket, assigneeId: '' }), true);
});

test('AWB Master anomaly creates proactive section ticket; customer tickets do not merge', async () => {
  const awb = '36170000000201';
  const phone = '919666666666';
  const row = { id: 'awb-' + awb, awb, client: 'ABC Traders', clientName: 'ABC Traders',
    vendor: 'Delhivery', serviceType: 'C2C', phone, email: 'abc@example.com',
    status: 'In Transit', stage: 'In Transit', location: 'Delhi Hub',
    expectedDate: '2026-12-29', lastScanAt: '2026-12-30T08:00:00.000Z',
    bookingDate: '2026-12-28' };
  await insert('awb_master', row);
  const now = new Date('2026-12-30T12:00:00+05:30').getTime();
  const created = await raiseAnomalies(row, now);
  assert.equal(created.length, 1);
  const proactive = await get('tickets', created[0]);
  assert.equal(proactive.queueSection, 'proactive');
  assert.equal(ticketQueueSection(proactive), 'proactive');
  assert.deepEqual(proactive.awbs, [awb]);
  // Dedupe only within proactive tickets.
  assert.deepEqual(await raiseAnomalies(row, now + 1000), []);

  // Email customer ticket for same AWB/contact stays separate Main ticket.
  const email = await handleIncoming({
    from: 'ABC <abc@example.com>', subject: `Status ${awb}`,
    text: `Please check AWB ${awb}`, messageId: 'proactive-email-1', phone,
  }, 'Email', { now });
  assert.equal(email.queueSection, 'main');
  assert.notEqual(email.ticketId, proactive.id);
  let proactiveAfter = await get('tickets', proactive.id);
  assert.equal(proactiveAfter.messages.length, 1);
  assert.doesNotMatch(JSON.stringify(proactiveAfter.messages), /Please check AWB/);

  // WhatsApp AI customer ticket also separate; delivered reply uses new format.
  await recordConversationMessage({ phone, name: 'ABC Rep', direction: 'in',
    text: 'seed', messageId: 'proactive-seed', at: new Date(now).toISOString() });
  await setConversationClientTag(phone, 'ABC Traders',
    { id: 'mgr', name: 'Mgr', email: 'mgr@fru.local', role: 'manager' });
  const sent = [];
  const wa = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages',
    value: { contacts: [{ wa_id: phone, profile: { name: 'ABC Rep' } }],
      messages: [{ from: phone, id: 'proactive-wa-1', type: 'text',
        text: { body: `AWB ${awb} status please` } }] } }] }] };
  const ai = await handleIncoming(wa, 'WhatsApp', {
    whatsappAiEnabled: true, now: now + 60000,
    whatsappSender: async ({ message }) => { sent.push(message);
      return { outgoingMessageId: 'wamid.proactive.1' }; },
    claudeCaller: async ({ prompt }) => ({ success: true, model: 'fake',
      text: JSON.stringify({ reply: JSON.parse(prompt).requiredMeaning, confidence: 95 }),
      usage: { inputTokens: 10, outputTokens: 5 } }),
    courierTracker: async () => ({ found: true, courierPartner: 'Delhivery',
      status: 'Delivered', location: 'Lanka, Assam', expectedDate: '2026-12-31',
      scanTime: '2026-12-30T10:18:00.000Z' }),
  });
  assert.equal(ai.queueSection, 'main');
  assert.notEqual(ai.ticketId, proactive.id);
  assert.match(ai.aiReply.text, /Delivered On: 30 Dec 2026, 3:48 PM/);
  assert.doesNotMatch(ai.aiReply.text, /Current Location|Lanka|Expected Delivery/);
  const customerTicket = await get('tickets', ai.ticketId);
  assert.equal(customerTicket.queueSection, 'main');
  proactiveAfter = await get('tickets', proactive.id);
  assert.equal(proactiveAfter.messages.length, 1);
  assert.equal(proactiveAfter.queueSection, 'proactive');
  const all = await list('tickets');
  assert.equal(all.filter(t => isProactiveTicket(t) && t.awb === awb).length, 1);
});
