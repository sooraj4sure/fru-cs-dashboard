import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { STORAGE_MODE } from '@/lib/db';
import { loadSkippedMails } from '@/lib/tickets';

// Manager/Admin only: mails filtered out by the strict single-AWB rule
// (no 15/36 AWB, or many AWBs = info/status mail). Lightweight log so a
// wrongly skipped real mail is visible instead of silently lost.
export async function GET(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!['admin', 'manager'].includes(user.role)) {
    return NextResponse.json({ ok: false, error: 'Skipped mails are manager/admin only' }, { status: 403 });
  }
  const data = await loadSkippedMails(50);
  return NextResponse.json({ ok: true, storage: STORAGE_MODE, ...data });
}
