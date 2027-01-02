// Sender identification + Admin-only ticket fields + shorthand guard.
// Temp file DB + fake Claude/courier/sender: no real WhatsApp is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-sender-lock-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI; delete process.env.ANTHROPIC_API_KEY;

const { insert, get, list } = await import('../lib/db.js');
const { outgoingSenderLabel } = await import('../lib/sender-label.js');
const { classifyTicketLogEntry } = await import('../lib/ticket-log.js');
const { ticketFieldLockError, lockedTicketFieldChanges,
  ADMIN_ONLY_TICKET_FIELDS } = await import('../lib/ticket-field-lock.js');
const { isShorthandStatusOnly, validateAiReply } =
  await import('../lib/whatsapp-ai-core.js');
const { recordConversationMessage, getConversation, sendConversationReply,
  sendConversationMedia, CONVERSATION_MESSAGE_CAP } =
  await import('../lib/conversations.js');
const { handleIncoming } = await import('../lib/tickets.js');

const admin = { id: 'u-admin', name: 'Millie Admin', email: 'admin@fru.local', role: 'admin' };
const manager = { id: 'u-mgr', name: 'Mgr', email: 'mgr@fru.local', role: 'manager' };
const agent = { id: 'u-ag', name: 'Priya', email: 'priya@fru.local', role: 'agent' };
const ticket = { id: 'T-LOCK', category: 'Delay / Stuck', assigneeId: 'u-ag',
  status: 'Waiting', partner: 'Delhivery', serviceType: 'C2C' };
const read = (rel) => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

test('cap stays 200', () => assert.equal(CONVERSATION_MESSAGE_CAP, 200));

test('sender labels: Siya AI / Auto reply / plain Agent, never agent name', () => {
  assert.equal(outgoingSenderLabel({ direction: 'out', source: 'ai' }), 'Siya AI');
  assert.equal(outgoingSenderLabel({ direction: 'out', source: 'auto' }), 'Auto reply');
  assert.equal(outgoingSenderLabel({ direction: 'out', source: 'agent', agentName: 'Priya' }),
    'Agent');
  assert.equal(outgoingSenderLabel({ direction: 'out', source: 'ask_awb', agentName: 'Priya' }),
    'Agent');
  assert.equal(outgoingSenderLabel({ direction: 'out', senderLabel: 'Agent: Priya' }), 'Agent');
  assert.equal(outgoingSenderLabel({ direction: 'out', source: 'agent' }), 'Agent');
  assert.equal(outgoingSenderLabel({ direction: 'in', source: 'customer' }), '');
  const t = { client: 'Cust', phone: '919999999999' };
  assert.deepEqual(classifyTicketLogEntry({ from: 'siya-ai', text: 'x' }, t),
    { kind: 'siya', side: 'right', label: 'Siya AI' });
  assert.deepEqual(classifyTicketLogEntry({ from: 'system-auto', text: 'x' }, t),
    { kind: 'auto', side: 'right', label: 'Auto reply' });
  assert.equal(classifyTicketLogEntry({ from: 'agent', agentName: 'Priya', text: 'x' }, t).label,
    'Agent');
  assert.equal(classifyTicketLogEntry({ from: 'agent', text: 'x' }, t).label, 'Agent');
});

test('manual conversation reply + attach label plain Agent, audit retains user', async () => {
  const phone = '919123450001';
  const now = new Date('2026-12-31T10:00:00+05:30').getTime();
  await recordConversationMessage({ phone, name: 'Sender Cust', direction: 'in',
    text: 'status please', messageId: 'sender.in.1', at: new Date(now).toISOString(),
    source: 'customer' });
  const sent = [];
  const sender = async ({ to, message }) => {
    sent.push({ to, message });
    return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.manual.' + sent.length };
  };
  const r = await sendConversationReply({ phone, message: 'Manual hello', user: agent,
    sender, now: now + 60000 });
  const manual = r.conversation.messages.at(-1);
  assert.equal(manual.senderLabel, 'Agent');
  assert.equal(manual.agentName, 'Priya');
  assert.equal(r.conversation.lastMessageSenderLabel, 'Agent');

  const file = { name: 'note.pdf', type: 'application/pdf', size: 128,
    arrayBuffer: async () => new ArrayBuffer(128) };
  const media = await sendConversationMedia({ phone, file, caption: 'Attached note',
    user: manager, now: now + 120000,
    mediaSender: async () => ({ mediaId: 'media.1', type: 'document',
      mimeType: 'application/pdf', filename: 'note.pdf', size: 128,
      caption: 'Attached note', captionApplied: true,
      outgoingMessageId: 'wamid.media.1', mode: 'meta-whatsapp-media-sent' }) });
  const attached = media.conversation.messages.at(-1);
  assert.equal(attached.senderLabel, 'Agent');
  assert.equal(attached.agentName, 'Mgr');
  const audit = await list('audit');
  assert.ok(audit.some(a => a.action === 'conversation-reply-sent' &&
    a.actor === 'priya@fru.local' && /Agent: Priya/.test(a.details)));
  assert.ok(audit.some(a => a.action === 'conversation-media-sent' &&
    a.actor === 'mgr@fru.local' && /Agent: Mgr/.test(a.details)));
});

test('shorthand status guard rejects screenshot phrases, allows formatted/conversational', () => {
  for (const text of ['Hi, RT Shipment Delivered', 'Hi Shipment Delivered',
    'Hi RTO Delivered', 'Shipment delivered.']) {
    assert.equal(isShorthandStatusOnly(text), true, text);
    assert.equal(validateAiReply(text, { allowStatus: true }).reason,
      'shorthand_status_only', text);
  }
  assert.equal(isShorthandStatusOnly('AWB: 36170000000999\nStatus: Delivered'), false);
  assert.equal(isShorthandStatusOnly(
    "I'm sorry, delivered is showing but you have not received it. Please share the AWB."),
    false);
});

test('Siya shorthand Claude reply replaced with formatted status, labelled Siya AI', async () => {
  await insert('awb_master', { id: 'awb-36170000000999', awb: '36170000000999',
    client: 'ABC Traders', vendor: 'Delhivery', serviceType: 'C2C', status: '', stage: 'Unknown' });
  const phone = '919123450002';
  const sent = [];
  const body = { object: 'whatsapp_business_account', entry: [{ changes: [{
    field: 'messages', value: {
      contacts: [{ wa_id: phone, profile: { name: 'Short Cust' } }],
      messages: [{ from: phone, id: 'short.1', type: 'text',
        text: { body: 'Status of AWB 36170000000999 please' } }] } }] }] };
  const r = await handleIncoming(body, 'WhatsApp', {
    whatsappAiEnabled: true,
    now: new Date('2026-12-31T11:00:00+05:30').getTime(),
    whatsappSender: async ({ to, message }) => {
      sent.push({ to, message });
      return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.short.1' };
    },
    claudeCaller: async () => ({ success: true, model: 'fake-claude',
      text: JSON.stringify({ reply: 'Hi, RT Shipment Delivered', intent: 'status', confidence: 90 }),
      usage: { inputTokens: 10, outputTokens: 5 } }),
    courierTracker: async () => ({ found: true, courierPartner: 'Delhivery',
      status: 'Delivered', stage: 'Delivered', location: 'Delhi Hub',
      deliveredDate: '2026-12-31T09:30:00+05:30',
      scanTime: '2026-12-31T09:30:00+05:30', expectedDate: '' }),
  });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].message, /^Hi, RT Shipment Delivered$/);
  assert.match(sent[0].message, /AWB: 36170000000999/);
  assert.match(sent[0].message, /Status: Delivered/);
  assert.match(sent[0].message, /Delivered On:/);
  const conv = await getConversation(phone);
  assert.equal(conv.messages.at(-1).senderLabel, 'Siya AI');
  const t = await get('tickets', r.ticketId);
  assert.ok((t.conversationLog || t.messages).some(m => m.senderLabel === 'Siya AI'));
});

test('ticket field lock: admin ok; manager/agent each + combined 403; no-change/note ok', () => {
  const changes = { category: 'COD / Payment', assigneeId: 'u-mgr',
    status: 'Closed', partner: 'DTDC', serviceType: 'B2B' };
  assert.deepEqual(ADMIN_ONLY_TICKET_FIELDS,
    ['category', 'assigneeId', 'status', 'partner', 'serviceType']);
  for (const [field, value] of Object.entries(changes)) {
    assert.equal(ticketFieldLockError(admin, { [field]: value }, ticket), null, field);
    for (const user of [manager, agent, { role: 'accounts' }]) {
      const err = ticketFieldLockError(user, { [field]: value }, ticket);
      assert.equal(err.status, 403, `${user.role} ${field}`);
      assert.deepEqual(err.fields, [field]);
      assert.match(err.error, /Only Admin can change/);
    }
  }
  // Combined patch (locked change + allowed note/ignore) rejects whole.
  const combined = ticketFieldLockError(manager,
    { status: 'Closed', note: 'hello', ignore: true }, ticket);
  assert.equal(combined.status, 403);
  assert.match(combined.error, /Nothing was updated/);
  assert.deepEqual(lockedTicketFieldChanges({ ...changes, note: 'x' }, ticket),
    ADMIN_ONLY_TICKET_FIELDS);
  // Same values / allowed actions are not locked changes.
  assert.equal(ticketFieldLockError(agent,
    { category: ticket.category, assigneeId: ticket.assigneeId, status: ticket.status,
      partner: ticket.partner, serviceType: ticket.serviceType, note: 'ok' }, ticket), null);
  assert.equal(ticketFieldLockError(manager, { note: 'ok', ignore: true }, ticket), null);
  assert.equal(ticketFieldLockError(agent, { sentMessage: 'manual' }, ticket), null);
});

test('routes/UI wiring: PATCH lock, bulk transfer Admin only, read-only detail, manual mode', () => {
  const route = read('app/api/tickets/route.js');
  assert.match(route, /ticketFieldLockError\(user, body, ticket\)/);
  assert.match(route, /status: 403/);
  const transfer = read('app/api/tickets/transfer/route.js');
  assert.match(transfer, /user\.role !== 'admin'/);
  assert.doesNotMatch(transfer, /admin','manager/);
  const page = read('app/page.js');
  assert.match(page, /const isAdmin = user\?\.role === 'admin'/);
  assert.match(page, /\{isAdmin \? <>/);
  assert.match(page, /ticket-locked-fields/);
  assert.match(page, /Admin only — these fields cannot be changed from here/);
  // Reply/Reply and Close/Close ticket are workflow buttons for
  // Agent/Manager/Admin; only manual Reopen stays Admin-only.
  assert.match(page, />Reply<\/button>/);
  assert.match(page, />Reply and Close<\/button>/);
  assert.match(page, />Close ticket<\/button>/);
  assert.doesNotMatch(page, /Send this msg/);
  assert.match(page, /Manual reopen is Admin only/);
  assert.match(page, /\{isAdmin && <div className="card"><h2>Bulk transfer/);
  // Manual WhatsApp mode records a manualReply (server moves Sent/Closed
  // lifecycle); the client never patches the Admin-only Status field.
  assert.match(page, /patchTicket\(t, \{ manualReply:true, sentMessage:msg, closeAfterReply \}/);
  assert.doesNotMatch(page, /patchTicket\(t, \{ status:'Sent', sentMessage:msg \}/);
  // No proactive WhatsApp sender: send calls live only in reply paths.
  for (const rel of ['app/api/cron/awb-refresh/route.js',
    'app/api/cron/daily-summary/route.js', 'app/api/cron/evening-mails/route.js',
    'lib/awb.js', 'lib/evening-mails.js']) {
    assert.doesNotMatch(read(rel), /sendWhatsAppText|sendWhatsAppMedia/, rel);
  }
  const readme = read('README.md');
  assert.match(readme, /not visible in dashboard Conversations/);
  assert.match(readme, /simply \*\*Agent\*\*/);
  assert.match(readme, /Ticket detail fields — Admin only/);
});
