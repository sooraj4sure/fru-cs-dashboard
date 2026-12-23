import { NextResponse } from 'next/server';
import { blueDartAgentAuthorized, applyBlueDartUpdates } from '@/lib/awb';

// Agent posts portal-extracted details here. x-agent-secret required.
// Body: { updates: [{ awb, clientName, referenceNo, service, pickupDate,
//   from, to, productType, weight, status, expectedDate, location, scanTime }] }
export async function POST(req) {
  if (!blueDartAgentAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized agent (check BLUEDART_AGENT_SECRET)' }, { status: 401 });
  }
  const body = await req.json().catch(() => ({}));
  const items = Array.isArray(body) ? body : (body.updates || body.items || []);
  if (!items.length) return NextResponse.json({ ok: false, error: 'Send { updates: [...] }' }, { status: 400 });
  const result = await applyBlueDartUpdates(items);
  return NextResponse.json({ ok: true, ...result });
}
