import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { STORAGE_MODE } from '@/lib/db';
import { awbOverview, isAwbManager } from '@/lib/awb';

export async function GET(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const data = await awbOverview();
  return NextResponse.json({ ok: true, storage: STORAGE_MODE, ...data });
}
