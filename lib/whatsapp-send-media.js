// Server-only Meta WhatsApp media upload + send.
// Token/phone-number ID come from Vercel env and never reach the client.
import { whatsappSendConfigured } from './whatsapp.js';
import {
  validateWhatsAppSendFile, validateWhatsAppCaption,
} from './whatsapp-media-allowlist.js';

async function fileBytes(file) {
  if (file?.bytes) return Buffer.from(file.bytes);
  if (file?.buffer) return Buffer.from(file.buffer);
  if (typeof file?.arrayBuffer === 'function') {
    return Buffer.from(await file.arrayBuffer());
  }
  const e = new Error('Attached file could not be read. Please choose it again.');
  e.status = 400; e.code = 'media_unreadable';
  throw e;
}

async function metaJson(res, fallback) {
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = new Error(data?.error?.message || fallback);
    e.status = res.status >= 400 && res.status < 500 ? 400 : 502;
    e.code = 'meta_media_failed';
    throw e;
  }
  return data;
}

export async function sendWhatsAppMedia({ to, file, caption = '',
  fetchImpl = fetch, env = process.env } = {}) {
  if (!whatsappSendConfigured(env)) {
    const e = new Error(
      'Meta WhatsApp sending env missing: WHATSAPP_ACCESS_TOKEN and/or WHATSAPP_PHONE_NUMBER_ID');
    e.status = 503; e.code = 'whatsapp_not_configured';
    throw e;
  }
  const recipient = String(to || '').replace(/\D/g, '');
  if (!recipient) {
    const e = new Error('WhatsApp recipient phone missing');
    e.status = 400; e.code = 'phone_required';
    throw e;
  }
  const meta = validateWhatsAppSendFile(file);
  const cleanCaption = validateWhatsAppCaption(caption);
  const bytes = await fileBytes(file);
  if (bytes.byteLength !== meta.size) {
    // Re-validate actual bytes; never trust browser-reported size alone.
    validateWhatsAppSendFile({ name: meta.filename, type: meta.mimeType, size: bytes.byteLength });
  }

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', meta.mimeType);
  form.append('file', new Blob([bytes], { type: meta.mimeType }), meta.filename);

  const uploadRes = await fetchImpl(
    `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/media`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN },
      body: form,
    });
  const upload = await metaJson(uploadRes, 'Meta WhatsApp media upload failed');
  const mediaId = String(upload?.id || '').trim();
  if (!mediaId) {
    const e = new Error('Meta WhatsApp media upload did not return a media ID.');
    e.status = 502; e.code = 'meta_media_no_id';
    throw e;
  }

  const mediaPayload = { id: mediaId };
  if (meta.type === 'document') mediaPayload.filename = meta.filename;
  const captionApplied = Boolean(cleanCaption && meta.captionSupported);
  if (captionApplied) mediaPayload.caption = cleanCaption;

  const sendRes = await fetchImpl(
    `https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipient,
        type: meta.type,
        [meta.type]: mediaPayload,
      }),
    });
  const sent = await metaJson(sendRes, 'Meta WhatsApp media send failed');
  return {
    mode: 'meta-whatsapp-media-sent',
    outgoingMessageId: String(sent?.messages?.[0]?.id || ''),
    mediaId,
    type: meta.type,
    mimeType: meta.mimeType,
    filename: meta.filename,
    size: bytes.byteLength,
    caption: captionApplied ? cleanCaption : '',
    captionApplied,
  };
}
