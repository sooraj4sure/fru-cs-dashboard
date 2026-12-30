import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { clearTrash } from '@/lib/awb';

export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const result = await clearTrash(user);
  if (result.error) return NextResponse.json({ ok: false, error: result.error }, { status: result.status || 403 });
  return NextResponse.json({ ok: true, ...result });
}
