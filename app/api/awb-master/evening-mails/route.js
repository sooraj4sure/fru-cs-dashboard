import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { isAwbManager } from '@/lib/awb';
import {
  getEveningSettings, saveEveningSettings, eveningPreview,
  sendEveningMails, recentMailRuns,
} from '@/lib/evening-mails';
import { smtpConfigured } from '@/lib/mailer';

// Manager/Admin only. GET = settings + preview + recent runs (no sending).
// POST actions: save | preview | test | send-live.
// Live sending stays OFF until enabled in settings; send-live from this
// UI is an explicit manual override and still needs saved contacts.
async function guard(req) {
  const user = await currentUser(req);
  if (!user) return { error: NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 }) };
  if (!isAwbManager(user)) return { error: NextResponse.json({ ok: false, error: 'Evening mails are manager/admin only' }, { status: 403 }) };
  return { user };
}

export async function GET(req) {
  const { error } = await guard(req);
  if (error) return error;
  const [settings, preview, runs] = await Promise.all([
    getEveningSettings(), eveningPreview(), recentMailRuns(20)]);
  return NextResponse.json({ ok: true, settings, preview, runs, smtpConfigured: smtpConfigured() });
}

export async function POST(req) {
  const { user, error } = await guard(req);
  if (error) return error;
  const b = await req.json().catch(() => ({}));
  try {
    if (b.action === 'save') {
      const settings = await saveEveningSettings(b.settings || {}, user);
      const preview = await eveningPreview();
      return NextResponse.json({ ok: true, settings, preview });
    }
    if (b.action === 'preview') {
      return NextResponse.json({ ok: true, preview: await eveningPreview() });
    }
    if (b.action === 'test' || b.action === 'send-live') {
      if (b.settings) await saveEveningSettings(b.settings, user);
      const result = await sendEveningMails({
        mode: b.action === 'test' ? 'test' : 'live',
        force: b.force === true,
        forceLive: b.action === 'send-live',
        actor: user,
      });
      return NextResponse.json({ ok: result.ok, result, runs: await recentMailRuns(20) },
        { status: result.blocked ? 409 : 200 });
    }
    return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Evening mails failed: ' + e.message }, { status: 502 });
  }
}
