import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { triggerBlueDartAgent, blueDartPendingForAgent, isAwbManager } from '@/lib/awb';

export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const [agentTrigger, work] = await Promise.all([
    triggerBlueDartAgent('manual'), blueDartPendingForAgent()]);
  return NextResponse.json({ ok: true, agentTrigger, ...work });
}
