import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { isAwbManager, removeAwbLot, previewRemoveAwbLot } from '@/lib/awb';

export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is admin/manager only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  if (!body.batchId) return NextResponse.json({ ok: false, error: 'batchId required' }, { status: 400 });
  if (body.preview) {
    const preview = await previewRemoveAwbLot(body.batchId);
    if (preview.error) return NextResponse.json({ ok: false, error: preview.error }, { status: 404 });
    return NextResponse.json({ ok: true, preview });
  }
  const result = await removeAwbLot(body.batchId, user);
  if (result.error) return NextResponse.json({ ok: false, error: result.error }, { status: 404 });
  return NextResponse.json({ ok: true, ...result });
}
