// Permanent lot deletion + Clear Trash + WhatsApp Conversations tests.
// Run: node --test tests/lot-conversations.test.mjs
// Temp file DB + fake sender: no real WhatsApp/mail is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-lot-conv-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI;
delete process.env.ANTHROPIC_API_KEY;

const { list, insert, get } = await import('../lib/db.js');
const { handleIncoming } = await import('../lib/tickets.js');
const { removeAwbLot, previewRemoveAwbLot, clearTrash, classifyLotTickets } =
  await import('../lib/awb.js');
const { recordConversationMessage, getConversation, listConversations,
  setConversationClientTags, clearConversationHistory,
  backfillWhatsAppConversations, sendConversationReply, capConversationMessages } =
  await import('../lib/conversations.js');

const mgr = { id: 'u-mgr', name: 'Mgr', email: 'mgr@fru.local', role: 'manager' };
const agent = { id: 'u-ag', name: 'Agent', email: 'ag@fru.local', role: 'agent' };
const ticket = (id, extra = {}) => ({ id, channel: 'Email', client: 'C', phone: '', email: '',
  awb: 'AWB pending', awbs: [], queueSection: 'main', category: 'General Support',
  status: 'Waiting', messages: [], history: [], notes: [], deletedAt: '', ignoredAt: '',
  createdAt: '2026-12-30T00:00:00.000Z', updatedAt: '2026-12-30T00:00:00.000Z', ...extra });

test('classify: only all-lot-AWB tickets permanently delete; multi-lot kept; no-AWB untouched', () => {
  const lot = ['36170000000001', '36170000000002'];
  const rows = [
    ticket('T1', { awb: '36170000000001' }),
    ticket('T2', { awb: '36170000000001', awbs: ['36170000000001', '36170000000002'], status: 'Sent' }),
    ticket('T3', { awb: '36170000000001', awbs: ['36170000000001', '15400000000009'] }),
    ticket('T4', { awb: 'AWB pending', queueSection: 'no-awb' }),
    ticket('T5', { proactiveAwb: '3617-0000-0000-02', awb: '36170000000002', deletedAt: 'x' }),
  ];
  const c = classifyLotTickets(rows, lot);
  assert.deepEqual(c.toDelete.map(t => t.id), ['T1', 'T2', 'T5']); // incl. already-trashed
  assert.deepEqual(c.keptMultiLot.map(t => t.id), ['T3']);
  assert.deepEqual(c.alreadyTrashed.map(t => t.id), ['T5']);
});

test('remove lot: sent/closed/ignored permanently deleted, multi-lot kept+stripped, preview counts', async () => {
  await insert('awb_uploads', { id: 'lot1', fileName: 'lot1.xlsx', at: '2026-12-30T00:00:00.000Z',
    inserted: 2, duplicates: 0, errorCount: 0, awbs: ['36170000000011', '36170000000012'] });
  await insert('awb_master', { id: 'awb-36170000000011', awb: '36170000000011', batchId: 'lot1' });
  await insert('awb_master', { id: 'awb-36170000000012', awb: '36170000000012', batchId: 'lot1' });
  await insert('tickets', ticket('LT-sent', { awb: '36170000000011', status: 'Sent' }));
  await insert('tickets', ticket('LT-closed', { awb: '36170000000012', status: 'Closed' }));
  await insert('tickets', ticket('LT-ignored', { awb: '36170000000011', ignoredAt: '2026-12-30T01:00:00.000Z' }));
  await insert('tickets', ticket('LT-multi', { awb: '36170000000011',
    awbs: ['36170000000011', '15400000000099'], queueSection: 'multi-awb' }));
  await insert('tickets', ticket('LT-noawb', { queueSection: 'no-awb', status: 'Waiting for AWB' }));

  const pv = await previewRemoveAwbLot('lot1');
  assert.equal(pv.lotAwbCount, 2);
  assert.equal(pv.ticketsToDelete, 3);
  assert.equal(pv.ticketsKeptMultiLot, 1);

  const r = await removeAwbLot('lot1', mgr);
  assert.equal(r.removedRows, 2);
  assert.equal(r.ticketsDeleted, 3);
  assert.equal(r.ticketsKeptMultiLot, 1);
  for (const id of ['LT-sent', 'LT-closed', 'LT-ignored']) {
    assert.equal(await get('tickets', id), null, id + ' permanently deleted, not Trash');
  }
  const multi = await get('tickets', 'LT-multi');
  assert.equal(multi.deletedAt, '');
  assert.deepEqual(multi.awbs, ['15400000000099']);
  assert.equal(multi.awb, '15400000000099');
  assert.equal((await get('tickets', 'LT-noawb')).deletedAt, '');
});

test('clear trash: agent blocked; manager clears only trashed, ignored/active kept', async () => {
  await insert('tickets', ticket('CT-ignored', { ignoredAt: '2026-12-30T01:00:00.000Z' }));
  await insert('tickets', ticket('CT-active', {}));
  await insert('tickets', ticket('CT-trashed', { deletedAt: '2026-12-30T02:00:00.000Z' }));
  const denied = await clearTrash(agent);
  assert.equal(denied.status, 403);
  assert.ok(await get('tickets', 'CT-trashed')); // still there
  const r = await clearTrash(mgr);
  assert.ok(r.cleared >= 1);
  assert.equal(await get('tickets', 'CT-trashed'), null);
  assert.ok(await get('tickets', 'CT-ignored'));
  assert.ok(await get('tickets', 'CT-active'));
  assert.ok(await get('tickets', 'LT-multi'));
});

test('conversation cap 200 + dedupe by message id', async () => {
  const phone = '919777777777';
  for (let i = 1; i <= 205; i++) {
    await recordConversationMessage({ phone, name: 'Cap Client', direction: 'in',
      text: 'msg ' + i, messageId: 'cap.' + i,
      at: new Date(Date.UTC(2026, 11, 30, 0, i)).toISOString() });
  }
  await recordConversationMessage({ phone, direction: 'in', text: 'msg 205',
    messageId: 'cap.205', at: new Date(Date.UTC(2026, 11, 30, 3, 25)).toISOString() });
  const conv = await getConversation(phone);
  assert.equal(conv.messages.length, 200);
  assert.equal(conv.messages[0].text, 'msg 6');
  assert.equal(conv.messages.at(-1).text, 'msg 205');
  assert.equal(capConversationMessages(conv.messages).length, 200);
});

const sent = [];
const sender = async ({ to, message }) => {
  sent.push({ to, message });
  return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.out.' + sent.length };
};
const wa = (phone, text, id) => ({ object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ wa_id: phone, profile: { name: 'Conv Customer' } }],
    messages: [{ from: phone, id, type: 'text', text: { body: text } }] } }] }] });

test('incoming no-AWB pending + auto ask recorded; later AWB + noted recorded', async () => {
  const phone = '919888888888';
  const opts = (now) => ({ autoAckEnabled: true, whatsappSender: sender, now });
  const r1 = await handleIncoming(wa(phone, 'Hello', 'conv.1'), 'WhatsApp',
    opts(new Date('2026-12-30T09:00:00+05:30').getTime()));
  assert.equal(r1.ticketCreated, false);
  let conv = await getConversation(phone);
  assert.deepEqual(conv.messages.map(m => [m.direction, m.source]),
    [['in', 'customer'], ['out', 'auto']]);
  const r2 = await handleIncoming(wa(phone, 'AWB 36170000000041 delayed', 'conv.2'), 'WhatsApp',
    opts(new Date('2026-12-30T09:05:00+05:30').getTime()));
  assert.ok(r2.ticketId);
  conv = await getConversation(phone);
  assert.equal(conv.messages.length, 4);
  assert.equal(conv.messages[2].ticketId, r2.ticketId);
  assert.match(conv.messages[3].text, /^\*Request Noted\*\n\nAWB: 36170000000041/);
  assert.ok(conv.awbs.includes('36170000000041'));
  // search by AWB / phone / name
  assert.ok((await listConversations({ q: '36170000000041' })).some(c => c.phone === phone));
  assert.ok((await listConversations({ q: 'Conv Customer' })).some(c => c.phone === phone));
});

test('delivery status updates conversation outgoing message', async () => {
  const phone = '919888888888';
  const convBefore = await getConversation(phone);
  const outId = convBefore.messages.at(-1).id;
  assert.ok(outId);
  await handleIncoming({ entry: [{ changes: [{ value: { statuses: [
    { id: outId, status: 'read', timestamp: '1767060000', recipient_id: phone }] } }] }] },
    'WhatsApp', {});
  const conv = await getConversation(phone);
  assert.equal(conv.messages.at(-1).status, 'read');
});

test('backfill from tickets/whatsapp_days dedupes on repeat', async () => {
  const phone = '919999999999';
  await insert('tickets', ticket('BF1', { channel: 'WhatsApp', phone, client: 'Backfill Client',
    awb: '36170000000051', awbs: ['36170000000051'], sentMessage: 'Agent backfill reply',
    outgoingMessageId: 'bf.out.1', deliveryStatus: 'delivered',
    messages: [{ from: 'customer', text: 'Backfill hello 36170000000051',
      at: '2026-12-29T10:00:00.000Z', messageId: 'bf.in.1' }],
    history: [{ at: '2026-12-29T10:05:00.000Z', actor: 'a@fru.local', action: 'reply-sent', details: 'x' }] }));
  await insert('whatsapp_days', { id: phone + '_2026-12-29', phone, name: 'Backfill Client',
    dateIst: '2026-12-29',
    pendingMessages: [{ from: 'customer', text: 'Pending hello',
      at: '2026-12-29T09:00:00.000Z', messageId: 'bf.pending.1' }],
    autoReplies: [{ at: '2026-12-29T09:00:05.000Z', kind: 'ask_awb',
      text: 'Please share AWB', status: 'sent', outgoingMessageId: 'bf.auto.1', ticketId: '' }] });
  await backfillWhatsAppConversations();
  const first = await getConversation(phone);
  assert.equal(first.messages.length, 4);
  await backfillWhatsAppConversations();
  const second = await getConversation(phone);
  assert.equal(second.messages.length, 4); // no duplicates
});

test('conversation reply: fake sender, appends open ticket, 24h guard', async () => {
  const phone = '919888888888';
  const now = new Date('2026-12-30T10:00:00+05:30').getTime();
  const before = (await list('tickets')).find(t => t.phone === phone && !t.deletedAt);
  const statusBefore = before.status;
  const r = await sendConversationReply({ phone, message: 'We are checking now.',
    user: agent, sender, now });
  assert.equal(r.ticketId, before.id);
  const after = await get('tickets', before.id);
  assert.equal(after.status, statusBefore); // status unchanged
  assert.ok(after.messages.some(m => m.from === 'agent' && m.text === 'We are checking now.'));
  const conv = await getConversation(phone);
  assert.equal(conv.messages.at(-1).text, 'We are checking now.');
  assert.equal(conv.messages.at(-1).source, 'agent');
  // 25h after last incoming: template required, sender not called
  const sentBefore = sent.length;
  await assert.rejects(
    sendConversationReply({ phone, message: 'late', user: agent, sender,
      now: now + 25 * 3600 * 1000 }),
    /template message is required/);
  assert.equal(sent.length, sentBefore);
});

test('multi-tags: search by any tag, delete history preserves all tags', async () => {
  const phone = '919666666667';
  await insert('awb_master', { id:'awb-36170000000701', awb:'36170000000701', client:'ABC Traders', vendor:'Delhivery' });
  await insert('awb_master', { id:'awb-36170000000702', awb:'36170000000702', client:'XYZ Exports', vendor:'Delhivery' });
  await recordConversationMessage({ phone, name:'Multi Tag Client', direction:'in',
    text:'hello', messageId:'mt.1' });
  const tagged = await setConversationClientTags(phone,
    ['Master Access', 'ABC Traders', 'XYZ Exports'], mgr);
  assert.deepEqual(tagged.clientTags, ['Master Access', 'ABC Traders', 'XYZ Exports']);
  assert.equal(tagged.clientTag, 'ABC Traders');
  assert.ok((await listConversations({ q:'XYZ Exports' })).some(c => c.phone === phone));
  assert.ok((await listConversations({ q:'Master Access' })).some(c => c.phone === phone));
  await assert.rejects(() => setConversationClientTags(phone, ['ABC Traders'], agent),
    /Only Admin\/Manager/);
  const cleared = await clearConversationHistory(phone, mgr);
  assert.deepEqual(cleared.clientTags, ['Master Access', 'ABC Traders', 'XYZ Exports']);
  const conv = await getConversation(phone);
  assert.equal(conv.messages.length, 0);
  assert.deepEqual(conv.clientTags, ['Master Access', 'ABC Traders', 'XYZ Exports']);
});
