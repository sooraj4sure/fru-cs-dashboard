export function templateDraft(t = {}) {
  if (!t.awb || t.awb === 'AWB pending') {
    return 'Hello, thank you for contacting FR U Logistics. Please share your airway bill / AWB number so our support team can check your shipment and help you.';
  }
  const ship = t.shipment && t.shipment.found !== false && !t.shipment.demo ? ` Current status (${t.shipment.courierPartner || t.partner || 'courier'}${t.shipment.accountLabel ? ', ' + t.shipment.accountLabel : ''}): ${t.shipment.status}${t.shipment.location ? ' at ' + t.shipment.location : ''}.` : '';
  return `Hello ${t.client || 'Sir/Madam'}, thank you for contacting FR U Logistics. We have noted your concern for AWB ${t.awb}.${ship} Our support team is checking with the courier and will update you shortly. Please keep your phone reachable. - FR U Logistics`;
}
export async function claudeDraft(t = {}) {
  const fallback = templateDraft(t);
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { draft: fallback, source: 'template-fallback-no-key' };
  try {
    const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.mwapi.dev').replace(/\/$/, '');
    const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(base + '/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 350, thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: `Write a short polite support reply for FR U Logistics. Customer message: ${JSON.stringify(t.message || '')}. AI summary: ${JSON.stringify(t.summary || '')}. AWB: ${t.awb || 'not given'}. Category: ${t.category || ''}. Service type: ${t.serviceType || 'C2C'} (Delhivery client account; mention only if helpful, never invent status from it). Shipment facts (only use these, do not invent): ${JSON.stringify(t.shipment || null)}. Never invent shipment status, delivery date, COD amount or promise. If AWB missing, politely ask for AWB. Reply in customer's language style (English/Hindi/Hinglish). Only reply text.` }] }),
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Claude ' + res.status);
    const data = await res.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    return { draft: text || fallback, source: text ? 'claude' : 'template-fallback-empty' };
  } catch { return { draft: fallback, source: 'template-fallback-error' }; }
}
