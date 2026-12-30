// WhatsApp Attach-file sending tests. Fake Meta fetch/senders + temp DB.
// No real WhatsApp upload/send calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-wa-media-send-'));
delete process.env.MONGODB_URI;

const { insert, get } = await import('../lib/db.js');
const {
  validateWhatsAppSendFile, WHATSAPP_SEND_MAX_BYTES,
} = await import('../lib/whatsapp-media-allowlist.js');
const { sendWhatsAppMedia } = await import('../lib/whatsapp-send-media.js');
const {
  recordConversationMessage, getConversation, sendConversationMedia,
  setConversationAiEnabled,
} = await import('../lib/conversations.js');

const agent = { id: 'u-ag', name: 'Agent', email: 'ag@fru.local', role: 'agent' };
const env = {
  WHATSAPP_ACCESS_TOKEN: 'test-token-not-real',
  WHATSAPP_PHONE_NUMBER_ID: '1234567890',
};
const T = (s) => new Date(s).getTime();

test('attach validation: supported types, mismatch, empty and size limit', () => {
  assert.equal(validateWhatsAppSendFile(
    { name: 'photo.jpg', type: 'image/jpeg', size: 100 }).type, 'image');
  assert.equal(validateWhatsAppSendFile(
    { name: 'report.pdf', type: 'application/pdf', size: 100 }).type, 'document');
  assert.equal(validateWhatsAppSendFile(
    { name: 'voice.mp3', type: 'audio/mpeg', size: 100 }).captionSupported, false);
  assert.equal(validateWhatsAppSendFile(
    { name: 'sheet.xlsx', type: 'application/octet-stream', size: 100 }).type, 'document');
  assert.throws(() => validateWhatsAppSendFile(
    { name: 'app.exe', type: 'application/octet-stream', size: 100 }),
    /not supported on WhatsApp/);
  assert.throws(() => validateWhatsAppSendFile(
    { name: 'photo.pdf', type: 'image/jpeg', size: 100 }),
    /does not match/);
  assert.throws(() => validateWhatsAppSendFile(
    { name: 'empty.pdf', type: 'application/pdf', size: 0 }), /empty/);
  assert.throws(() => validateWhatsAppSendFile(
    { name: 'big.pdf', type: 'application/pdf', size: WHATSAPP_SEND_MAX_BYTES + 1 }),
    /Dashboard WhatsApp attach limit is 4 MB/);
});

test('fake Meta upload then media send with caption and document filename', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/media')) {
      assert.equal(options.headers.authorization, 'Bearer test-token-not-real');
      assert.equal(options.body.get('messaging_product'), 'whatsapp');
      assert.equal(options.body.get('type'), 'application/pdf');
      assert.equal(options.body.get('file').name, 'invoice.pdf');
      return { ok: true, status: 200, json: async () => ({ id: 'media-123' }) };
    }
    const payload = JSON.parse(options.body);
    assert.equal(payload.to, '919999999999');
    assert.equal(payload.type, 'document');
    assert.deepEqual(payload.document, {
      id: 'media-123', filename: 'invoice.pdf', caption: 'Your invoice',
    });
    return { ok: true, status: 200,
      json: async () => ({ messages: [{ id: 'wamid.media.1' }] }) };
  };
  const sent = await sendWhatsAppMedia({
    to: '+91 99999 99999',
    file: { name: 'invoice.pdf', type: 'application/pdf', size: 4,
      bytes: Buffer.from('test') },
    caption: 'Your invoice',
    fetchImpl, env,
  });
  assert.equal(calls.length, 2);
  assert.equal(sent.mediaId, 'media-123');
  assert.equal(sent.outgoingMessageId, 'wamid.media.1');
  assert.equal(sent.captionApplied, true);
});

test('audio caption is not put in Meta media payload', async () => {
  let payload;
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/media')) {
      return { ok: true, status: 200, json: async () => ({ id: 'media-audio' }) };
    }
    payload = JSON.parse(options.body);
    return { ok: true, status: 200,
      json: async () => ({ messages: [{ id: 'wamid.audio.1' }] }) };
  };
  const sent = await sendWhatsAppMedia({
    to: '919999999999',
    file: { name: 'voice.mp3', type: 'audio/mpeg', size: 3, bytes: Buffer.from('mp3') },
    caption: 'Please listen',
    fetchImpl, env,
  });
  assert.deepEqual(payload.audio, { id: 'media-audio' });
  assert.equal(sent.captionApplied, false);
});

test('conversation media: stored, ticket-logged, human sender, AI stays active', async () => {
  const phone = '919888888888';
  await recordConversationMessage({ phone, name: 'Media Customer', direction: 'in',
    text: 'Please send invoice', messageId: 'media.in.1',
    at: new Date(T('2026-12-30T10:00:00+05:30')).toISOString() });
  await insert('tickets', {
    id: 'TKT-MEDIA-1', channel: 'WhatsApp', phone, client: 'Media Customer',
    awb: '36170000000101', awbs: ['36170000000101'], status: 'Waiting',
    createdAt: new Date(T('2026-12-30T10:00:00+05:30')).toISOString(),
    updatedAt: new Date(T('2026-12-30T10:00:00+05:30')).toISOString(),
    messages: [], conversationLog: [], history: [],
  });
  const result = await sendConversationMedia({
    phone,
    file: { name: 'invoice.pdf', type: 'application/pdf', size: 1234 },
    caption: 'Your invoice',
    user: agent,
    now: T('2026-12-30T10:05:00+05:30'),
    mediaSender: async ({ to, caption }) => {
      assert.equal(to, phone);
      assert.equal(caption, 'Your invoice');
      return { mode: 'meta-whatsapp-media-sent', outgoingMessageId: 'wamid.media.2',
        mediaId: 'media-456', type: 'document', mimeType: 'application/pdf',
        filename: 'invoice.pdf', size: 1234, caption, captionApplied: true };
    },
  });
  assert.equal(result.ticketId, 'TKT-MEDIA-1');
  const conv = await getConversation(phone);
  assert.equal(conv.paused, false);
  const msg = conv.messages.find(m => m.id === 'wamid.media.2');
  assert.equal(msg.direction, 'out');
  assert.equal(msg.source, 'agent');
  assert.equal(msg.status, 'sent');
  assert.equal(msg.media.mediaId, 'media-456');
  assert.equal(msg.media.filename, 'invoice.pdf');
  assert.equal(msg.media.caption, 'Your invoice');
  const ticket = await get('tickets', 'TKT-MEDIA-1');
  assert.ok(ticket.conversationLog.some(m => m.from === 'agent' &&
    m.media?.mediaId === 'media-456' && m.text === 'Your invoice'));
});

test('audio with text sends separate text and explicit pause remains paused', async () => {
  const phone = '919777777777';
  await recordConversationMessage({ phone, name: 'Audio Customer', direction: 'in',
    text: 'Send voice note', messageId: 'audio.in.1',
    at: new Date(T('2026-12-30T11:00:00+05:30')).toISOString() });
  await setConversationAiEnabled(phone, false, agent);
  let textSent = '';
  await sendConversationMedia({
    phone,
    file: { name: 'voice.mp3', type: 'audio/mpeg', size: 999 },
    caption: 'Please listen to this update',
    user: agent,
    now: T('2026-12-30T11:05:00+05:30'),
    mediaSender: async () => ({ mode: 'meta-whatsapp-media-sent',
      outgoingMessageId: 'wamid.audio.2', mediaId: 'media-audio-2',
      type: 'audio', mimeType: 'audio/mpeg', filename: 'voice.mp3',
      size: 999, caption: '', captionApplied: false }),
    textSender: async ({ message }) => {
      textSent = message;
      return { mode: 'meta-whatsapp-sent', outgoingMessageId: 'wamid.audio.text' };
    },
  });
  assert.equal(textSent, 'Please listen to this update');
  const conv = await getConversation(phone);
  assert.equal(conv.paused, true);
  assert.ok(conv.messages.some(m => m.media?.mediaId === 'media-audio-2'));
  assert.ok(conv.messages.some(m => m.id === 'wamid.audio.text' &&
    m.text === 'Please listen to this update'));
});

test('closed 24-hour window blocks media before upload/send', async () => {
  const phone = '919666666666';
  await recordConversationMessage({ phone, name: 'Old Customer', direction: 'in',
    text: 'Old message', messageId: 'old.in.1',
    at: new Date(T('2026-12-28T10:00:00+05:30')).toISOString() });
  let called = false;
  await assert.rejects(() => sendConversationMedia({
    phone,
    file: { name: 'invoice.pdf', type: 'application/pdf', size: 100 },
    user: agent,
    now: T('2026-12-30T10:00:00+05:30'),
    mediaSender: async () => { called = true; },
  }), /24-hour WhatsApp reply window is closed/);
  assert.equal(called, false);
});
