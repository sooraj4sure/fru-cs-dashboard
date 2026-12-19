import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { loadWebhookDebug } from '@/lib/tickets';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || !['admin','manager'].includes(user.role)) return NextResponse.json({ ok: false, error: 'Admin/manager only' }, { status: 403 });
  return NextResponse.json({ ok: true, attempts: await loadWebhookDebug() });
}
