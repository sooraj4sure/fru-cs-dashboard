import { list, addAudit } from './db';
import { ensureSeed } from './seed';
import { CATEGORIES } from './constants';
import { ticketVisible } from './features';
import { correctedStage, dailyUploadState } from './awb-core';
import { sendMail, smtpConfigured } from './mailer';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// IST day bounds as UTC instants.
export function istDayBounds(dateStr) {
  const ist = dateStr || new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const start = new Date(ist + 'T00:00:00+05:30').getTime();
  return { date: ist, start, end: start + 86400000 };
}
const inDay = (iso, b) => iso && new Date(iso).getTime() >= b.start && new Date(iso).getTime() < b.end;
const isOpen = (t) => !t.deletedAt && !t.ignoredAt && !['Closed', 'Sent'].includes(t.status);

export async function buildDailyReport(dateStr) {
  await ensureSeed();
  const b = istDayBounds(dateStr);
  const [users, tickets, awbRows, awbBatches, skippedMails] = await Promise.all([list('users'), list('tickets'), list('awb_master'), list('awb_uploads'), list('skipped_mails')]);
  const cutoff = Number(process.env.AWB_UPLOAD_CUTOFF_HOUR); const awbAlert = dailyUploadState(awbBatches, Date.now(), Number.isFinite(cutoff)&&cutoff>=0&&cutoff<=23?cutoff:12);
  const awbStageCounts = {}; for (const r of awbRows) { const s = correctedStage(r); awbStageCounts[s]=(awbStageCounts[s]||0)+1; }
  const proactiveOpen = live0 => live0.filter(t=>t.source==='AWB Watch' && isOpen(t)).length;
  const activeUsers = users.filter(u => u.active !== false && !u.deletedAt);
  const nameOf = (id) => users.find(u => u.id === id)?.name || (id ? id : 'Unassigned');
  const live = tickets.filter(t => !t.deletedAt && !t.ignoredAt && ticketVisible(t));
  const ignoredTickets = tickets.filter(t => !t.deletedAt && t.ignoredAt && ticketVisible(t));
  const pickups = live.filter(t => t.category === 'Pickup');
  const complicated = live.filter(t => isOpen(t) && (t.priority === 'High' || t.status === 'Waiting for AWB' ||
    Date.now() - new Date(t.createdAt).getTime() > 24 * 3600000))
    .sort((a, c) => String(a.createdAt).localeCompare(String(c.createdAt)));
  const openByCategory = Object.fromEntries(CATEGORIES.map(c => [c, live.filter(t => isOpen(t) && t.category === c).length]));
  const completedByUser = activeUsers.map(u => ({ user: u.name,
    count: live.filter(t => t.completedBy === u.id && inDay(t.closedAt, b)).length })).filter(x => x.count > 0);
  const pendingByUser = activeUsers.map(u => ({ user: u.name,
    count: live.filter(t => isOpen(t) && t.assigneeId === u.id).length }));
  const report = {
    date: b.date, timezone: 'Asia/Kolkata',
    pickupsRequested: pickups.filter(t => inDay(t.createdAt, b)).length,
    pickupsArranged: pickups.filter(t => inDay(t.pickupArrangedAt, b)).length,
    pickupsCompleted: pickups.filter(t => t.status === 'Closed' && inDay(t.closedAt, b)).length,
    pickupsPending: pickups.filter(t => isOpen(t) && t.pickupStatus !== 'Arranged').length,
    ticketsCreated: live.filter(t => inDay(t.createdAt, b)).length,
    ticketsClosed: live.filter(t => inDay(t.closedAt, b)).length,
    openTotal: live.filter(isOpen).length,
    complicatedCount: complicated.length,
    complicated: complicated.slice(0, 15).map(t => ({ id: t.id, client: t.client, category: t.category,
      priority: t.priority, status: t.status, awb: t.awb, assignee: nameOf(t.assigneeId),
      ageHours: Math.floor((Date.now() - new Date(t.createdAt).getTime()) / 3600000), summary: t.summary })),
    openByCategory, completedByUser, pendingByUser,
    ndrOpen: live.filter(t => isOpen(t) && t.category === 'NDR / Address').length,
    delayOpen: live.filter(t => isOpen(t) && t.category === 'Delay / Stuck').length,
    unassignedOpen: live.filter(t => isOpen(t) && !t.assigneeId).length,
    awbMasterTotal: awbRows.length, awbStageCounts,
    awbUploadState: awbAlert.state, awbLastUploadAt: awbAlert.lastUploadAt,
    awbProactiveOpen: proactiveOpen(live),
    ignoredTickets: ignoredTickets.length,
    ignoredToday: ignoredTickets.filter(t => inDay(t.ignoredAt, b)).length,
    skippedMailsToday: skippedMails.filter(r => inDay(r.at, b)).length,
    skippedNoAwbToday: skippedMails.filter(r => inDay(r.at, b) && r.reason === 'no_awb').length,
    skippedMultipleAwbsToday: skippedMails.filter(r => inDay(r.at, b) && r.reason === 'multiple_awbs').length,
  };
  const subject = `FR U evening summary ${report.date}: ${report.pickupsArranged} pickups arranged, ${report.complicatedCount} complicated, ${report.openTotal} open`;
  const lines = [
    `FR U Logistics - Evening Summary (${report.date}, IST)`, '',
    `Pickups requested today: ${report.pickupsRequested}`,
    `Pickups arranged today: ${report.pickupsArranged}`,
    `Pickups completed/closed today: ${report.pickupsCompleted}`,
    `Pickups still pending arrangement: ${report.pickupsPending}`, '',
    `Tickets created today: ${report.ticketsCreated}`,
    `Tickets closed today: ${report.ticketsClosed}`,
    `Total open: ${report.openTotal} (Unassigned: ${report.unassignedOpen})`,
    `NDR open: ${report.ndrOpen} | Delay open: ${report.delayOpen}`,
    `Ignored tickets (Admin/Manager review): ${report.ignoredTickets} total, ${report.ignoredToday} ignored today`,
    `Info mails filtered today (no ticket): ${report.skippedMailsToday} (no AWB: ${report.skippedNoAwbToday}, multiple AWBs: ${report.skippedMultipleAwbsToday})`, '',
    report.awbUploadState === 'received'
      ? `AWB Master: today's file received. Total AWBs tracked: ${report.awbMasterTotal}. Proactive tickets open: ${report.awbProactiveOpen}.`
      : `ALERT: Today's AWB Master file has NOT been uploaded yet (cutoff ${awbAlert.cutoffHour}:00 IST). Total AWBs tracked: ${report.awbMasterTotal}. Proactive tickets open: ${report.awbProactiveOpen}.`,
    `AWB stages: ${Object.entries(report.awbStageCounts).map(([k,n])=>k+': '+n).join(' | ') || 'none'}`, '',
    `Complicated / needs attention (${report.complicatedCount}):`,
    ...(report.complicated.length ? report.complicated.map(t =>
      `- ${t.id} ${t.client} | ${t.category} | ${t.priority} | ${t.status} | AWB ${t.awb} | ${t.assignee} | ${t.ageHours}h old | ${t.summary}`) : ['- None']), '',
    'Open by category:',
    ...Object.entries(openByCategory).filter(([, n]) => n > 0).map(([c, n]) => `- ${c}: ${n}`), '',
    'Completed today by user:',
    ...(completedByUser.length ? completedByUser.map(x => `- ${x.user}: ${x.count}`) : ['- None']), '',
    'Pending by user:',
    ...pendingByUser.map(x => `- ${x.user}: ${x.count}`),
  ];
  const text = lines.join('\n');
  const row = (a, c) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #e3ddcd">${esc(a)}</td><td style="padding:6px 10px;border-bottom:1px solid #e3ddcd;text-align:right"><b>${esc(c)}</b></td></tr>`;
  const html = `<div style="font-family:system-ui,Arial,sans-serif;color:#2e2c28;max-width:680px;margin:auto">
    <h2 style="color:#46523d">FR U Logistics — Evening Summary</h2>
    <p>${esc(report.date)} (IST)</p>
    <table style="width:100%;border-collapse:collapse">
      ${row('Pickups requested today', report.pickupsRequested)}
      ${row('Pickups arranged today', report.pickupsArranged)}
      ${row('Pickups completed/closed today', report.pickupsCompleted)}
      ${row('Pickups pending arrangement', report.pickupsPending)}
      ${row('Tickets created today', report.ticketsCreated)}
      ${row('Tickets closed today', report.ticketsClosed)}
      ${row('Total open', report.openTotal)}
      ${row('NDR open / Delay open', report.ndrOpen + ' / ' + report.delayOpen)}
      ${row('Complicated / needs attention', report.complicatedCount)}
      ${row('Ignored tickets (Admin/Manager review)', report.ignoredTickets)}
      ${row('Info mails filtered today (no ticket)', report.skippedMailsToday)}
      ${row('AWB Master file today', report.awbUploadState === 'received' ? 'Received' : 'NOT UPLOADED - ALERT')}
      ${row('AWBs tracked / proactive open', report.awbMasterTotal + ' / ' + report.awbProactiveOpen)}
    </table>
    <h3 style="color:#46523d">Complicated cases</h3>
    ${report.complicated.length ? '<ul>' + report.complicated.map(t =>
      `<li><b>${esc(t.id)}</b> ${esc(t.client)} — ${esc(t.category)}, ${esc(t.priority)}, ${esc(t.status)}, AWB ${esc(t.awb)}, ${esc(t.assignee)}, ${t.ageHours}h old<br/><span style="color:#6f6a5e">${esc(t.summary)}</span></li>`).join('') + '</ul>' : '<p>None. Good day.</p>'}
    <h3 style="color:#46523d">Open by category</h3>
    <p>${Object.entries(openByCategory).filter(([, n]) => n > 0).map(([c, n]) => `${esc(c)}: <b>${n}</b>`).join(' · ') || 'None'}</p>
    <h3 style="color:#46523d">Completed today by user</h3>
    <p>${completedByUser.length ? completedByUser.map(x => `${esc(x.user)}: <b>${x.count}</b>`).join(' · ') : 'None'}</p>
    <h3 style="color:#46523d">Pending by user</h3>
    <p>${pendingByUser.map(x => `${esc(x.user)}: <b>${x.count}</b>`).join(' · ')}</p>
  </div>`;
  return { report, subject, text, html };
}

export async function sendDailySummary(actor = 'cron') {
  const { report, subject, text, html } = await buildDailyReport();
  const to = process.env.ADMIN_EMAIL || '';
  if (smtpConfigured() && to) {
    await sendMail({ to, subject, text, html });
    await addAudit(actor, 'daily-summary-sent', '', subject);
    return { ok: true, configured: true, mode: 'zoho-smtp-sent', to, subject, text, html, report };
  }
  const hook = process.env.N8N_ADMIN_SUMMARY_WEBHOOK || '';
  if (!hook) {
    return { ok: false, configured: false, mode: 'not-configured',
      message: 'N8N_ADMIN_SUMMARY_WEBHOOK is not set. Summary preview generated; connect n8n webhook to send email.',
      to, subject, text, html, report };
  }
  const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to, subject, html, text, report }) });
  if (!res.ok) throw new Error('n8n summary webhook ' + res.status);
  await addAudit(actor, 'daily-summary-sent', '', subject);
  return { ok: true, configured: true, mode: 'n8n-email-sent', to, subject, text, html, report };
}
