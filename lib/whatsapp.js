// Shared Meta WhatsApp Cloud API text sender.
// Used by agent manual replies and WhatsApp auto acknowledgements.
export function whatsappSendConfigured(env = process.env) {
  return Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
}

export async function sendWhatsAppText({ to, message, fetchImpl = fetch, env = process.env }) {
  if (!whatsappSendConfigured(env)) {
    throw new Error('Meta WhatsApp sending env missing: WHATSAPP_ACCESS_TOKEN and/or WHATSAPP_PHONE_NUMBER_ID');
  }
  const recipient = String(to || '').replace(/\D/g, '');
  if (!recipient) throw new Error('WhatsApp recipient phone missing');
  const res = await fetchImpl(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'text',
      text: { preview_url: false, body: message },
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || ('Meta WhatsApp ' + res.status));
  return { mode: 'meta-whatsapp-sent', outgoingMessageId: String(data?.messages?.[0]?.id || '') };
}
