import { NextResponse } from 'next/server';
import { createPickupTicket } from '@/lib/booking';

// Public pickup booking endpoint. Basic in-memory rate limit per IP
// (best effort on serverless) + honeypot field "website".
const hits = new Map();
function rateLimited(req) {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 15;
}
export async function POST(req) {
  if (rateLimited(req)) return NextResponse.json({ ok: false, error: 'Too many booking requests. Please call support.' }, { status: 429 });
  const body = await req.json().catch(() => ({}));
  if (body.website) return NextResponse.json({ ok: true, reference: 'PKP-RECEIVED' }); // honeypot: silently drop bots
  const result = await createPickupTicket(body);
  if (!result.ok) return NextResponse.json({ ok: false, errors: result.errors, error: result.errors.join('. ') }, { status: 400 });
  return NextResponse.json({ ok: true, reference: result.reference, ticketId: result.ticket.id,
    message: 'Pickup request received, our team will update you soon.' });
}
