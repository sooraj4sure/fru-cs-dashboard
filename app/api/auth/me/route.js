import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { STORAGE_MODE } from '@/lib/db';
import { whatsappEnabled } from '@/lib/features';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  return NextResponse.json({ ok: Boolean(user), user, storage: STORAGE_MODE, whatsappEnabled: whatsappEnabled(), whatsappDirectSend: whatsappEnabled() && Boolean((process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) || process.env.CHATOMATIC_SEND_WEBHOOK) }, { status: user ? 200 : 401 });
}
