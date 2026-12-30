export function templateDraft(t = {}) {
  if (!t.awb || t.awb === 'AWB pending') {
    return 'Hello, thank you for contacting FR U Logistics. Please share your airway bill / AWB number so our support team can check your shipment and help you.';
  }
  const ships = (t.shipments && t.shipments.length ? t.shipments : (t.shipment ? [{ awb: t.awb, ...t.shipment }] : []))
    .filter(x => x && x.found !== false && !x.demo);
  if (ships.length > 1) {
    const rows = ships.map((x, i) => `${i + 1}. AWB: ${x.awb} | Courier: ${x.courierPartner || t.partner || '-'} | Status: ${x.status || '-'} | Location: ${x.location || '-'} | Last scan: ${x.scanTime ? new Date(x.scanTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '-'} | Expected delivery: ${x.expectedDate ? new Date(x.expectedDate).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '-'}`);
    return `Hello ${t.client || 'Sir/Madam'}, thank you for contacting FR U Logistics. Please find the current status of all your shipments below:\n\n${rows.join('\n')}\n\nOur support team is checking with the courier for the pending shipments and will update you shortly. Please keep your phone reachable. - FR U Logistics`;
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
      body: JSON.stringify({ model, max_tokens: (t.shipments && t.shipments.length > 1) ? 1200 : 350, thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: `Write a short polite support reply for FR U Logistics. Customer message: ${JSON.stringify(t.message || '')}. AI summary: ${JSON.stringify(t.summary || '')}. AWB: ${t.awb || 'not given'}. Category: ${t.category || ''}. Service type: ${t.serviceType || 'C2C'} (Delhivery client account; mention only if helpful, never invent status from it). Shipment facts (only use these, do not invent): ${JSON.stringify(t.shipments && t.shipments.length ? t.shipments : (t.shipment || null))}. If there are multiple shipments, list EVERY AWB in an MIS-style table/list with columns AWB, Courier, Status, Location, Last scan, Expected delivery; never mention only one AWB. Never invent shipment status, delivery date, COD amount or promise. If AWB missing, politely ask for AWB. Reply in customer's language style (English/Hindi/Hinglish). Only reply text.` }] }),
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Claude ' + res.status);
    const data = await res.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    return { draft: text || fallback, source: text ? 'claude' : 'template-fallback-empty' };
  } catch { return { draft: fallback, source: 'template-fallback-error' }; }
}

export function claudeConfig(env = process.env) {
  return {
    configured: Boolean(env.ANTHROPIC_API_KEY),
    baseUrl: (env.ANTHROPIC_BASE_URL || 'https://api.mwapi.dev').replace(/\/$/, ''),
    model: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  };
}

// Shared Claude Messages call with usage capture. Never throws for API
// failures: returns success=false so callers can use a safe fallback and
// still record token usage (0 when the provider gave none).
export async function callClaude({ system = '', prompt = '', maxTokens = 500,
  fetchImpl = fetch, env = process.env, timeoutMs = 12000 } = {}) {
  const cfg = claudeConfig(env);
  if (!cfg.configured) return { success: false, text: '', model: cfg.model,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, error: 'ANTHROPIC_API_KEY missing' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(cfg.baseUrl + '/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens,
        thinking: { type: 'disabled' },
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }] }),
    });
    const data = await res.json().catch(() => null);
    const usageRaw = data?.usage || {};
    const inputTokens = Number(usageRaw.input_tokens || usageRaw.inputTokens || 0) || 0;
    const outputTokens = Number(usageRaw.output_tokens || usageRaw.outputTokens || 0) || 0;
    const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
    if (!res.ok) return { success: false, text: '', model: data?.model || cfg.model, usage,
      error: data?.error?.message || ('Claude ' + res.status) };
    const text = (data?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    return { success: Boolean(text), text, model: data?.model || cfg.model, usage,
      error: text ? '' : 'Claude empty response' };
  } catch (e) {
    return { success: false, text: '', model: cfg.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      error: String(e?.message || e).slice(0, 300) };
  } finally { clearTimeout(timer); }
}
