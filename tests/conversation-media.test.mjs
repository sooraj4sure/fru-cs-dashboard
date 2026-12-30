// WhatsApp conversation media tests. Fake Graph fetch only: no real
// WhatsApp message is sent or downloaded.
// Run: node --test tests/conversation-media.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-conv-media-'));
process.env.WHATSAPP_ENABLED = 'true';
delete process.env.MONGODB_URI;
delete process.env.ANTHROPIC_API_KEY;

const { handleIncoming, normalizeIncoming } = await import('../lib/tickets.js');
const { getConversation, listConversations, findConversationMedia,
  conversationMessagePreview } = await import('../lib/conversations.js');
const { extractWhatsAppMedia, fetchWhatsAppMedia } = await import('../lib/whatsapp-media.js');

const waMedia = (phone, id, type, payload, ts = '1798600000') => ({ object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    contacts: [{ wa_id: phone, profile: { name: 'Media Customer' } }],
    messages: [{ from: phone, id, type, timestamp: ts, [type]: payload }] } }] }] });

test('media metadata parse: image/document/sticker fields preserved', () => {
  const img = normalizeIncoming(waMedia('919111111111', 'wamid.img', 'image',
    { id: 'media-img-1', mime_type: 'image/jpeg', caption: 'Damaged parcel photo', sha256: 'abc' }), 'WhatsApp');
  assert.equal(img.message, 'Damaged parcel photo');
  assert.deepEqual(img.media, { mediaId: 'media-img-1', type: 'image',
    mimeType: 'image/jpeg', filename: '', caption: 'Damaged parcel photo', sha256: 'abc' });
  const doc = extractWhatsAppMedia({ type: 'document',
    document: { id: 'media-doc-1', mime_type: 'application/pdf', filename: 'invoice.pdf', caption: 'Invoice' } });
  assert.equal(doc.filename, 'invoice.pdf');
  assert.equal(extractWhatsAppMedia({ type: 'text', text: { body: 'hi' } }), null);
});

test('incoming media stored in conversation + preview is Photo/Document one-liner', async () => {
  const phone = '919222222222';
  await handleIncoming(waMedia(phone, 'wamid.photo.1', 'image',
    { id: 'media-photo-1', mime_type: 'image/jpeg', caption: 'Outer box torn' }),
    'WhatsApp', { autoAckEnabled: false });
  let conv = await getConversation(phone);
  assert.equal(conv.messages.at(-1).media.mediaId, 'media-photo-1');
  assert.equal(conv.messages.at(-1).text, 'Outer box torn');
  assert.equal(conv.lastMessagePreview, 'Photo: Outer box torn');
  assert.equal(conversationMessagePreview(conv.messages.at(-1)), 'Photo: Outer box torn');

  await handleIncoming(waMedia(phone, 'wamid.doc.1', 'document',
    { id: 'media-doc-9', mime_type: 'application/pdf', filename: 'pod-copy.pdf' }, '1798600600'),
    'WhatsApp', { autoAckEnabled: false });
  conv = await getConversation(phone);
  assert.equal(conv.messages.at(-1).media.filename, 'pod-copy.pdf');
  assert.equal(conv.lastMessagePreview, 'Document: pod-copy.pdf');
  // Search still finds by filename; list API shape carries no AWB display need.
  assert.ok((await listConversations({ q: 'pod-copy' })).some(c => c.phone === phone));
});

test('ownership: only stored conversation media can be proxied', async () => {
  const phone = '919222222222';
  const found = await findConversationMedia(phone, { messageId: 'wamid.photo.1' });
  assert.equal(found.media.mediaId, 'media-photo-1');
  assert.equal(await findConversationMedia(phone, { mediaId: 'arbitrary-media-id' }), null);
  assert.equal(await findConversationMedia('919000000000', { mediaId: 'media-photo-1' }), null);
  assert.equal(await findConversationMedia(phone, {}), null);
});

function fakeGraph({ metaStatus = 200, metaBody, bytes = 'fake-bytes', contentType = 'image/jpeg' } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {} });
    if (String(url).startsWith('https://graph.facebook.com/v21.0/')) {
      return { ok: metaStatus < 300, status: metaStatus,
        json: async () => metaBody ?? { url: 'https://lookaside.example/temp-media',
          mime_type: contentType, file_size: bytes.length } };
    }
    return { ok: true, status: 200,
      headers: { get: (n) => n.toLowerCase() === 'content-length' ? String(bytes.length) : null },
      arrayBuffer: async () => new TextEncoder().encode(bytes).buffer };
  };
  return { calls, fetchImpl };
}

test('proxy fetch: Graph metadata + download use existing token header', async () => {
  const { calls, fetchImpl } = fakeGraph();
  const file = await fetchWhatsAppMedia({ mediaId: 'media-photo-1', type: 'image',
    fetchImpl, env: { WHATSAPP_ACCESS_TOKEN: 'test-token' } });
  assert.equal(file.contentType, 'image/jpeg');
  assert.match(file.contentDisposition, /^inline;/);
  assert.equal(file.bytes.toString(), 'fake-bytes');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v21.0/media-photo-1');
  assert.equal(calls[0].headers.authorization, 'Bearer test-token');
  assert.equal(calls[1].headers.authorization, 'Bearer test-token');
});

test('document disposition: inline open, attachment download, safe filename', async () => {
  const { fetchImpl } = fakeGraph({ contentType: 'application/pdf', bytes: '%PDF-fake' });
  const open = await fetchWhatsAppMedia({ mediaId: 'media-doc-9', type: 'document',
    filename: '../pod copy.pdf', fetchImpl, env: { WHATSAPP_ACCESS_TOKEN: 't' } });
  assert.match(open.contentDisposition, /^inline; filename="pod copy\.pdf"/);
  const dl = await fetchWhatsAppMedia({ mediaId: 'media-doc-9', type: 'document',
    filename: 'pod-copy.pdf', download: true, fetchImpl,
    env: { WHATSAPP_ACCESS_TOKEN: 't' } });
  assert.match(dl.contentDisposition, /^attachment; filename="pod-copy\.pdf"/);
});

test('missing token and expired media give clear errors, no download call', async () => {
  await assert.rejects(fetchWhatsAppMedia({ mediaId: 'x', env: {} }),
    /WHATSAPP_ACCESS_TOKEN is missing/);
  const { calls, fetchImpl } = fakeGraph({ metaStatus: 404, metaBody: { error: { message: 'gone' } } });
  await assert.rejects(fetchWhatsAppMedia({ mediaId: 'expired-1', fetchImpl,
    env: { WHATSAPP_ACCESS_TOKEN: 't' } }), /expired or is no longer available/);
  assert.equal(calls.length, 1);
});
