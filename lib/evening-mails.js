// Evening 5 PM mails: DB + SMTP wrapper around lib/evening-mails-core.js
// (pure grouping/HTML/duplicate-guard logic, unit-tested without mail).
// Live sending is OFF by default; see core file header for safety rules.
import { list, get, insert, update, addAudit } from './db';
import { ensureSeed } from './seed';
import { sendMail, smtpConfigured } from './mailer';
import {
  normalizeEveningSettings, buildEveningPlan, previewFromPlan, executeEveningPlan,
} from './evening-mails-core';

export * from './evening-mails-core';

export async function getEveningSettings() {
  await ensureSeed();
  const settings = await get('settings', 'main');
  return normalizeEveningSettings(settings?.eveningMails);
}

export async function saveEveningSettings(input, user) {
  await ensureSeed();
  const eveningMails = normalizeEveningSettings(input);
  const existing = await get('settings', 'main');
  if (existing) await update('settings', 'main', { eveningMails });
  else await insert('settings', { id: 'main', categoryOwners: {}, eveningMails });
  await addAudit(user, 'evening-mails-settings', '',
    `enabled=${eveningMails.enabled} clients=${Object.keys(eveningMails.clientContacts).length} couriers=${Object.keys(eveningMails.courierContacts).length}`);
  return eveningMails;
}

export async function eveningPreview(now = Date.now()) {
  const [rows, settings] = await Promise.all([list('awb_master'), getEveningSettings()]);
  return previewFromPlan(buildEveningPlan(rows, settings, now));
}

export async function sendEveningMails({ mode = 'test', force = false, forceLive = false, actor = 'system', now = Date.now() } = {}) {
  const [rows, settings] = await Promise.all([list('awb_master'), getEveningSettings()]);
  const plan = buildEveningPlan(rows, settings, now);
  if (!smtpConfigured()) {
    return { ok: false, blocked: true, mode, dateIst: plan.dateIst,
      reason: 'Zoho SMTP is not configured (SMTP_PASS missing in Vercel env). No mail sent.',
      sent: [], failed: [], skipped: [], duplicates: [], totals: plan.totals };
  }
  const runs = await list('mail_runs');
  const byKey = new Map(runs.map(r => [r.key, r]));
  const result = await executeEveningPlan(plan, {
    mode, force, forceLive, now,
    sendOne: (mail) => sendMail(mail),
    findRun: async (key) => byKey.get(key) || null,
    recordRun: async (run, existing) => {
      try {
        if (existing && existing.status !== 'sent' && !force) await update('mail_runs', existing.id, run);
        else await insert('mail_runs', run);
      } catch {
        try { await update('mail_runs', run.id, run); } catch {}
      }
      byKey.set(run.key, run);
    },
  });
  await addAudit(actor, 'evening-mails-' + mode, '',
    `${plan.dateIst}: sent=${result.sent.length} failed=${result.failed.length} skipped=${result.skipped.length} duplicates=${result.duplicates.length}${result.blocked ? ' blocked: ' + result.reason : ''}`);
  return result;
}

export async function recentMailRuns(limit = 30) {
  const runs = await list('mail_runs');
  return runs.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit)
    .map(r => ({ id: r.id, at: r.at, dateIst: r.dateIst, type: r.type, mode: r.mode,
      groupName: r.groupName, recipient: r.recipient, awbCount: r.awbCount,
      status: r.status, error: r.error || '' }));
}
