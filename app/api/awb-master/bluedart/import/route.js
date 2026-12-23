import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { importBlueDartPaste, isAwbManager } from '@/lib/awb';

// Confirm-add: extracts AWBs, adds rows (detailsPending), and triggers
// the Blue Dart agent IMMEDIATELY inside importBlueDartPaste.
export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  if (!String(body.text || '').trim()) return NextResponse.json({ ok: false, error: 'Paste Blue Dart text first' }, { status: 400 });
  const result = await importBlueDartPaste(body.text, { user });
  return NextResponse.json({ ok: true, ...result });
}
