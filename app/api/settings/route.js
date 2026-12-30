import { NextResponse } from 'next/server';
import { ensureSeed, DEFAULT_OWNERS } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { get, update, addAudit } from '@/lib/db';
import { CATEGORIES } from '@/lib/constants';
import { whatsappAutoAckStats } from '@/lib/tickets';
import { aiUsagePanel, whatsappAiEnvStatus } from '@/lib/whatsapp-ai';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const settings = await get('settings', 'main');
  const isAdminMgr = ['admin','manager'].includes(user.role);
  const period = new URL(req.url).searchParams.get('period') || '30d';
  return NextResponse.json({ ok: true, categoryOwners: settings?.categoryOwners || DEFAULT_OWNERS, categories: CATEGORIES,
    whatsappAutoAck: { enabled: Boolean(settings?.whatsappAutoAck?.enabled) },
    whatsappAutoAckStats: isAdminMgr ? await whatsappAutoAckStats() : null,
    whatsappAi: { enabled: Boolean(settings?.whatsappAi?.enabled) },
    whatsappAiEnv: isAdminMgr ? whatsappAiEnvStatus() : null,
    aiUsage: isAdminMgr ? await aiUsagePanel({ period }) : null });
}
export async function PATCH(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const b = await req.json().catch(() => ({}));
  const patch = {};
  if (b.categoryOwners !== undefined) {
    if (user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
    const owners = {};
    for (const c of CATEGORIES) owners[c] = b.categoryOwners?.[c] || '';
    patch.categoryOwners = owners;
  }
  if (b.whatsappAutoAck !== undefined) {
    if (!['admin','manager'].includes(user.role)) return NextResponse.json({ ok: false, error: 'Admin/Manager only' }, { status: 403 });
    patch.whatsappAutoAck = { enabled: Boolean(b.whatsappAutoAck?.enabled) };
  }
  if (b.whatsappAi !== undefined) {
    if (user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
    patch.whatsappAi = { enabled: Boolean(b.whatsappAi?.enabled) };
  }
  if (!Object.keys(patch).length) return NextResponse.json({ ok: false, error: 'Nothing to update' }, { status: 400 });
  const updated = await update('settings', 'main', patch);
  if (patch.categoryOwners) await addAudit(user, 'category-owners-updated', '', JSON.stringify(patch.categoryOwners));
  if (patch.whatsappAutoAck) await addAudit(user, 'whatsapp-auto-ack-setting', '', patch.whatsappAutoAck.enabled ? 'enabled' : 'disabled');
  if (patch.whatsappAi) await addAudit(user, 'whatsapp-ai-setting', '', patch.whatsappAi.enabled ? 'enabled' : 'disabled');
  return NextResponse.json({ ok: true, categoryOwners: updated.categoryOwners || DEFAULT_OWNERS,
    whatsappAutoAck: { enabled: Boolean(updated.whatsappAutoAck?.enabled) },
    whatsappAutoAckStats: await whatsappAutoAckStats(),
    whatsappAi: { enabled: Boolean(updated.whatsappAi?.enabled) },
    whatsappAiEnv: whatsappAiEnvStatus(),
    aiUsage: await aiUsagePanel({}) });
}
