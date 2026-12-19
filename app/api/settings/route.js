import { NextResponse } from 'next/server';
import { ensureSeed, DEFAULT_OWNERS } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { CATEGORIES } from '@/lib/constants';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const settings = await get('settings', 'main');
  return NextResponse.json({ ok: true, categoryOwners: settings?.categoryOwners || DEFAULT_OWNERS, categories: CATEGORIES });
}
export async function PATCH(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
  const b = await req.json().catch(() => ({}));
  const owners = {};
  for (const c of CATEGORIES) owners[c] = b.categoryOwners?.[c] || '';
  const updated = await update('settings', 'main', { categoryOwners: owners });
  await addAudit(user, 'category-owners-updated', '', JSON.stringify(owners));
  return NextResponse.json({ ok: true, categoryOwners: updated.categoryOwners });
}
