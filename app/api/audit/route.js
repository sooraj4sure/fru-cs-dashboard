import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { list } from '@/lib/db';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || !['admin','manager'].includes(user.role)) return NextResponse.json({ ok: false, error: 'Admin/manager only' }, { status: 403 });
  const audit = (await list('audit')).sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,200);
  return NextResponse.json({ ok: true, audit });
}
