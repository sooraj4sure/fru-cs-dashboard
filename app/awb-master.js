'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AWB_MASTER_SAMPLE_CSV, AWB_MASTER_SAMPLE_FILENAME } from '../lib/constants';

const STAGES = ['Booked','In Transit','Out for Delivery','Delivered','NDR','RTO','Delayed','Exception','Unknown'];
const fmtDate = (v) => { if (!v) return '-'; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }); };
const fmtDT = (v) => { if (!v) return '-'; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
const money = (v) => v == null || v === '' ? '-' : '₹' + Number(v).toLocaleString('en-IN');
const stageClass = (s) => 'badge stage-' + String(s || 'Unknown').toLowerCase().replace(/[^a-z]+/g, '-');

const normName = (s) => String(s ?? '').toLowerCase().replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');

// Evening 5 PM mails: client MIS + courier chasing. Live is OFF by
// default; test mails go only to the test email. Contacts are never
// guessed - rows without a saved contact are skipped and reported.
function EveningMailsCard({ setNotice }) {
  const [em, setEm] = useState(null); // {settings, preview, runs, smtpConfigured}
  const [settings, setSettings] = useState(null);
  const [busyEm, setBusyEm] = useState(false);
  const [emResult, setEmResult] = useState(null);

  async function loadEm() {
    const r = await fetch('/api/awb-master/evening-mails');
    const d = await r.json();
    if (d.ok) { setEm(d); setSettings(d.settings); }
    else setNotice(d.error || 'Evening mails load failed');
  }
  useEffect(() => { loadEm(); }, []);

  async function emCall(action, extra = {}) {
    setBusyEm(true);
    try {
      const r = await fetch('/api/awb-master/evening-mails', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, settings, ...extra }) });
      const d = await r.json();
      if (d.settings) setSettings(d.settings);
      if (d.preview) setEm(cur => ({ ...cur, preview: d.preview }));
      if (d.runs) setEm(cur => ({ ...cur, runs: d.runs }));
      if (action === 'save') setNotice(d.ok ? 'Evening mail contacts saved.' : (d.error || 'Save failed'));
      if (action === 'preview') setNotice(d.ok ? 'Evening mail preview refreshed. Nothing sent.' : (d.error || 'Preview failed'));
      if (d.result) {
        setEmResult(d.result);
        const x = d.result;
        setNotice(x.blocked ? x.reason
          : `${action === 'test' ? 'Test' : 'Live'} evening mails: ${x.sent.length} sent, ${x.failed.length} failed, ${x.skipped.length} skipped (no/disabled contact), ${x.duplicates.length} already sent today.`);
      } else if (!d.ok && action !== 'save' && action !== 'preview') setNotice(d.error || 'Evening mails failed');
      return d;
    } catch (e) { setNotice('Evening mails failed: ' + e.message); }
    setBusyEm(false);
  }
  const runEm = async (action, extra) => { const d = await emCall(action, extra); setBusyEm(false); return d; };

  if (!em || !settings) return <div className="card"><h2>Evening Mails — 5 PM client MIS + courier chasing</h2>
    <p className="small">Loading evening mail settings...</p></div>;
  const preview = em.preview;
  const contactOf = (kind, group) => {
    const contacts = kind === 'client' ? settings.clientContacts : settings.courierContacts;
    return contacts[group.key] || (group.partner ? contacts[normName(group.partner)] : null) || null;
  };
  const setContact = (kind, group, patch) => {
    const field = kind === 'client' ? 'clientContacts' : 'courierContacts';
    const cur = contactOf(kind, group) || { name: group.name, email: group.email || '', enabled: true };
    setSettings(s => ({ ...s, [field]: { ...s[field],
      [group.key]: { ...cur, name: group.name, ...patch } } }));
  };
  const contactTable = (kind, groups, countLabel) => (
    <div className="table-wrap awb-table"><table>
      <thead><tr><th>{kind === 'client' ? 'Client' : 'Courier partner / account'}</th><th>{countLabel}</th>
        <th>Email(s) — comma separated</th><th>On</th></tr></thead>
      <tbody>{groups.map(g => {
        const c = contactOf(kind, g);
        const email = c ? c.email : (g.email || '');
        return (<tr key={g.key}>
          <td><b>{g.name}</b>{!email && <><br /><span className="badge high">no contact — will skip</span></>}
            {g.emailSource && <><br /><span className="small">{g.emailSource}</span></>}</td>
          <td>{g.awbCount}</td>
          <td><input value={email} placeholder={kind === 'client' ? 'client@company.com' : 'support@courier.com'}
            onChange={e => setContact(kind, g, { email: e.target.value })} style={{ minWidth: 220 }} /></td>
          <td><input type="checkbox" checked={c ? c.enabled : true}
            onChange={e => setContact(kind, g, { enabled: e.target.checked })} /></td>
        </tr>);
      })}</tbody></table></div>
  );
  const lastRun = em.runs?.[0];
  return (
    <div className="card">
      <div className="card-head"><h2>Evening Mails — 5 PM client MIS + courier chasing</h2>
        <span className={'badge ' + (settings.enabled ? 'done' : 'high')}>
          {settings.enabled ? 'LIVE ON (5 PM auto)' : 'OFF — test first'}</span></div>
      <p className="small">Every evening 5:00 PM IST: each <b>client</b> gets one HTML MIS mail with only the AWBs they raised an open support ticket against
        (active + delivered today; proactive-only AWBs are excluded); each <b>courier partner</b> gets one chasing mail listing only delayed / stuck /
        NDR / RTO / exception AWBs, asking reason + resolution. Trigger: local n8n Workflow 07
        (<code>07-fru-evening-mails-5pm.json</code>) calls the dashboard — set its <code>x-cron-secret</code> header to
        the dashboard <code>CRON_SECRET</code> value. Client email comes only from saved contacts below (never guessed, never from the upload file); missing contacts are skipped.
        {!em.smtpConfigured && <b> ⚠ Zoho SMTP not configured (SMTP_PASS missing) — no mail can send yet.</b>}</p>
      <div className="row awb-filters">
        <label>Test email (test mails go only here)
          <input value={settings.testEmail} placeholder="you@frulogistics.com"
            onChange={e => setSettings(s => ({ ...s, testEmail: e.target.value }))} /></label>
        <label>CC on live mails (optional)
          <input value={settings.cc} placeholder="ops@frulogistics.com"
            onChange={e => setSettings(s => ({ ...s, cc: e.target.value }))} /></label>
        <label>Auto-send daily 5 PM
          <input type="checkbox" checked={settings.enabled}
            onChange={e => setSettings(s => ({ ...s, enabled: e.target.checked }))} /> Enabled</label>
      </div>
      <h3>Client contacts ({preview.totals.clientMails} clients · {preview.totals.clientAwbs} AWBs today)</h3>
      {preview.clientGroups.length ? contactTable('client', preview.clientGroups, 'Ticket AWBs in MIS')
        : <p className="small">No active client AWBs right now.</p>}
      <h3>Courier contacts ({preview.totals.courierMails} partners · {preview.totals.courierAwbs} anomaly AWBs today)</h3>
      {preview.courierGroups.length ? contactTable('courier', preview.courierGroups, 'Anomaly AWBs')
        : <p className="small">No anomaly AWBs right now — no chasing mail needed.</p>}
      {preview.warnings.length > 0 && <div className="summary" style={{ marginTop: 10 }}>
        <b>Preview warnings:</b>
        <ul className="awb-errors">{preview.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        {preview.missingClients.length > 0 && <span className="small">Missing client contacts: {preview.missingClients.join(', ')}<br /></span>}
        {preview.missingCouriers.length > 0 && <span className="small">Missing courier contacts: {preview.missingCouriers.join(', ')}</span>}
      </div>}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="btn primary" disabled={busyEm} onClick={() => runEm('save')}>Save contacts</button>
        <button className="btn" disabled={busyEm} onClick={() => runEm('preview')}>Preview (no send)</button>
        <button className="btn" disabled={busyEm || !settings.testEmail.trim()}
          onClick={() => runEm('test')}>Send test mails to test email</button>
        <button className="btn danger" disabled={busyEm}
          onClick={() => { if (window.confirm('Send LIVE evening mails now to saved client + courier contacts? Missing contacts will be skipped. Same-day duplicates are blocked.')) runEm('send-live'); }}>
          Send live now</button>
      </div>
      {emResult && <div className="summary" style={{ marginTop: 10 }}>
        <b>Last {emResult.mode} run ({emResult.dateIst}):</b> {emResult.sent.length} sent · {emResult.failed.length} failed ·
        {' '}{emResult.skipped.length} skipped · {emResult.duplicates.length} duplicates blocked
        {emResult.sent.length > 0 && <><br /><span className="small">Sent: {emResult.sent.map(s => `${s.name} → ${s.recipient} (${s.awbCount} AWBs)`).join('; ')}</span></>}
        {emResult.skipped.length > 0 && <><br /><span className="small">Skipped: {emResult.skipped.map(s => `${s.name} (${s.reason})`).join('; ')}</span></>}
        {emResult.failed.length > 0 && <><br /><span className="small">Failed: {emResult.failed.map(s => `${s.name}: ${s.error}`).join('; ')}</span></>}
      </div>}
      {lastRun && <p className="small">Last recorded mail: {fmtDT(lastRun.at)} · {lastRun.mode} {lastRun.type} ·
        {' '}{lastRun.groupName} → {lastRun.recipient} · {lastRun.awbCount} AWBs · {lastRun.status}
        {lastRun.error ? ' · ' + lastRun.error : ''}</p>}
    </div>
  );
}

export default function AwbMaster({ setNotice, onChanged, bulkOnly = false }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState('');
  const [result, setResult] = useState(null);
  const [q, setQ] = useState('');
  const [fStage, setFStage] = useState('All');
  const [fVendor, setFVendor] = useState('All');
  const [fType, setFType] = useState('All');
  const [fClient, setFClient] = useState('All');
  const [fDate, setFDate] = useState('');
  const [detail, setDetail] = useState(null);
  const [bdText, setBdText] = useState('');
  const [bdPreview, setBdPreview] = useState(null);
  const [bdResult, setBdResult] = useState(null);
  const [testAwb, setTestAwb] = useState('');
  const [diag, setDiag] = useState(null);
  const [bulkPaste, setBulkPaste] = useState('');
  const [bulkRows, setBulkRows] = useState([]);
  const [bulkClient, setBulkClient] = useState('All');
  const [bulkProgress, setBulkProgress] = useState('');
  // Blue Dart Bulk Tracking (separate temporary job, no tickets/Master)
  const [bdBulkText, setBdBulkText] = useState('');
  const [bdBulkJob, setBdBulkJob] = useState(null);
  const [bdBulkBusy, setBdBulkBusy] = useState(false);
  const [bdBulkPollError, setBdBulkPollError] = useState('');
  const [bdBulkSnoozeUntil, setBdBulkSnoozeUntil] = useState(0);
  const bdBulkDoneNotified = useRef('');

  async function load() {
    const r = await fetch('/api/awb-master');
    const d = await r.json();
    if (d.ok) setData(d); else setNotice(d.error || 'AWB Master load failed');
  }
  useEffect(() => { load(); }, []);

  async function importPayload(payload, label) {
    setBusy(true);
    try {
      const r = await fetch('/api/awb-master/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const d = await r.json();
      if (!d.ok) { setResult(null); setNotice(d.error || 'Import failed'); setBusy(false); return; }
      setResult(d);
      setNotice(`${label}: ${d.inserted} inserted, ${d.duplicates} duplicates skipped` +
        (d.updatedExisting ? ` (${d.updatedExisting} existing updated)` : '') +
        `, ${d.errors.length} error rows` +
        (d.ticketsCreated ? `, ${d.ticketsCreated} proactive tickets raised` : ''));
      await load(); onChanged?.();
    } catch (e) { setNotice('Import failed: ' + e.message); }
    setBusy(false);
  }
  async function onFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (/\.(csv|txt)$/i.test(file.name)) {
      await importPayload({ fileName: file.name, text: await file.text() }, file.name);
      e.target.value = '';
      return;
    }
    const buf = await file.arrayBuffer();
    let binary = ''; const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await importPayload({ fileName: file.name, xlsxBase64: btoa(binary) }, file.name);
    e.target.value = '';
  }
  async function refresh(awb = '') {
    setBusy(true);
    try {
      const r = await fetch('/api/awb-master/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ awb }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Refresh failed'); return; }
      setNotice(`Tracking refresh: ${d.checked} checked, ${d.updated} status changes, ${d.ticketsCreated} proactive tickets raised` +
        (d.demo ? `, ${d.demo} demo (no courier API configured)` : '') + (d.notFound ? `, ${d.notFound} not found on any account` : '') + (d.note ? '. ' + d.note : ''));
      await load(); onChanged?.();
      if (awb) setDetail(cur => cur && cur.awb === awb ? null : cur);
    } catch (e) { setNotice('Refresh failed: ' + e.message); }
    setBusy(false);
  }

  async function bdCall(path, payload) {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'Blue Dart request failed');
    return d;
  }
  async function previewBlueDart() {
    setBusy(true);
    try {
      const d = await bdCall('/api/awb-master/bluedart/preview', { text: bdText });
      setBdPreview(d); setBdResult(null);
      setNotice(`Blue Dart preview: ${d.found} AWBs found, ${d.newCount} new, ${d.existingCount} already in master, ${d.duplicates} repeats, ${d.invalidCount} ignored numbers`);
    } catch (e) { setNotice(e.message); }
    setBusy(false);
  }
  async function importBlueDart() {
    setBusy(true);
    try {
      const d = await bdCall('/api/awb-master/bluedart/import', { text: bdText });
      setBdResult(d); setBdPreview(null);
      setNotice(`Blue Dart: ${d.inserted} added, ${d.existing} already present. ` +
        (d.agentTrigger?.triggered ? 'Agent triggered immediately - client name/status will fill in shortly.'
          : d.agentTrigger?.note || 'Agent queued.'));
      await load(); onChanged?.();
    } catch (e) { setNotice(e.message); }
    setBusy(false);
  }
  async function runBlueDartAgent() {
    setBusy(true);
    try {
      const d = await bdCall('/api/awb-master/bluedart/run-agent', {});
      setNotice(`Blue Dart agent: ${d.pendingCount} pending details, ${d.statusDueCount} status due. ` +
        (d.agentTrigger?.triggered ? 'Triggered now.' : d.agentTrigger?.note || ''));
      await load();
    } catch (e) { setNotice(e.message); }
    setBusy(false);
  }

  async function runDiagnostic() {
    setBusy(true);
    try {
      const r = await fetch('/api/awb-master/courier-test', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ awb: testAwb.trim() }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Diagnostic failed'); return; }
      setDiag(d);
      setNotice(d.tracking ? `Diagnostic: ${d.tracking.awb} -> ${d.tracking.outcome}${d.tracking.accountLabel ? ' via ' + d.tracking.accountLabel : ''}`
        : 'Diagnostic done - see courier API card');
    } catch (e) { setNotice('Diagnostic failed: ' + e.message); }
    setBusy(false);
  }

  async function bulkCall(payload) {
    const r = await fetch('/api/awb-master/bulk-status', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'Bulk status failed');
    return d;
  }
  async function runBulk(payload, label) {
    setBusy(true); setBulkRows([]); setBulkClient('All');
    try {
      const parsed = await bulkCall({ action: 'parse', ...payload });
      const records = parsed.records || [];
      if (!records.length) { setNotice('Bulk status: no valid AWBs found in ' + label); setBusy(false); return; }
      setNotice(`Bulk status: ${records.length} AWBs found${parsed.duplicates ? `, ${parsed.duplicates} duplicates removed` : ''}. Fetching live status, no tickets will be created.`);
      const out = [];
      for (let i = 0; i < records.length; i += 50) {
        setBulkProgress(`Fetching ${Math.min(i + 50, records.length)} of ${records.length} AWBs...`);
        const d = await bulkCall({ action: 'fetch', records: records.slice(i, i + 50) });
        out.push(...d.rows); setBulkRows([...out]);
      }
      setBulkProgress('');
      const found = out.filter(r => r.trackingOutcome === 'found').length;
      setNotice(`Bulk status done: ${out.length} checked, ${found} found, ${out.length - found} not found/failed. No tickets created, nothing saved to AWB Master.`);
    } catch (e) { setBulkProgress(''); setNotice('Bulk status failed: ' + e.message); }
    setBusy(false);
  }
  async function onBulkFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    let binary = ''; const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await runBulk({ fileName: file.name, xlsxBase64: btoa(binary) }, file.name);
    e.target.value = '';
  }
  // ---- Blue Dart Bulk Tracking ----
  async function bdBulkCall(payload) {
    const r = await fetch('/api/awb-master/bluedart-bulk', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json();
    if (!d.ok) { const e = new Error(d.error || 'Blue Dart bulk tracking failed'); e.data = d; throw e; }
    return d;
  }
  async function createBdBulk(payload, label) {
    setBdBulkBusy(true); setBdBulkPollError(''); setBdBulkSnoozeUntil(0);
    try {
      const d = await bdBulkCall({ action: 'create', ...payload });
      bdBulkDoneNotified.current = '';
      setBdBulkJob(d.job);
      setNotice(`Blue Dart bulk: ${d.job.total} AWBs queued` +
        (d.job.duplicates ? `, ${d.job.duplicates} duplicates removed` : '') +
        (d.job.invalidCount ? `, ${d.job.invalidCount} invalid numbers ignored` : '') +
        '. ' + (d.agentTrigger?.triggered ? 'Agent triggered now.'
          : 'Agent will pick this up on its next poll (about 2 minutes).') +
        ' No tickets will be created and nothing is saved to AWB Master.');
    } catch (e) {
      const d = e.data || {};
      setNotice('Blue Dart bulk: ' + e.message +
        (d.invalidCount ? ` (${d.invalidCount} invalid numbers ignored)` : '') +
        (d.duplicates ? ` (${d.duplicates} duplicates)` : ''));
    }
    setBdBulkBusy(false);
  }
  async function onBdBulkFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (/\.xlsx$/i.test(file.name)) {
      const buf = await file.arrayBuffer();
      let binary = ''; const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      await createBdBulk({ fileName: file.name, xlsxBase64: btoa(binary) }, file.name);
    } else {
      await createBdBulk({ fileName: file.name, text: await file.text() }, file.name);
    }
    e.target.value = '';
  }
  async function retryBdBulk() {
    if (!bdBulkJob) return;
    setBdBulkBusy(true); setBdBulkPollError(''); setBdBulkSnoozeUntil(0);
    try {
      const d = await bdBulkCall({ action: 'retry', jobId: bdBulkJob.id });
      setBdBulkJob(d.job);
      setNotice(`Blue Dart bulk retry: ${d.requeued} failed AWB(s) requeued. ` +
        (d.agentTrigger?.triggered ? 'Agent triggered now.' : 'Agent will pick this up on its next poll.'));
    } catch (e) { setBdBulkPollError(e.message); setNotice('Blue Dart bulk retry failed: ' + e.message); }
    setBdBulkBusy(false);
  }
  async function clearBdBulk() {
    if (!bdBulkJob) { setBdBulkText(''); return; }
    if (!window.confirm('Remove this Blue Dart bulk job? Received results on screen will be cleared. AWB Master and tickets are not affected.')) return;
    setBdBulkBusy(true);
    try {
      await bdBulkCall({ action: 'clear', jobId: bdBulkJob.id });
      setBdBulkJob(null); setBdBulkText(''); setBdBulkPollError('');
      setNotice('Blue Dart bulk job removed. Paste the next lot fresh, it will not merge.');
    } catch (e) { setNotice('Remove bulk job failed: ' + e.message); }
    setBdBulkBusy(false);
  }
  // Resume the latest temporary job when the Bulk Status tab opens.
  useEffect(() => {
    if (!bulkOnly) return;
    bdBulkCall({ action: 'latest' }).then(d => { if (d.job) setBdBulkJob(d.job); }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkOnly]);
  // Poll while real statuses are still arriving. Pending AWBs stay in
  // the loading counts only - never shown as Unknown placeholder rows.
  useEffect(() => {
    if (!bdBulkJob || bdBulkJob.pending === 0) return undefined;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const d = await bdBulkCall({ action: 'get', jobId: bdBulkJob.id });
        if (stopped) return;
        setBdBulkPollError('');
        setBdBulkJob(d.job);
        if (d.job.complete && bdBulkDoneNotified.current !== d.job.id) {
          bdBulkDoneNotified.current = d.job.id;
          setNotice(`Blue Dart bulk complete: ${d.job.received} of ${d.job.total} statuses received. No tickets created, no new AWB Master rows.`);
        }
      } catch (e) {
        if (!stopped) setBdBulkPollError(e.message);
      }
    }, 5000);
    return () => { stopped = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bdBulkJob?.id, bdBulkJob?.pending]);
  const bdBulkLastActivity = bdBulkJob
    ? Math.max(new Date(bdBulkJob.createdAt || 0).getTime(),
        new Date(bdBulkJob.lastUpdateAt || 0).getTime()) : 0;
  const bdBulkStale = Boolean(bdBulkJob && bdBulkJob.pending > 0 &&
    Date.now() - bdBulkLastActivity > 180000 && Date.now() > bdBulkSnoozeUntil);
  const bdBulkShowWait = bdBulkStale || Boolean(bdBulkPollError);

  function downloadAwbMasterSample() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([AWB_MASTER_SAMPLE_CSV], { type: 'text/csv;charset=utf-8' }));
    a.download = AWB_MASTER_SAMPLE_FILENAME;
    a.click(); URL.revokeObjectURL(a.href);
    setNotice('Sample downloaded: ' + AWB_MASTER_SAMPLE_FILENAME +
      ' (exact headers only, no example rows). Fill your AWBs below the headers, then upload.');
  }
  async function removeLot(batch) {
    setBusy(true);
    try {
      const pr = await fetch('/api/awb-master/remove-lot', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ batchId: batch.id, preview: true }) });
      const pd = await pr.json();
      if (!pd.ok) { setNotice(pd.error || 'Remove lot preview failed'); setBusy(false); return; }
      const pv = pd.preview;
      const ok = window.confirm(
        `PERMANENTLY delete lot "${pv.fileName}"? This cannot be undone.\n\n` +
        `Lot AWBs: ${pv.lotAwbCount} (${pv.rowsToRemove} AWB Master rows will be permanently deleted)\n` +
        `Tickets permanently deleted (only this lot's AWBs, any status incl. Sent/Closed/Trash): ${pv.ticketsToDelete}` +
        ` (${pv.customerTicketsToDelete} customer + ${pv.proactiveTicketsToDelete} proactive)\n` +
        `Tickets kept (also contain another lot's AWBs; this lot's AWBs are removed from them): ${pv.ticketsKeptMultiLot}\n` +
        `Of the deleted tickets, already in Trash: ${pv.ticketsAlreadyTrashed}` +
        (pv.limitation ? `\n\nNote: ${pv.limitation}` : '') +
        `\n\nDeleted tickets do NOT go to Trash and cannot be restored. WhatsApp conversation history is not deleted.`);
      if (!ok) { setBusy(false); return; }
      const r = await fetch('/api/awb-master/remove-lot', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ batchId: batch.id }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Remove lot failed'); setBusy(false); return; }
      setNotice(`Lot permanently deleted: ${d.fileName}, ${d.removedRows} AWB rows deleted, ` +
        `${d.ticketsDeleted} ticket(s) permanently deleted, ${d.ticketsKeptMultiLot} multi-lot ticket(s) kept` +
        (d.ticketsAlreadyTrashed ? ` (${d.ticketsAlreadyTrashed} were already in Trash)` : '') + '.');
      await load(); onChanged?.();
    } catch (e) { setNotice('Remove lot failed: ' + e.message); }
    setBusy(false);
  }
  const rows = data?.rows || [];
  const vendors = useMemo(() => [...new Set(rows.map(r => r.vendor).filter(Boolean))], [rows]);
  const clients = useMemo(() => [...new Set(rows.map(r => r.clientName || r.client).filter(Boolean))].sort(), [rows]);
  const downloadCsv = (list, name) => {
    const cols = [['AWB', r => r.awb], ['Client Name', r => r.clientName || r.client || ''],
      ['Reference / Order', r => r.referenceNo || r.orderNo || ''], ['Vendor', r => r.trackingCourier || r.vendor || ''],
      ['Account', r => r.trackingAccount || ''], ['Type', r => r.serviceType || ''],
      ['Booking Date', r => r.bookingDate || ''], ['From', r => r.from || ''],
      ['Destination', r => r.to || r.destination || ''], ['Destination Pincode', r => r.destinationPincode || ''],
      ['Stage', r => r.stage || ''], ['Status', r => r.status || ''], ['Location', r => r.location || ''],
      ['Last Scan', r => r.lastScanAt || ''], ['Expected Delivery', r => r.expectedDate || ''],
      ['COD Amount', r => r.codAmount ?? ''], ['Value', r => r.value ?? ''],
      ['Consignee', r => r.consignee || ''], ['Phone', r => r.phone || ''],
      ['Service', r => r.bdService || r.service || ''], ['Product Type', r => r.productType || ''],
      ['Weight', r => r.weight || ''], ['Delivered Date', r => r.deliveredDate || ''],
      ['Last Checked', r => r.lastCheckedAt || '']];
    const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const sorted = [...list].sort((a, b) => String(a.clientName || a.client || '')
      .localeCompare(String(b.clientName || b.client || '')) || String(a.awb).localeCompare(String(b.awb)));
    const csv = '\ufeff' + [cols.map(c => esc(c[0])).join(','),
      ...sorted.map(r => cols.map(c => esc(c[1](r))).join(','))].join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = name + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click(); URL.revokeObjectURL(a.href);
  };
  const visible = rows.filter(r =>
    (fStage === 'All' || r.stage === fStage) &&
    (fVendor === 'All' || r.vendor === fVendor) &&
    (fType === 'All' || r.serviceType === fType) &&
    (fClient === 'All' || (r.clientName || r.client) === fClient) &&
    (!fDate || r.bookingDate === fDate) &&
    JSON.stringify([r.awb, r.client, r.clientName, r.orderNo, r.referenceNo, r.phone, r.consignee, r.destination, r.from, r.to]).toLowerCase().includes(q.toLowerCase()));
  const maxStage = Math.max(1, ...STAGES.map(s => data?.stageCounts?.[s] || 0));
  const alert = data?.alert;

  const bulkCard = (<>
    <div className="card">
      <div className="card-head"><h2>Bulk status check — separate, no tickets</h2></div>
      <p className="small">Admin/Manager only. Upload Excel or paste rows with AWB, client and vendor.
        Live status is fetched for all AWBs: Delhivery C2C/B2B/LR, Xpressbees regular/B2B, and DTDC mixed in one file. Blue Dart is skipped here — use Blue Dart Bulk Tracking below. Nothing is saved to AWB Master and <b>no tickets are created</b>.
        Then download all at once, or select one client and download only that client.</p>
      <label>Excel file<input type="file" accept=".xlsx" disabled={busy} onChange={onBulkFile} /></label>
      <label>Or paste rows (with header row)
        <textarea rows={4} value={bulkPaste} onChange={e => setBulkPaste(e.target.value)}
          placeholder={'AWB_NO\tMerchant_Name\tVendor_Name\n3617...\tClient Name\tDelhivery'} /></label>
      <div className="row">
        <button className="btn primary" disabled={busy || !bulkPaste.trim()}
          onClick={() => runBulk({ text: bulkPaste }, 'pasted rows')}>Fetch status for all</button>
        {bulkProgress && <span className="small">{bulkProgress}</span>}
        {(bulkRows.length > 0 || bulkPaste) && <button className="btn" disabled={busy}
          onClick={() => { setBulkRows([]); setBulkPaste(''); setBulkClient('All'); setBulkProgress('');
            setNotice('Bulk lot cleared. Upload next file fresh, it will not merge.'); }}>
          Remove lot</button>}
      </div>
      {bulkRows.length > 0 && (<>
        <div className="row awb-filters">
          <label>Client<select value={bulkClient} onChange={e => setBulkClient(e.target.value)}>
            <option>All</option>
            {[...new Set(bulkRows.map(r => r.clientName || r.client).filter(Boolean))].sort()
              .map(v => <option key={v}>{v}</option>)}
          </select></label>
          <button className="btn primary" onClick={() => downloadCsv(
            bulkClient === 'All' ? bulkRows : bulkRows.filter(r => (r.clientName || r.client) === bulkClient),
            bulkClient === 'All' ? 'bulk-status-all-clients' : 'bulk-status-' + bulkClient.replace(/[^a-z0-9]+/gi, '-'))}>
            Download {bulkClient === 'All' ? 'all' : bulkClient} CSV
            ({bulkClient === 'All' ? bulkRows.length : bulkRows.filter(r => (r.clientName || r.client) === bulkClient).length})
          </button>
          <span className="small">{bulkRows.filter(r => r.trackingOutcome === 'found').length} found ·
            {' '}{bulkRows.filter(r => r.trackingOutcome !== 'found').length} not found/failed</span>
        </div>
        <div className="table-wrap awb-table"><table>
          <thead><tr><th>AWB</th><th>Client</th><th>Vendor</th><th>Stage</th><th>Status</th><th>Location</th><th>Expected</th></tr></thead>
          <tbody>{bulkRows.filter(r => bulkClient === 'All' || (r.clientName || r.client) === bulkClient)
            .slice(0, 300).map(r => (
            <tr key={r.awb}><td><b>{r.awb}</b></td><td>{r.clientName || r.client || '-'}</td>
              <td>{r.trackingCourier || r.vendor || '-'}</td>
              <td><span className={stageClass(r.stage)}>{r.stage}</span></td>
              <td>{/^pending$/i.test(r.status || '') ? 'On the Way (Pending)' : (r.status || r.trackingOutcome)}</td><td>{r.location || '-'}</td>
              <td>{fmtDate(r.expectedDate)}</td></tr>))}</tbody></table></div>
      </>)}
    </div>
    <div className="card">
      <div className="card-head"><h2>Blue Dart Bulk Tracking</h2>
        {bdBulkJob && <span className={'badge ' + (bdBulkJob.complete ? 'done' : 'high')}>
          {bdBulkJob.complete ? 'Complete' : 'Waiting for agent'}</span>}</div>
      <p className="small">Admin/Manager only. Paste or upload 11-digit Blue Dart AWBs (messy text is fine;
        duplicates are removed and invalid numbers are counted). The office-PC / Agent Hub agent fetches
        real portal status through the existing pending/update flow. Results appear only when a real status
        arrives — pending AWBs stay in the loading counts, never as Unknown rows.
        <b> No tickets are created and no new AWB Master rows are saved</b> (an AWB already in Master may
        have its status updated). This is a temporary job; remove it when done.</p>
      <label>Upload file (.xlsx / .csv / .txt with Blue Dart AWBs)
        <input type="file" accept=".xlsx,.csv,.txt" disabled={bdBulkBusy} onChange={onBdBulkFile} /></label>
      <label>Or paste Blue Dart AWBs / message text
        <textarea rows={4} value={bdBulkText} onChange={e => setBdBulkText(e.target.value)}
          placeholder={'e.g. 53710656720, 58175458390, 58175470113'} /></label>
      <div className="row">
        <button className="btn primary" disabled={bdBulkBusy || !bdBulkText.trim()}
          onClick={() => createBdBulk({ text: bdBulkText }, 'pasted AWBs')}>
          {bdBulkBusy ? 'Working...' : 'Start Blue Dart bulk tracking'}</button>
        {(bdBulkJob || bdBulkText) && <button className="btn" disabled={bdBulkBusy} onClick={clearBdBulk}>
          Remove / clear job</button>}
      </div>
      {bdBulkJob && (<>
        <div className="summary" style={{ marginTop: 10 }}>
          <b>{bdBulkJob.complete ? 'Complete' : 'Loading statuses'}:</b>{' '}
          {bdBulkJob.received} received · {bdBulkJob.checking} checking · {bdBulkJob.queued} queued
          {bdBulkJob.failed ? ` · ${bdBulkJob.failed} failed` : ''} · {bdBulkJob.total} total
          {bdBulkJob.duplicates ? ` · ${bdBulkJob.duplicates} duplicates removed` : ''}
          {bdBulkJob.invalidCount ? ` · ${bdBulkJob.invalidCount} invalid ignored` : ''}
          <div className="progress" style={{ marginTop: 8 }} role="progressbar"
            aria-valuenow={bdBulkJob.received} aria-valuemin={0} aria-valuemax={bdBulkJob.total}>
            <div className="progress-bar"
              style={{ width: (bdBulkJob.total ? bdBulkJob.received / bdBulkJob.total * 100 : 0) + '%' }} />
          </div>
          {bdBulkJob.pending > 0 && <span className="small">
            ⏳ Waiting for the Blue Dart agent: {bdBulkJob.pending} AWB(s) still to come
            ({bdBulkJob.checking} checking, {bdBulkJob.queued} queued). This page checks every 5 seconds.
            No status is shown until the real portal status arrives.</span>}
          {bdBulkJob.failed > 0 && <><br /><span className="small">
            Failed (agent reported): {bdBulkJob.failedRows.map(f => `${f.awb} (${f.error})`).join('; ')}
          </span></>}
        </div>
        {bdBulkShowWait && <div className="summary" style={{ marginTop: 10 }} role="alert">
          <b>{bdBulkPollError ? 'Could not check the bulk job just now.' :
            'Still waiting — the Blue Dart agent may be offline or busy.'}</b>
          <span className="small"> {bdBulkPollError || 'No new status for over 3 minutes. Nothing has been guessed or filled in.'}
            {' '}You can retry (re-trigger the agent and requeue failed AWBs) or keep waiting.</span>
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn primary" disabled={bdBulkBusy} onClick={retryBdBulk}>Retry</button>
            <button className="btn" disabled={bdBulkBusy}
              onClick={() => { setBdBulkSnoozeUntil(Date.now() + 180000); setBdBulkPollError(''); }}>
              Keep waiting</button>
          </div>
        </div>}
        {!bdBulkShowWait && bdBulkJob.failed > 0 && bdBulkJob.pending === 0 && (
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn primary" disabled={bdBulkBusy} onClick={retryBdBulk}>
              Retry failed AWBs ({bdBulkJob.failed})</button>
          </div>)}
        {bdBulkJob.results.length > 0 && (<>
          <div className="row awb-filters">
            <button className="btn primary" onClick={() => downloadCsv(bdBulkJob.results,
              bdBulkJob.complete ? 'bluedart-bulk-complete' : 'bluedart-bulk-partial')}>
              Download {bdBulkJob.complete ? 'complete' : 'partial'} CSV ({bdBulkJob.received} received)
            </button>
            <span className="small">{bdBulkJob.complete
              ? 'All statuses received.'
              : `Partial file: only the ${bdBulkJob.received} AWB(s) whose real status has arrived; ${bdBulkJob.pending + bdBulkJob.failed} still pending/failed are not in the CSV.`}</span>
          </div>
          <div className="table-wrap awb-table"><table>
            <thead><tr><th>AWB</th><th>Client</th><th>Reference</th><th>Route</th><th>Stage</th><th>Status</th><th>Location</th><th>Expected</th></tr></thead>
            <tbody>{bdBulkJob.results.slice(0, 300).map(r => (
              <tr key={r.awb}><td><b>{r.awb}</b></td><td>{r.clientName || r.client || '-'}</td>
                <td>{r.referenceNo || r.orderNo || '-'}</td>
                <td>{r.from ? r.from + ' → ' : ''}{r.to || r.destination || '-'}</td>
                <td><span className={stageClass(r.stage)}>{r.stage}</span></td>
                <td>{r.status}</td><td>{r.location || '-'}</td>
                <td>{fmtDate(r.expectedDate)}</td></tr>))}</tbody></table></div>
          {bdBulkJob.results.length > 300 && <p className="small">Showing first 300 received — download the CSV for all.</p>}
        </>)}
      </>)}
    </div>
  </>);
  if (bulkOnly) return bulkCard;
  if (!data) return <div className="skeleton skel-card"></div>;
  return (<>
    {alert && alert.state !== 'received' && (
      <div className={'awb-alert ' + alert.state} role="alert">
        <b>{alert.state === 'alert' ? '⚠ Today\'s AWB file has not come' : 'Today\'s AWB file is pending'}</b>
        <span> Cutoff {alert.cutoffHour}:00 IST · Last upload: {alert.lastUploadAt ? fmtDT(alert.lastUploadAt) : 'never'}.
        Upload today's Excel below so every order stays under watch.</span>
      </div>)}
    {alert?.state === 'received' && (
      <div className="awb-alert received"><b>✓ Today's AWB file received</b>
        <span> Last upload {fmtDT(alert.lastUploadAt)} · {rows.length} AWBs under watch.</span></div>)}

    <div className="card">
      <div className="card-head"><h2>AWB Master — upload today's file</h2>
        <button className="btn primary" disabled={busy} onClick={() => refresh('')}>{busy ? 'Working...' : '↻ Refresh all tracking'}</button></div>
      <p className="small">Manager/Admin only. Excel (.xlsx) or paste rows. The file must have these exact
        headers (exact spelling and capital letters): <b>AWB_NO</b>, <b>CLIENT_NAME</b>, <b>ORDER_NO</b>.
        Only these 3 columns are imported; any extra columns are ignored. If a header is missing or
        misspelled, the whole file is rejected and nothing is imported:
        “File format is wrong. Please upload correct file.”
        Re-uploading an AWB updates its client name / order no and keeps its status, tracking and lot.
        Duplicates are skipped, error rows are listed. Tracking auto-refreshes 7/10/13/16 IST; anomalies raise
        distinct PROACTIVE tickets to agents automatically. Nothing is ever auto-sent to customers.</p>
      <p className="small">Sample file has only the exact headers
        (<code>AWB_NO,CLIENT_NAME,ORDER_NO</code>) and no example rows, so uploading it untouched imports nothing.
        Download it, fill your rows below the headers, and upload it back — or fill the paste box with the
        sample headers and paste your rows below them.</p>
      <div className="row">
        <button className="btn" disabled={busy} onClick={downloadAwbMasterSample}>
          Download sample file ({AWB_MASTER_SAMPLE_FILENAME})</button>
        <button className="btn" disabled={busy}
          onClick={() => { setPaste(AWB_MASTER_SAMPLE_CSV);
            setNotice('Paste box filled with sample headers. Paste your rows below the headers, then Import pasted rows.'); }}>
          Fill paste box with sample headers</button>
      </div>
      <div className="row">
        <label>Excel / CSV file<input type="file" accept=".xlsx,.csv,.txt" onChange={onFile} disabled={busy} /></label>
      </div>
      <label>Or paste rows — paste must include the exact headers AWB_NO, CLIENT_NAME, ORDER_NO (from Excel/Sheets)
        <textarea placeholder={'AWB_NO\tCLIENT_NAME\tORDER_NO\n(paste your rows below the headers)'}
          value={paste} onChange={e => setPaste(e.target.value)} /></label>
      <button className="btn" disabled={busy || !paste.trim()}
        onClick={() => importPayload({ fileName: 'paste', text: paste }, 'Paste import')}>Import pasted rows</button>
      {result && <div className="summary" style={{ marginTop: 10 }}>
        <b>Last import:</b> {result.inserted} inserted · {result.duplicates} duplicates skipped
        {result.updatedExisting ? ` · ${result.updatedExisting} existing updated` : ''} · {result.errors.length} errors
        {result.errors.length > 0 && <ul className="awb-errors">{result.errors.slice(0, 30).map((e, i) =>
          <li key={i}>Row {e.row}{e.awb ? ' (' + e.awb + ')' : ''}: {e.reason}</li>)}</ul>}
      </div>}
      {data.batches.length > 0 && <div className="small"><b>Recent lots:</b>
        {data.batches.slice(0, 5).map(b => (
          <div key={b.id} className="row" style={{ alignItems: 'center' }}>
            <span>{b.fileName} · {fmtDT(b.at)} · +{b.inserted} new, {b.duplicates} dup, {b.errorCount} err</span>
            <button className="btn ghost" disabled={busy} onClick={() => removeLot(b)}>Remove lot</button>
          </div>))}
        <span>Remove a lot before next day upload so files do not merge. Lot deletion is permanent: its AWB Master rows and tickets linked only to this lot are permanently deleted (not Trash); tickets also containing another lot's AWBs are kept with this lot's AWBs removed. Conversation history is not deleted.</span>
      </div>}
    </div>


    <EveningMailsCard setNotice={setNotice} />

    <div className="card">
      <div className="card-head"><h2>Blue Dart — paste messy text</h2>
        <button className="btn" disabled={busy} onClick={runBlueDartAgent}>{busy ? 'Working...' : '▶ Run Blue Dart agent now'}</button></div>
      <p className="small">No Blue Dart Excel/MIS and no usable API, so paste the message/text you receive.
        All 11-digit Blue Dart AWBs are extracted, duplicates removed. On confirm, rows are added and the
        office-PC agent runs <b>immediately</b> (portal login, client name + status), then every hour.
        {data.bluedart ? ` Blue Dart rows: ${data.bluedart.total} · details pending: ${data.bluedart.pending}` +
          (data.bluedart.stalePending ? ` · ⚠ ${data.bluedart.stalePending} pending over 1 hour (check agent PC)` : '') +
          (data.bluedart.lastAgentUpdateAt ? ` · last agent update ${fmtDT(data.bluedart.lastAgentUpdateAt)}` : '') +
          (data.bluedart.agentSecretConfigured ? '' : ' · ⚠ BLUEDART_AGENT_SECRET not set in Vercel yet') : ''}</p>
      <label>Paste Blue Dart text (AWBs comma / space / newline separated, or full message)
        <textarea placeholder={'e.g. Today Blue Dart booked: 53710656720, 58175458390, 58175470113'}
          value={bdText} onChange={e => { setBdText(e.target.value); setBdPreview(null); }} /></label>
      <div className="row">
        <button className="btn" disabled={busy || !bdText.trim()} onClick={previewBlueDart}>Preview AWBs</button>
        <button className="btn primary" disabled={busy || !bdPreview || (bdPreview.newCount === 0 && bdPreview.existingCount === 0)}
          onClick={importBlueDart}>Confirm add + run agent now</button>
      </div>
      {bdPreview && <div className="summary" style={{ marginTop: 10 }}>
        <b>Preview:</b> {bdPreview.found} found · {bdPreview.newCount} new · {bdPreview.existingCount} already in master ·
        {' '}{bdPreview.duplicates} repeat duplicates · {bdPreview.invalidCount} ignored numbers
        {bdPreview.newAwbs.length > 0 && <><br />New: {bdPreview.newAwbs.join(', ')}</>}
        {bdPreview.existingAwbs.length > 0 && <><br />Already present: {bdPreview.existingAwbs.join(', ')}</>}
        {bdPreview.invalid.length > 0 && <><br /><span className="small">Ignored (not 11-digit): {bdPreview.invalid.join(', ')}</span></>}
      </div>}
      {bdResult && <div className="summary" style={{ marginTop: 10 }}>
        <b>Added:</b> {bdResult.inserted} new · {bdResult.existing} already present · {bdResult.duplicates} repeats skipped.
        <br />{bdResult.agentTrigger?.triggered ? '✓ Agent triggered immediately.'
          : 'Agent queued - ' + (bdResult.agentTrigger?.note || 'office-PC agent will pick up within ~2 minutes.')}
        {' '}Client name/status will appear here after the agent run; press Refresh / reopen AWB Master to see it.
      </div>}
    </div>

    <div className="card">
      <h3>Test courier APIs</h3>
      <div className="chart-sub">Manager/Admin only. AWB starting 36 tries all 3 Delhivery accounts first, 15 tries Xpressbees
        Account 1/2 first, D1/X1 AWB tries DTDC first, 9-digit LR tries Delhivery B2B LR public API first (no credential). Xpressbees B2B (Account 3, Global Tracking) is never identified
        by 91/95 prefix (phone numbers) — only by vendor/type hint, 11/15-digit length, or last-resort fallback.
        Not found on one account automatically tries the next account/courier.
        Xpressbees tracking body {"AWBNumber"} was verified live on 21 Dec 2026. DTDC uses DTDC's documented sample first
        (x-access-token username:token; body trkType/strcnno/addtnlDtl), with bounded legacy variants only as fallback.
        B2B Global Tracking auth headers are not public, so bounded variants are tried and each response is shown (sanitized).
        No secrets are shown.</div>
      <div className="row">
        <label>Test AWB (36... Delhivery, 15... Xpressbees, D1/X1... DTDC, 9-digit LR, 11/15-digit Xpressbees B2B)
          <input placeholder="3617... or 15... or D1023659017 or 323444260 or 91697698278" value={testAwb} onChange={e => setTestAwb(e.target.value)} /></label>
      </div>
      <button className="btn" disabled={busy} onClick={runDiagnostic}>{busy ? 'Testing...' : 'Run courier diagnostic'}</button>
      {diag && <div className="summary" style={{ marginTop: 10 }}>
        <b>Accounts:</b>
        <ul className="awb-errors">{diag.accounts.map(a => (
          <li key={a.id}>{a.label}: {a.partiallyConfigured ? 'partially configured' : a.configured ? 'configured' : a.duplicate ? 'same token as another Delhivery env (tried once)' : 'not configured'}
            {!a.configured && a.missingEnv?.length ? ' - missing ' + a.missingEnv.join(', ') : ''}
            {a.envName ? ' (' + a.envName + ')' : ''}</li>))}</ul>
        {diag.tokenTests.length > 0 && <><b>Xpressbees token tests:</b>
          <ul className="awb-errors">{diag.tokenTests.map((t, i) => (
            <li key={i}>{t.accountLabel}: {t.ok ? '✓ token OK (code 200)' : '✗ ' + t.message}{t.httpStatus ? ' (HTTP ' + t.httpStatus + ')' : ''}</li>))}</ul></>}
        {diag.tracking && <div className="small"><p><b>{diag.tracking.awb}</b> → {diag.tracking.outcome}
          {diag.tracking.accountLabel ? ' via ' + diag.tracking.accountLabel : ''}
          {diag.tracking.status ? ' · ' + diag.tracking.status : ''}
          {diag.tracking.location ? ' · ' + diag.tracking.location : ''}<br />{diag.tracking.note}
          {diag.tracking.attempts?.length > 0 && <><br />Tried: {diag.tracking.attempts.map(a =>
            a.accountLabel + ' (' + a.outcome + (a.error ? ': ' + a.error : '') + ')').join(' → ')}</>}</p>
          {diag.tracking.hint && <p><b>What this means:</b> {diag.tracking.hint}</p>}
          {diag.tracking.attempts?.some(a => a.details?.length) && <>
            <b>Courier responses per attempt</b> (sanitized, secrets redacted):
            <ul className="awb-errors">{diag.tracking.attempts.flatMap(a =>
              (a.details || []).map((d, i) => (
                <li key={a.accountLabel + i}>{a.accountLabel} · {d.endpoint} {d.body}{d.auth ? ' · ' + d.auth : ''} → {d.outcome}
                  {d.httpStatus ? ' · HTTP ' + d.httpStatus : ''}
                  {d.code != null ? ' · code ' + d.code : ''}
                  {d.message ? ' · ' + d.message : ''}
                  {d.snippet ? <><br /><code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{d.snippet}</code></> : null}
                </li>)))}</ul></>}
        </div>}
        <p className="small">{diag.note}</p>
      </div>}
    </div>

    <div className="card chart-card">
      <h3>Shipment stages</h3><div className="chart-sub">Every uploaded order, divided by live tracking stage. Click a stage to filter.</div>
      <div className="stage-grid">{STAGES.map((s, i) => (
        <button key={s} className={'stage-card' + (fStage === s ? ' active' : '')} onClick={() => setFStage(fStage === s ? 'All' : s)}>
          <span className="stage-n">{data.stageCounts[s] || 0}</span>
          <span className={stageClass(s)}>{s}</span>
          <span className="bar-track"><span className="bar-fill" style={{ width: ((data.stageCounts[s] || 0) / maxStage * 100) + '%', transitionDelay: (i * 50) + 'ms' }} /></span>
        </button>))}</div>
    </div>

    <div className="analytics two">
      <div className="card">
        <h3>Proactive tickets — Unsolved ({data.proactive.unsolvedCount})</h3>
        <div className="chart-sub">Auto-raised by AWB Watch, agents are working these</div>
        {data.proactive.unsolved.length === 0 && <p className="small">None. No anomalies open.</p>}
        {data.proactive.unsolved.map(t => (
          <p className="small" key={t.id}><span className="badge proactive-badge">PROACTIVE</span> <b>{t.awb}</b> · {t.anomalyType} ·
            {t.category} · {t.assignee} · {t.status} · since {fmtDT(t.createdAt)}</p>))}
      </div>
      <div className="card">
        <h3>Proactive tickets — Resolved ({data.proactive.resolvedCount})</h3>
        <div className="chart-sub">Closed/sent by agents, outcome visible to manager</div>
        {data.proactive.resolved.length === 0 && <p className="small">None resolved yet.</p>}
        {data.proactive.resolved.slice(0, 20).map(t => (
          <p className="small" key={t.id}><span className="badge done">Resolved</span> <b>{t.awb}</b> · {t.anomalyType} ·
            {t.category} · by {t.completedBy || t.assignee} · {fmtDT(t.closedAt)}</p>))}
      </div>
    </div>

    <div className="card">
      <h2>All AWBs <span className="small">({visible.length} of {rows.length})</span></h2>
      <div className="row awb-filters">
        <label>Search<input placeholder="AWB / client / order / phone" value={q} onChange={e => setQ(e.target.value)} /></label>
        <label>Stage<select value={fStage} onChange={e => setFStage(e.target.value)}><option>All</option>{STAGES.map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Vendor<select value={fVendor} onChange={e => setFVendor(e.target.value)}><option>All</option>{vendors.map(v => <option key={v}>{v}</option>)}</select></label>
        <label>Type<select value={fType} onChange={e => setFType(e.target.value)}><option>All</option>{['C2C','B2B','B2C'].map(v => <option key={v}>{v}</option>)}</select></label>
        <label>Client<select value={fClient} onChange={e => setFClient(e.target.value)}><option>All</option>{clients.map(v => <option key={v}>{v}</option>)}</select></label>
        <label>Booking date<input type="date" value={fDate} onChange={e => setFDate(e.target.value)} /></label>
      </div>
      <div className="row">
        <button className="btn primary" onClick={() => downloadCsv(visible, 'awb-status-clientwise')}>
          Download status CSV ({visible.length})</button>
        <span className="small">Client-wise sorted. Select one Client above to download only that client, or All for every client.</span>
      </div>
      <div className="table-wrap awb-table"><table>
        <thead><tr><th>AWB</th><th>Client Name / Reference</th><th>Vendor · Type</th><th>Booked</th><th>Destination</th>
          <th>COD / Value</th><th>Stage</th><th>Last scan</th><th>Expected</th><th>Ticket</th><th></th></tr></thead>
        <tbody>{visible.slice(0, 300).map(r => (
          <tr key={r.id} className="awb-row" onClick={() => setDetail(detail?.id === r.id ? null : r)}>
            <td><b>{r.awb}</b>{r.trackingDemo && <><br /><span className="small">demo tracking</span></>}</td>
            <td>{r.clientName || r.client || (r.detailsPending ? '⏳ details pending' : '-')}<br /><span className="small">{r.referenceNo || r.orderNo || ''}</span></td>
            <td>{r.trackingCourier || r.vendor || '-'}<br /><span className="small">{r.trackingAccount || r.serviceType}</span></td>
            <td>{fmtDate(r.bookingDate)}</td>
            <td>{r.from ? r.from + ' → ' : ''}{r.to || r.destination || '-'}{r.destinationPincode ? ' ' + r.destinationPincode : ''}</td>
            <td>{money(r.codAmount)} / {money(r.value)}</td>
            <td><span className={stageClass(r.stage)}>{r.stage}</span><br /><span className="small">{r.status || 'not tracked yet'}</span></td>
            <td>{fmtDT(r.lastScanAt)}<br /><span className="small">{r.location || ''}</span></td>
            <td>{fmtDate(r.expectedDate)}</td>
            <td>{r.ticketState === 'unsolved' ? <span className="badge proactive-badge">Unsolved · {r.ticketAnomaly}</span>
              : r.ticketState === 'resolved' ? <span className="badge done">Resolved</span> : <span className="small">-</span>}</td>
            <td><button className="btn ghost" disabled={busy} onClick={(e) => { e.stopPropagation(); refresh(r.awb); }}>↻</button></td>
          </tr>))}</tbody></table></div>
      {visible.length > 300 && <p className="small">Showing first 300 — use search/filters to narrow.</p>}
      {visible.length === 0 && <p className="small">No AWBs match. Upload today's file above.</p>}
    </div>

    {detail && <div className="card detail">
      <div className="card-head"><h2>{detail.awb} — {detail.clientName || detail.client || (detail.detailsPending ? 'Blue Dart details pending' : 'Client unknown')}</h2>
        <button className="chip" onClick={() => setDetail(null)}>Close</button></div>
      <span className={stageClass(detail.stage)}>{detail.stage}</span>
      <span className="badge">{detail.trackingCourier || detail.vendor} · {detail.trackingAccount || detail.serviceType}</span>
      {detail.ticketState !== 'none' && <span className="badge proactive-badge">PROACTIVE ticket {detail.ticketId} · {detail.ticketAnomaly} · {detail.ticketState} · {detail.ticketAssignee}</span>}
      <div className="pickup-grid">
        {[['Client Name', detail.clientName], ['Reference No', detail.referenceNo], ['From', detail.from], ['To', detail.to],
          ['Blue Dart service', detail.bdService], ['Product type', detail.productType], ['Weight', detail.weight],
          ['Details pending', detail.detailsPending ? 'Yes - agent queued' : ''], ['Order no', detail.orderNo], ['Consignee', detail.consignee], ['Phone', detail.phone], ['Email', detail.email],
          ['Destination', (detail.destination || '') + ' ' + (detail.destinationPincode || '')],
          ['Booking date', fmtDate(detail.bookingDate)], ['COD', money(detail.codAmount)], ['Value', money(detail.value)],
          ['Status', detail.status || 'not tracked yet'], ['Location', detail.location],
          ['Last scan', fmtDT(detail.lastScanAt)], ['Expected delivery', fmtDate(detail.expectedDate)],
          ['Last checked', fmtDT(detail.lastCheckedAt)], ['Uploaded by', detail.uploadedBy],
          ['Answered by', detail.trackingAccount], ['Tracking source', detail.trackingSource],
          ['Tracking outcome', detail.trackingOutcome],
          ['Ticket resolved', detail.ticketResolvedAt ? fmtDT(detail.ticketResolvedAt) + ' by ' + detail.ticketResolvedBy : ''],
        ].filter(([, v]) => v && v !== '-').map(([k, v]) => <div key={k}><span className="small">{k}</span><br /><b>{v}</b></div>)}
      </div>
      {detail.trackingNote && <p className="small">{detail.trackingNote}</p>}
      <b>Tracking history</b>
      {(detail.history || []).length === 0 && <p className="small">No status changes recorded yet. Press refresh.</p>}
      {[...(detail.history || [])].reverse().map((h, i) => (
        <p className="small" key={i}>{fmtDT(h.scanTime || h.at)} · <b>{h.status}</b>{h.location ? ' · ' + h.location : ''}</p>))}
      <button className="btn" disabled={busy} onClick={() => refresh(detail.awb)}>↻ Refresh this AWB</button>
    </div>}
  </>);
}
