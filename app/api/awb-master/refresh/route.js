import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { refreshAwbRows, isAwbManager } from '@/lib/awb';

export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const result = await refreshAwbRows({ awb: body.awb || '', actor: user });
  return NextResponse.json({ ok: true, ...result });
}
