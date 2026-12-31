import test from 'node:test';
import assert from 'node:assert/strict';
import { formatWhatsAppReply, greetingDecision, humanizeLocation,
  humanizeStatus, statusFallbackText, fallbackText } from '../lib/whatsapp-ai-core.js';
import { classifyTicketLogEntry, filterTicketLogEntries,
  isOwnershipMismatchTag } from '../lib/ticket-log.js';

test('status formatting: clean WhatsApp lines, humanized status/location, no pipes', () => {
  const text = statusFallbackText('english', [{
    awb: '154015660001373', courier: 'Xpressbees',
    status: 'Return to Origin InTransit',
    location: 'HYD/PC1 · Hyderabad, TELANGANA', expectedDate: '2027-01-03',
  }]);
  assert.equal(text, [
    '*Shipment Status Update*', '',
    'AWB: 154015660001373',
    'Courier: Xpressbees',
    'Status: Return to Origin in Transit',
    'Current Location: HYD/PC1 · Hyderabad, Telangana',
    'Expected Delivery: 3 Jan 2027', '',
    'Please let me know if you need any further help.',
  ].join('\n'));
  assert.doesNotMatch(text, /\|/);
  assert.equal(humanizeStatus('OutForDelivery'), 'Out for Delivery');
  assert.equal(humanizeLocation('DELHI, DELHI'), 'Delhi, Delhi');
});

test('all fallback kinds are formatted; Claude pipe/markdown reply reformatted', () => {
  // Conversational turns have no robotic heading; formal forwarded does.
  for (const kind of ['askAwb', 'askCompany', 'outside', 'askQuery', 'askAnotherQuery']) {
    const text = fallbackText('english', kind);
    assert.doesNotMatch(text, /^\*[^*]+\*/);
    assert.doesNotMatch(text, /\|/);
  }
  assert.match(fallbackText('english', 'forwarded'), /^\*Request Forwarded\*\n\n/);
  assert.match(fallbackText('english', 'which', ['111', '222']), /• 111\n• 222/);
  const messy = '**Current status**\nAWB 154015660001373 | Courier: Xpressbees | Status: Return to Origin InTransit | Location: Hyderabad, TELANGANA\nPlease let me know. - FR U Logistics';
  const clean = formatWhatsAppReply(messy, { greetingMode: 'none' });
  assert.doesNotMatch(clean, /\||FR U Logistics$/);
  assert.match(clean, /AWB: 154015660001373\nCourier: Xpressbees\nStatus: Return to Origin in Transit\nCurrent Location: Hyderabad, Telangana/);
});

test('greeting decision first/subsequent/customer-greets/next-day IST', () => {
  const now = new Date('2026-12-30T10:00:00+05:30').getTime();
  assert.equal(greetingDecision({ now, customerText: 'status please' }).mode, 'full');
  assert.equal(greetingDecision({ lastGreetingDate: '2026-12-30', now,
    customerText: 'status please' }).mode, 'none');
  assert.equal(greetingDecision({ lastGreetingDate: '2026-12-30', now,
    customerText: 'Hello, status please' }).mode, 'brief');
  assert.equal(greetingDecision({ lastGreetingDate: '2026-12-30',
    now: new Date('2026-12-31T00:01:00+05:30').getTime(),
    customerText: 'status please' }).mode, 'full');
  assert.doesNotMatch(formatWhatsAppReply('Hello, thank you for contacting FR U Logistics. Status is ready.',
    { greetingMode: 'none' }), /Hello|thank you/);
  assert.match(formatWhatsAppReply('Hello, thank you for contacting FR U Logistics. Status is ready.',
    { greetingMode: 'brief' }), /^Hello\.\n\nStatus is ready\./);
});

test('ticket log classification left/right/center and mismatch tag detection', () => {
  const ticket = { id: 'T1', client: 'Sooraj', phone: '919582247981', awb: '36170000000101' };
  assert.deepEqual(classifyTicketLogEntry({ from: 'customer', text: 'hi' }, ticket),
    { kind: 'customer', side: 'left', label: 'Sooraj · 919582247981' });
  assert.equal(classifyTicketLogEntry({ from: 'siya-ai', text: 'reply' }, ticket).label, 'Siya AI');
  assert.equal(classifyTicketLogEntry({ from: 'system-auto', text: 'reply' }, ticket).label, 'Auto reply');
  assert.equal(classifyTicketLogEntry({ from: 'agent', agentName: 'Priya', text: 'reply' }, ticket).label, 'Agent');
  assert.equal(classifyTicketLogEntry({ from: 'system', text: 'Status fetched for AWB 36170000000101' }, ticket).side, 'center');
  assert.equal(classifyTicketLogEntry({ text: 'Ownership mismatch for AWB 36170000000101' }, ticket).kind, 'system');
  assert.equal(isOwnershipMismatchTag('Ownership mismatch'), true);
  assert.equal(isOwnershipMismatchTag('Live secure herbal care LLP asking AYURVEDA SHAMADHAN AWB'), true);
  assert.equal(isOwnershipMismatchTag('Client: ABC Traders'), false);
});

test('ticket log filter: AWB-only, active follow-ups, other AWB excluded, no-AWB query only', () => {
  const ticket = { id: 'T101', client: 'Rep', phone: '919111111111', awb: '36170000000101',
    conversationLog: [
      { from: 'customer', text: 'Hii', at: '2026-12-30T10:00:00Z', messageId: '1' },
      { from: 'customer', text: 'I need help with tracking of shipment', at: '2026-12-30T10:01:00Z', messageId: '2' },
      { from: 'customer', text: '36170000000101 status', at: '2026-12-30T10:02:00Z', messageId: '3' },
      { from: 'system', text: 'Status fetched for AWB 36170000000101: In Transit', at: '2026-12-30T10:02:01Z' },
      { from: 'siya-ai', text: '*Shipment Status Update*\n\nAWB: 36170000000101', at: '2026-12-30T10:02:02Z', messageId: '4' },
      { from: 'customer', text: 'thank you, any update?', at: '2026-12-30T10:03:00Z', messageId: '5' },
      { from: 'customer', text: '36170000000102 status', at: '2026-12-30T10:04:00Z', messageId: '6' },
      { from: 'siya-ai', text: 'AWB: 36170000000102 status reply', at: '2026-12-30T10:04:01Z', messageId: '7' },
      { from: 'customer', text: 'what about this one?', at: '2026-12-30T10:05:00Z', messageId: '8' },
      { from: 'customer', text: 'what is the time?', at: '2026-12-30T10:06:00Z', messageId: '9' },
    ], messages: [] };
  const log = filterTicketLogEntries(ticket);
  assert.deepEqual(log.map(m => m.messageId || 'system'), ['1', '2', '3', 'system', '4', '5']);
  const noAwb = filterTicketLogEntries({ id: 'T0', awb: 'AWB pending', conversationLog: [
    { from: 'customer', text: 'My parcel is delayed', messageId: 'a' },
    { from: 'siya-ai', text: 'Please share AWB', messageId: 'b' },
    { from: 'customer', text: '36170000000101', messageId: 'c' },
  ] });
  assert.deepEqual(noAwb.map(m => m.messageId), ['a', 'b']);
});
