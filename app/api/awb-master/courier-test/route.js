import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { isAwbManager } from '@/lib/awb';
import { courierDiagnostic } from '@/lib/courier';

// Manager/Admin only. Reports configured courier accounts, Xpressbees token
// generation result per account, and optionally tracks one AWB through the
// full prefix-routing fallback. Output is secret-free by design.
export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'Courier diagnostic is manager/admin only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const result = await courierDiagnostic(body.awb || '');
  return NextResponse.json({ ok: true, ...result });
}
