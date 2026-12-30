// WhatsApp auto greeting / AWB gate tests.
// Run: node --test tests/whatsapp-auto-ack.test.mjs
// File DB in temp dir + fake sender: no real WhatsApp is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-wa-ack-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI;
delete process.env.ANTHROPIC_API_KEY;

const { handleIncoming } = await import('../lib/tickets.js');
const { list } = await import('../lib/db.js');
const { decideWhatsAppAutoAck, istDateKey } = await import('../lib/whatsapp-auto-ack-core.js');

const sent = [];
const sender = async ({ to, message }) => {
  sent.push({ to, message });
  return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.out.' + sent.length };
};
const opts = (now, extra = {}) => ({ autoAckEnabled: true, whatsappSender: sender, now, ...extra });
const wa = (phone, text, id, type = 'text') => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ wa_id: phone, profile: { name: 'Test Customer' } }],
    messages: [{ from: phone, id, type,
      ...(type === 'text' ? { text: { body: text } } : { image: { caption: text } }) }],
  } }] }],
});
const T = (s) => new Date(s).getTime();

test('pure decision + IST boundary', () => {
  assert.equal(istDateKey(T('2026-12-29T18:29:00Z')), '2026-12-29'); // 23:59 IST
  assert.equal(istDateKey(T('2026-12-29T18:31:00Z')), '2026-12-30'); // 00:01 IST next day
  assert.equal(decideWhatsAppAutoAck(null, []).autoKind, 'ask_awb');
  assert.equal(decideWhatsAppAutoAck(null, ['36170000000001']).autoKind, 'greeting_noted');
  assert.equal(decideWhatsAppAutoAck({ firstMessageAt: 'x', notedAwbs: ['36170000000001'] },
    ['36170000000001']).autoKind, '');
});

test('first with AWB: ticket + greeting; same AWB repeat no spam; new AWB noted once', async () => {
  const phone = '919111111111';
  const r1 = await handleIncoming(wa(phone, 'Hi delay AWB 36170000000001', 'wamid.1'),
    'WhatsApp', opts(T('2026-12-29T10:00:00+05:30')));
  assert.ok(r1.ticketId);
  assert.match(sent.at(-1).message, /^Hello, thank you for contacting FR U Logistics\.\n\n\*Request Noted\*\n\nAWB: 36170000000001/);
  const before = sent.length;
  const r2 = await handleIncoming(wa(phone, 'please check 36170000000001 again', 'wamid.2'),
    'WhatsApp', opts(T('2026-12-29T11:00:00+05:30')));
  assert.equal(r2.ticketId, r1.ticketId);
  assert.equal(sent.length, before); // same AWB: no auto spam
  const r3 = await handleIncoming(wa(phone, 'also 15400000000002 delayed', 'wamid.3'),
    'WhatsApp', opts(T('2026-12-29T12:00:00+05:30')));
  assert.ok(r3.ticketId);
  assert.equal(sent.at(-1).message,
    '*Request Noted*\n\nAWB: 15400000000002\n\nWe will resolve this as soon as possible and update you.');
  // duplicate webhook: no ticket, no auto
  const dup = await handleIncoming(wa(phone, 'also 15400000000002 delayed', 'wamid.3'),
    'WhatsApp', opts(T('2026-12-29T12:01:00+05:30')));
  assert.equal(dup.duplicate, true);
  assert.equal(sent.length, before + 1);
});

test('first no AWB: ask + no ticket; later AWB creates ticket with pending context + noted', async () => {
  const phone = '919222222222';
  const ticketsBefore = (await list('tickets')).length;
  const r1 = await handleIncoming(wa(phone, 'Hello good morning', 'wamid.10'),
    'WhatsApp', opts(T('2026-12-29T09:00:00+05:30')));
  assert.equal(r1.ticketCreated, false);
  assert.equal((await list('tickets')).length, ticketsBefore);
  assert.match(sent.at(-1).message, /Please share your AWB/);
  const before = sent.length;
  const r2 = await handleIncoming(wa(phone, 'my parcel is late', 'wamid.11'),
    'WhatsApp', opts(T('2026-12-29T09:05:00+05:30')));
  assert.equal(r2.ticketCreated, false);
  assert.equal(sent.length, before); // no repeated ask
  const r3 = await handleIncoming(wa(phone, 'AWB 36170000000009 not delivered', 'wamid.12'),
    'WhatsApp', opts(T('2026-12-29T09:10:00+05:30')));
  assert.ok(r3.ticketId);
  assert.match(sent.at(-1).message, /^\*Request Noted\*\n\nAWB: 36170000000009/);
  const ticket = (await list('tickets')).find(t => t.id === r3.ticketId);
  assert.ok(ticket.messages.some(m => m.text === 'Hello good morning'));
  assert.ok(ticket.messages.some(m => m.text === 'my parcel is late'));
  // subsequent no-AWB appends to open ticket, no auto, no new ticket
  const count = (await list('tickets')).length;
  const sentBefore = sent.length;
  const r4 = await handleIncoming(wa(phone, 'any update?', 'wamid.13'),
    'WhatsApp', opts(T('2026-12-29T09:20:00+05:30')));
  assert.equal(r4.ticketId, r3.ticketId);
  assert.equal((await list('tickets')).length, count);
  assert.equal(sent.length, sentBefore);
});

test('multi-AWB first message: multi queue + greeting lists all', async () => {
  const phone = '919333333333';
  const r = await handleIncoming(wa(phone, '36170000000021 and 36170000000022 delayed', 'wamid.20'),
    'WhatsApp', opts(T('2026-12-29T10:00:00+05:30')));
  assert.equal(r.queueSection, 'multi-awb');
  assert.match(sent.at(-1).message, /AWBs: 36170000000021 and 36170000000022/);
});

test('media caption without AWB: pending, ask once', async () => {
  const phone = '919444444444';
  const r = await handleIncoming(wa(phone, '', 'wamid.30', 'image'),
    'WhatsApp', opts(T('2026-12-29T10:00:00+05:30')));
  assert.equal(r.ticketCreated, false);
  assert.match(sent.at(-1).message, /Please share your AWB/);
});

test('feature OFF: current behaviour (no-AWB WhatsApp ticket, no auto)', async () => {
  const phone = '919555555555';
  const before = sent.length;
  const r = await handleIncoming(wa(phone, 'Hello', 'wamid.40'), 'WhatsApp',
    opts(T('2026-12-29T10:00:00+05:30'), { autoAckEnabled: false }));
  assert.ok(r.ticketId);
  assert.equal(r.queueSection, 'no-awb');
  assert.equal(sent.length, before);
});

test('email unaffected: no-AWB email still creates No-AWB ticket, no WhatsApp auto', async () => {
  const before = sent.length;
  const r = await handleIncoming({ from: 'Client <client@example.com>', subject: 'Help',
    text: 'Hello, need help with my shipment', messageId: 'mail-1' }, 'Email',
    opts(T('2026-12-29T10:00:00+05:30')));
  assert.ok(r.ticketId);
  assert.equal(r.queueSection, 'no-awb');
  assert.equal(sent.length, before);
});

test('next IST day is first again', async () => {
  const phone = '919111111111';
  const r = await handleIncoming(wa(phone, 'Hi again 36170000000001', 'wamid.50'),
    'WhatsApp', opts(T('2026-12-30T09:00:00+05:30')));
  assert.ok(r.ticketId);
  assert.match(sent.at(-1).message, /^Hello, thank you/);
});

test('auto send failure: ticket still saved, webhook result ok', async () => {
  const phone = '919666666666';
  const failing = async () => { throw new Error('Meta down'); };
  const r = await handleIncoming(wa(phone, 'AWB 36170000000031 delayed', 'wamid.60'),
    'WhatsApp', opts(T('2026-12-29T10:00:00+05:30'), { whatsappSender: failing }));
  assert.equal(r.ok, true);
  assert.ok(r.ticketId);
  assert.equal(r.autoAck.status, 'failed');
});
