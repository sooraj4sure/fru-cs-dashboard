import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { blueDartPreview, isAwbManager } from '@/lib/awb';

export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  if (!String(body.text || '').trim()) return NextResponse.json({ ok: false, error: 'Paste Blue Dart text first' }, { status: 400 });
  const result = await blueDartPreview(body.text);
  return NextResponse.json({ ok: true, ...result });
}
