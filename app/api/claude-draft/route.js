import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { claudeDraft } from '@/lib/claude';
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const t = await req.json().catch(() => ({}));
  return NextResponse.json(await claudeDraft(t));
}
