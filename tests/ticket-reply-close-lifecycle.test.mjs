// Part A: ticket reply + close lifecycle.
// Pure lifecycle helpers + incoming reopen integration (WhatsApp
// non-AI, Email, auto-ack gate, Siya AI) on a temp file DB with fake
// Claude/courier/sender. No real WhatsApp/email is sent. Route/UI
// behaviour is asserted by wiring checks (repo pattern: routes use the
// Next @/ alias and cannot be imported by node --test directly).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-lifecycle-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI; delete process.env.ANTHROPIC_API_KEY;

const { insert, get, list, update } = await import('../lib/db.js');
const { handleIncoming } = await import('../lib/tickets.js');
const { ticketRecipientLine, hasSubstantiveCustomerReply, canCloseTicket,
  closeTicketBlockReason, replyOutcomeStatus, reopenPatch,
  queueSectionForAwbs, CLOSE_NEEDS_REPLY_MESSAGE } =
  await import('../lib/ticket-lifecycle.js');
const { getConversation, recordConversationMessage, setConversationClientTags } =
  await import('../lib/conversations.js');

const read = (rel) => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const wa = (phone, text, id, name = 'Cust One') => ({ object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ wa_id: phone, profile: { name } }],
    messages: [{ from: phone, id, type: 'text', text: { body: text } }] } }] }] });
let seq = 0;
const baseTicket = (over = {}) => ({
  id: 'T-LC-' + (++seq), channel: 'WhatsApp', client: 'Cust One',
  phone: '919800000001', email: '', subject: '', threadId: '',
  awb: '36170000000201', awbs: ['36170000000201'], awbCount: 1,
  queueSection: 'main', partner: 'Delhivery', serviceType: 'C2C',
  category: 'Delay / Stuck', confidence: 90, tags: [], priority: 'Normal',
  message: 'delayed', summary: 'delayed', assigneeId: '', status: 'Waiting',
  source: 'WhatsApp webhook',
  messages: [{ from: 'customer', text: 'AWB 36170000000201 delayed',
    at: '2027-01-01T10:00:00.000Z', messageId: 'seed.' + seq,
    awb: '36170000000201', awbs: ['36170000000201'] }],
  conversationLog: [], notes: [], shipment: null, sentMessage: '',
  deletedAt: '', ignoredAt: '', ignoredBy: '', ignoreReason: '',
  closedAt: '', completedBy: '', history: [],
  createdAt: '2027-01-01T10:00:00.000Z', updatedAt: '2027-01-01T10:00:00.000Z',
  replyWindowExpiresAt: '', ...over,
});
const agentReply = { from: 'agent', source: 'agent', senderLabel: 'Agent',
  text: 'Your shipment is in transit and will be delivered tomorrow.',
  at: '2027-01-01T11:00:00.000Z', messageId: 'wamid.agent.1',
  deliveryStatus: 'read' };

test('recipient To line: WhatsApp name+phone, Email name+email address', () => {
  assert.equal(ticketRecipientLine({ channel: 'WhatsApp', client: 'Asha',
    phone: '919876543210', email: 'asha@example.com' }),
    'To: Asha · 919876543210');
  assert.equal(ticketRecipientLine({ channel: 'Email', client: 'Asha',
    phone: '919876543210', email: 'asha@example.com' }),
    'To: Asha · asha@example.com');
  assert.equal(ticketRecipientLine({ channel: 'Booking Form', client: 'Asha',
    pickup: { email: 'asha@example.com', mobile: '919876543210',
      address: 'Some postal address' } }),
    'To: Asha · asha@example.com · 919876543210');
});

test('close rule: substantive Agent/Siya only; auto/ask/system excluded; proactive exempt', () => {
  const t = (messages, over = {}) => ({ status: 'Waiting', messages,
    conversationLog: messages, history: [], ...over });
  assert.equal(hasSubstantiveCustomerReply(t([agentReply])), true);
  assert.equal(canCloseTicket(t([agentReply])), true);
  assert.equal(hasSubstantiveCustomerReply(t([{ from: 'siya-ai', source: 'ai',
    senderLabel: 'Siya AI', text: 'AWB: 36170000000201\nStatus: In Transit',
    deliveryStatus: 'sent' }])), true);
  // Auto greeting / noted / ask-AWB / system never count.
  for (const entry of [
    { from: 'system-auto', source: 'auto', senderLabel: 'Auto reply',
      text: 'Hello, thank you for contacting FR U Logistics.\n\n*Request Noted*\n\nAWB: 36170000000201\n\nWe will check and resolve this, and update you soon.' },
    { from: 'system-auto', source: 'auto', text: '*Request Noted*\n\nAWB: 36170000000201\n\nWe will resolve this as soon as possible and update you.' },
    { from: 'agent', source: 'ask_awb', kind: 'ask_awb', senderLabel: 'Agent',
      text: 'Hello, thank you for contacting FR U Logistics. Please share your airway bill / AWB number so our support team can check your shipment and help you.' },
    { from: 'system', text: 'Status fetched for AWB 36170000000201: In Transit' },
    { from: 'agent', source: 'agent', text: 'failed reply', deliveryStatus: 'failed' },
    { from: 'siya-ai', source: 'ai', text: 'failed ai', deliveryStatus: 'failed' },
    { from: 'customer', text: 'any update?' },
  ]) {
    assert.equal(hasSubstantiveCustomerReply(t([entry])), false, entry.text);
    assert.equal(canCloseTicket(t([entry])), false, entry.text);
    assert.equal(closeTicketBlockReason(t([entry])), CLOSE_NEEDS_REPLY_MESSAGE);
  }
  // Legacy sentMessage + reply-sent history counts; ask-AWB text does not.
  assert.equal(hasSubstantiveCustomerReply({ status: 'Sent',
    sentMessage: 'Delivered tomorrow', messages: [], conversationLog: [],
    history: [{ action: 'reply-sent' }] }), true);
  assert.equal(hasSubstantiveCustomerReply({ status: 'Waiting',
    sentMessage: 'Please share your AWB / tracking number so we can check',
    messages: [], conversationLog: [],
    history: [{ action: 'ask-awb-sent' }] }), false);
  // Proactive exempt even with only a system alert entry.
  const proactive = t([{ from: 'system', text: 'PROACTIVE AWB WATCH' }],
    { queueSection: 'proactive', proactive: true, channel: 'AWB Watch' });
  assert.equal(canCloseTicket(proactive), true);
  assert.equal(canCloseTicket({ ...proactive, status: 'Closed' }), false);
  assert.equal(canCloseTicket(t([agentReply], { deletedAt: 'x' })), false);
  assert.equal(canCloseTicket(t([agentReply], { ignoredAt: 'x' })), false);
});

test('reply outcome + reopen patch + queue sections', () => {
  assert.equal(replyOutcomeStatus({ status: 'Waiting' }), 'Sent');
  assert.equal(replyOutcomeStatus({ status: 'Closed' }), 'Sent');
  assert.equal(replyOutcomeStatus({ status: 'Waiting' }, { closeAfterReply: true }), 'Closed');
  assert.equal(replyOutcomeStatus({ status: 'Waiting for AWB' }, { kind: 'ask_awb' }),
    'Waiting for AWB');
  assert.equal(replyOutcomeStatus({ status: 'Waiting', queueSection: 'proactive',
    proactive: true }), 'Waiting');
  assert.equal(queueSectionForAwbs(['A']), 'main');
  assert.equal(queueSectionForAwbs(['A', 'B']), 'multi-awb');
  assert.equal(queueSectionForAwbs([]), 'no-awb');
  const patch = reopenPatch({ status: 'Closed', tags: ['Resolved by Siya AI'],
    reopenCount: 1, sentMessage: 'old', closedAt: 'x', completedBy: 'u1' },
    { now: '2027-01-02T10:00:00.000Z', queueSection: 'main', awbs: ['36170000000201'] });
  assert.equal(patch.status, 'Waiting');
  assert.deepEqual(patch.tags, ['Reopened']);
  assert.equal(patch.reopenCount, 2);
  assert.equal(patch.closedAt, ''); assert.equal(patch.completedBy, '');
  assert.equal(patch.sentMessage, ''); assert.equal(patch.sentAt, '');
});

test('WhatsApp non-AI: Sent and Closed same-AWB tickets reopen, no duplicate', async () => {
  const phone = '919800000011';
  const sent = baseTicket({ phone, status: 'Sent', sentMessage: 'old reply',
    sentAt: '2027-01-01T11:00:00.000Z', sentBy: 'u-ag',
    messages: [{ from: 'customer', text: 'delayed', at: '2027-01-01T10:00:00.000Z',
      messageId: 'lc.wa.0', awbs: ['36170000000201'] }, agentReply],
    conversationLog: [agentReply] });
  await insert('tickets', sent);
  const r1 = await handleIncoming(wa(phone, 'AWB 36170000000201 still delayed, any update?', 'lc.wa.1'),
    'WhatsApp', { whatsappAiEnabled: false, autoAckEnabled: false });
  assert.equal(r1.ticketId, sent.id);
  assert.equal(r1.reopened, true);
  assert.equal(r1.action, 'ticket_reopened');
  let t = await get('tickets', sent.id);
  assert.equal(t.status, 'Waiting');
  assert.equal(t.queueSection, 'main');
  assert.ok(t.tags.includes('Reopened'));
  assert.equal(t.sentMessage, ''); assert.equal(t.sentAt, '');
  // Full logs preserved + new customer message appended to both logs.
  assert.ok(t.messages.some(m => m.messageId === 'wamid.agent.1'));
  assert.ok(t.messages.some(m => m.messageId === 'lc.wa.1'));
  assert.ok(t.conversationLog.some(m => m.messageId === 'lc.wa.1'));
  assert.ok(t.history.some(h => h.action === 'ticket-reopened'));
  assert.equal((await list('tickets')).filter(x =>
    x.phone === phone && x.awb === '36170000000201').length, 1);

  // Close it (with substantive reply on log), then a new message reopens.
  await update('tickets', sent.id, { status: 'Closed',
    closedAt: '2027-01-01T12:00:00.000Z', completedBy: 'u-ag', closedBy: 'u-ag' });
  const r2 = await handleIncoming(wa(phone, '36170000000201 not delivered yet', 'lc.wa.2'),
    'WhatsApp', { whatsappAiEnabled: false, autoAckEnabled: false });
  assert.equal(r2.ticketId, sent.id);
  assert.equal(r2.reopened, true);
  t = await get('tickets', sent.id);
  assert.equal(t.status, 'Waiting');
  assert.equal(t.closedAt, ''); assert.equal(t.completedBy, '');
  assert.equal(t.reopenCount, 2);
});

test('Email: Closed main reopens; multi and no-AWB queues reopen correctly', async () => {
  const email = 'cust-multi@example.com';
  const closed = baseTicket({ channel: 'Email', phone: '', email,
    client: 'Mail Cust', status: 'Closed', closedAt: '2027-01-01T12:00:00.000Z',
    completedBy: 'u-ag', awb: '36170000000202', awbs: ['36170000000202'] });
  await insert('tickets', closed);
  const r = await handleIncoming({ from: `Mail Cust <${email}>`,
    subject: 'Re: AWB 36170000000202', text: 'AWB 36170000000202 still not delivered',
    messageId: 'lc.mail.1' }, 'Email', {});
  assert.equal(r.ticketId, closed.id);
  assert.equal(r.reopened, true);
  let t = await get('tickets', closed.id);
  assert.equal(t.status, 'Waiting'); assert.equal(t.queueSection, 'main');
  assert.ok(t.tags.includes('Reopened'));

  // Multi-AWB Sent ticket reopens into Multi-AWB Queue.
  const multi = baseTicket({ channel: 'Email', phone: '', email: 'multi@example.com',
    status: 'Sent', queueSection: 'multi-awb',
    awb: '36170000000203', awbs: ['36170000000203', '15400000000204'], awbCount: 2 });
  await insert('tickets', multi);
  const rm = await handleIncoming({ from: 'multi@example.com',
    subject: 'Update', messageId: 'lc.mail.2',
    text: 'Please update 36170000000203 and 15400000000204 both delayed' }, 'Email', {});
  assert.equal(rm.ticketId, multi.id);
  assert.equal(rm.queueSection, 'multi-awb');
  t = await get('tickets', multi.id);
  assert.equal(t.status, 'Waiting'); assert.equal(t.queueSection, 'multi-awb');
  assert.deepEqual(t.awbs, ['36170000000203', '15400000000204']);

  // No-AWB Closed email ticket reopens into No-AWB Queue.
  const noAwb = baseTicket({ channel: 'Email', phone: '', email: 'noawb@example.com',
    status: 'Closed', queueSection: 'no-awb', awb: 'AWB pending', awbs: [], awbCount: 0 });
  await insert('tickets', noAwb);
  const rn = await handleIncoming({ from: 'noawb@example.com', subject: 'Help',
    text: 'My parcel is delayed, please help', messageId: 'lc.mail.3' }, 'Email', {});
  assert.equal(rn.ticketId, noAwb.id);
  assert.equal(rn.queueSection, 'no-awb');
  t = await get('tickets', noAwb.id);
  assert.equal(t.status, 'Waiting'); assert.equal(t.queueSection, 'no-awb');
  assert.ok(t.tags.includes('Reopened'));
});

test('cross-channel same identity + AWB reopens one ticket', async () => {
  const phone = '919800000016';
  const closed = baseTicket({ channel: 'Email', phone, email: 'cross@example.com',
    status: 'Closed', closedAt: '2027-01-01T12:00:00.000Z', completedBy: 'u-ag',
    awb: '36170000000209', awbs: ['36170000000209'] });
  await insert('tickets', closed);
  const r = await handleIncoming(wa(phone, 'AWB 36170000000209 any update?', 'lc.cross.1'),
    'WhatsApp', { whatsappAiEnabled: false, autoAckEnabled: false });
  assert.equal(r.ticketId, closed.id);
  assert.equal(r.reopened, true);
  const t = await get('tickets', closed.id);
  assert.equal(t.status, 'Waiting');
  assert.equal(t.channel, 'WhatsApp'); // reply goes to latest channel
  assert.ok(t.tags.includes('Reopened'));
});

test('deleted/ignored/proactive never auto-reopen or merge', async () => {
  const phone = '919800000012';
  const awb = '36170000000205';
  for (const over of [
    { status: 'Closed', deletedAt: '2027-01-01T12:00:00.000Z' },
    { status: 'Sent', ignoredAt: '2027-01-01T12:00:00.000Z' },
    { status: 'Closed', queueSection: 'proactive', proactive: true,
      channel: 'AWB Watch', source: 'AWB Watch' },
  ]) {
    await insert('tickets', baseTicket({ phone, awb, awbs: [awb], ...over }));
  }
  const before = (await list('tickets')).filter(t => t.awb === awb).length;
  const r = await handleIncoming(wa(phone, `AWB ${awb} delayed please help`, 'lc.wa.3'),
    'WhatsApp', { whatsappAiEnabled: false, autoAckEnabled: false });
  const rows = (await list('tickets')).filter(t => t.awb === awb);
  assert.equal(rows.length, before + 1); // fresh customer ticket
  const fresh = await get('tickets', r.ticketId);
  assert.equal(fresh.status, 'Waiting');
  assert.equal(fresh.queueSection, 'main');
  assert.ok(!fresh.tags.includes('Reopened'));
  for (const row of rows.filter(x => x.id !== r.ticketId)) {
    assert.ok(['Sent', 'Closed'].includes(row.status), row.id);
  }
});

test('auto-ack gate: Sent No-AWB ticket reopens on new no-AWB message', async () => {
  const phone = '919800000013';
  const sent = baseTicket({ phone, status: 'Sent', queueSection: 'no-awb',
    awb: 'AWB pending', awbs: [], awbCount: 0, sentMessage: 'We are checking' });
  await insert('tickets', sent);
  const sender = async () => ({ mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.auto.1' });
  const r = await handleIncoming(wa(phone, 'Hello, my parcel is late', 'lc.auto.1'),
    'WhatsApp', { whatsappAiEnabled: false, autoAckEnabled: true,
      whatsappSender: sender, now: new Date('2027-01-02T10:00:00+05:30').getTime() });
  assert.equal(r.ticketId, sent.id);
  assert.equal(r.reopened, true);
  const t = await get('tickets', sent.id);
  assert.equal(t.status, 'Waiting');
  assert.equal(t.queueSection, 'no-awb');
  assert.ok(t.tags.includes('Reopened'));
  assert.ok(t.messages.some(m => m.messageId === 'lc.auto.1'));
});

// ---- Siya AI reopen + complaint gate ----
const aiSent = [];
const aiSender = async ({ to, message }) => { aiSent.push({ to, message });
  return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.ai.' + aiSent.length }; };
const claudeCaller = async ({ prompt }) => {
  const data = JSON.parse(prompt);
  return { success: true, model: 'fake-claude',
    text: JSON.stringify({ reply: data.requiredMeaning,
      intent: data.requiredAction, confidence: 95 }),
    usage: { inputTokens: 10, outputTokens: 5 } };
};
const courierTracker = async (awb, row) => ({ found: true,
  courierPartner: row?.vendor || 'Delhivery', status: 'In Transit',
  location: 'Delhi Hub', expectedDate: '2027-01-05',
  scanTime: '2027-01-02T08:00:00.000Z' });
const aiOpts = (now) => ({ whatsappAiEnabled: true, whatsappSender: aiSender,
  claudeCaller, courierTracker, now });

test('Siya AI: Closed status ticket reopens same ticket, no duplicate', async () => {
  await insert('awb_master', { id: 'awb-36170000000206', awb: '36170000000206',
    client: 'ABC Traders', vendor: 'Delhivery', serviceType: 'C2C', status: '', stage: 'Unknown' });
  const phone = '919800000014';
  const closed = baseTicket({ phone, status: 'Closed', aiTicketKind: 'status',
    closedAt: '2027-01-01T12:00:00.000Z', completedBy: 'u-ag',
    awb: '36170000000206', awbs: ['36170000000206'],
    tags: ['WhatsApp AI', 'Resolved by Siya AI'], aiResolvedBySiya: true });
  await insert('tickets', closed);
  const r = await handleIncoming(wa(phone, 'Status of AWB 36170000000206 please', 'lc.ai.1'),
    'WhatsApp', aiOpts(new Date('2027-01-02T11:00:00+05:30').getTime()));
  assert.equal(r.ticketId, closed.id);
  assert.equal(r.reopened, true);
  const t = await get('tickets', closed.id);
  assert.equal(t.status, 'Waiting');
  assert.equal(t.queueSection, 'main');
  assert.ok(t.tags.includes('Reopened'));
  assert.equal(t.closedAt, '');
  assert.ok(t.messages.some(m => m.messageId === 'lc.ai.1'));
  assert.ok(t.messages.some(m => m.from === 'siya-ai'));
  assert.equal((await list('tickets')).filter(x =>
    x.phone === phone && x.awb === '36170000000206').length, 1);
});

test('Siya AI complaint gate: mismatch does not reopen complaint ticket; status can reopen status ticket', async () => {
  await insert('awb_master', { id: 'awb-15400000000207', awb: '15400000000207',
    client: 'XYZ Exports', vendor: 'Xpressbees', serviceType: 'C2C', status: '', stage: 'Unknown' });
  await insert('awb_master', { id: 'awb-36170000000208', awb: '36170000000208',
    client: 'ABC Traders', vendor: 'Delhivery', serviceType: 'C2C', status: '', stage: 'Unknown' });
  const phone = '919800000015';
  await recordConversationMessage({ phone, name: 'Gate Cust', direction: 'in',
    text: 'hello', messageId: 'lc.gate.0', at: '2027-01-02T09:00:00.000Z', source: 'customer' });
  await setConversationClientTags(phone, ['ABC Traders'],
    { id: 'u-mgr', name: 'Mgr', email: 'mgr@fru.local', role: 'manager' });
  // Closed complaint ticket for another client's AWB.
  const complaint = baseTicket({ phone, status: 'Closed', aiTicketKind: 'complaint',
    closedAt: '2027-01-01T12:00:00.000Z', completedBy: 'u-ag',
    awb: '15400000000207', awbs: ['15400000000207'],
    tags: ['WhatsApp AI', 'Escalated to team'] });
  await insert('tickets', complaint);
  const beforeMsgs = complaint.messages.length;
  const r = await handleIncoming(wa(phone,
    'AWB 15400000000207 parcel damaged, raise complaint and give status', 'lc.gate.1'),
    'WhatsApp', aiOpts(new Date('2027-01-02T12:00:00+05:30').getTime()));
  const after = await get('tickets', complaint.id);
  assert.equal(after.status, 'Closed'); // not reopened improperly
  assert.equal(after.messages.length, beforeMsgs);
  assert.ok(!after.tags.includes('Reopened'));
  assert.match(r.aiReply.text, /does not belong/i);
  assert.doesNotMatch(r.aiReply.text, /XYZ Exports/);

  // Pure status for own AWB reopens its Closed status ticket.
  const statusTicket = baseTicket({ phone, status: 'Sent', aiTicketKind: 'status',
    awb: '36170000000208', awbs: ['36170000000208'], tags: ['WhatsApp AI'] });
  await insert('tickets', statusTicket);
  const r2 = await handleIncoming(wa(phone, '36170000000208 status please', 'lc.gate.2'),
    'WhatsApp', aiOpts(new Date('2027-01-02T12:05:00+05:30').getTime()));
  assert.equal(r2.ticketId, statusTicket.id);
  assert.equal(r2.reopened, true);
  const t2 = await get('tickets', statusTicket.id);
  assert.equal(t2.status, 'Waiting');
  assert.ok(t2.tags.includes('Reopened'));
});

test('routes/UI wiring: buttons, To line, close rule, send-first, roles', () => {
  const page = read('app/page.js');
  assert.match(page, /ticketRecipientLine\(selected\)/);
  assert.match(page, />Reply<\/button>/);
  assert.match(page, />Reply and Close<\/button>/);
  assert.match(page, />Close ticket<\/button>/);
  assert.doesNotMatch(page, /Send this msg/);
  assert.match(page, /disabled=\{busy \|\| !canCloseTicket\(selected\)\}/);
  assert.match(page, /CLOSE_NEEDS_REPLY_MESSAGE/);
  assert.match(page, /Manual reopen is Admin only/);
  assert.match(page, /reopened-badge">Reopened/);
  // Admin-only dropdown fields stay read-only for Manager/Agent.
  assert.match(page, /ticket-locked-fields/);
  assert.match(page, /\{isAdmin \? <>/);

  const reply = read('app/api/tickets/reply/route.js');
  assert.match(reply, /canReplyOrClose\(user\)/);
  assert.match(reply, /closeAfterReply/);
  assert.match(reply, /replyOutcomeStatus/);
  assert.match(reply, /recordConversationMessage/);
  assert.match(reply, /senderLabel/);
  // Send failure returns before any ticket update/close.
  assert.ok(reply.indexOf('WhatsApp direct send failed') <
    reply.indexOf("await update('tickets'"));
  assert.ok(reply.indexOf('Email send failed') <
    reply.indexOf("await update('tickets'"));
  assert.match(reply, /Ticket was not closed/);

  const patch = read('app/api/tickets/route.js');
  assert.match(patch, /body\.closeTicket === true/);
  assert.match(patch, /closeTicketBlockReason\(ticket\)/);
  assert.match(patch, /body\.reopenTicket === true/);
  assert.match(patch, /Manual reopen is Admin only/);
  assert.match(patch, /body\.manualReply === true/);
  // Admin dropdown cannot bypass the substantive-reply close rule.
  assert.match(patch, /body\.status === 'Closed' && !canCloseTicket\(ticket\)/);
  assert.match(patch, /ticketFieldLockError\(user, body, ticket\)/);
});
