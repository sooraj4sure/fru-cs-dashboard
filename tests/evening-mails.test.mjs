// Evening mails unit tests. Run: node --test tests/evening-mails.test.mjs
// No DB, no SMTP: sender/recorder are injected fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEveningSettings, buildEveningPlan, previewFromPlan,
  buildClientMail, buildCourierMail, executeEveningPlan, mailRunKey,
  courierIssues, escapeHtml, parseEmails,
} from '../lib/evening-mails-core.js';
import { parseImportRows } from '../lib/awb-core.js';

// 2026-12-29 17:00 IST
const NOW = new Date('2026-12-29T17:00:00+05:30').getTime();
const rows = [
  { awb: '36170000000001', client: 'Acme <script>alert(1)</script>', vendor: 'Delhivery',
    trackingCourier: 'Delhivery', trackingAccount: 'C2C', orderNo: 'ORD1', destination: 'Pune',
    stage: 'In Transit', status: 'In Transit', location: 'Mumbai Hub',
    lastScanAt: '2026-12-29T10:00:00+05:30', lastCheckedAt: '2026-12-29T16:00:00+05:30',
    expectedDate: '2026-12-30', bookingDate: '2026-12-27', email: 'consignee@example.com' },
  { awb: '36170000000002', client: 'Acme <script>alert(1)</script>', vendor: 'Delhivery',
    trackingCourier: 'Delhivery', trackingAccount: 'C2C', orderNo: 'ORD2', destination: 'Goa',
    stage: 'Delayed', status: 'In Transit', location: 'Hub',
    lastScanAt: '2026-12-26T10:00:00+05:30', lastCheckedAt: '2026-12-29T16:00:00+05:30',
    expectedDate: '2026-12-27', bookingDate: '2026-12-24' },
  { awb: '15400000000003', client: 'Beta Traders', vendor: 'Xpressbees',
    trackingCourier: 'Xpressbees', trackingAccount: 'Account 1', destination: 'Jaipur',
    stage: 'Delivered', status: 'Delivered', lastScanAt: '2026-12-29T12:00:00+05:30',
    lastCheckedAt: '2026-12-29T16:00:00+05:30', expectedDate: '2026-12-29', bookingDate: '2026-12-26',
    clientEmail: 'beta@client.example' },
  { awb: '15400000000004', client: 'Beta Traders', vendor: 'Xpressbees',
    trackingCourier: 'Xpressbees', trackingAccount: 'Account 1', destination: 'Surat',
    stage: 'Delivered', status: 'Delivered', lastScanAt: '2026-12-20T12:00:00+05:30',
    lastCheckedAt: '2026-12-29T16:00:00+05:30', expectedDate: '2026-12-21', bookingDate: '2026-12-18' },
  { awb: 'D10000000005', client: 'Gamma', vendor: 'DTDC', trackingCourier: 'DTDC',
    destination: 'Kochi', stage: 'NDR', status: 'Undelivered - customer not available',
    lastScanAt: '2026-12-29T09:00:00+05:30', lastCheckedAt: '2026-12-29T16:00:00+05:30',
    expectedDate: '2026-12-29', bookingDate: '2026-12-27' },
  { awb: '36170000000006', client: 'Gamma', vendor: 'Delhivery', destination: 'Indore',
    stage: 'Unknown', status: '', trackingOutcome: 'not_found',
    lastCheckedAt: '2026-12-29T16:00:00+05:30', bookingDate: '2026-12-28' },
];
const settings = {
  enabled: false, testEmail: 'millie@test.example', cc: 'ops@fru.example',
  clientContacts: { 'Acme <script>alert(1)</script>': { email: 'acme@client.example, bad-email', enabled: true } },
  courierContacts: { Delhivery: { email: 'delhivery@courier.example', enabled: true } },
};

test('settings normalization: defaults OFF, invalid emails dropped', () => {
  const s = normalizeEveningSettings(settings);
  assert.equal(s.enabled, false);
  assert.equal(s.clientContacts['acme script alert 1 script'].email, 'acme@client.example');
  assert.deepEqual(parseEmails('a@b.co, nope, c@d.co').valid, ['a@b.co', 'c@d.co']);
  assert.equal(normalizeEveningSettings(null).enabled, false);
});

test('client grouping: active + delivered today only, consignee email never used', () => {
  const plan = buildEveningPlan(rows, settings, NOW);
  assert.equal(plan.dateIst, '2026-12-29');
  const acme = plan.clientGroups.find(g => g.name.startsWith('Acme'));
  assert.equal(acme.awbCount, 2);
  assert.equal(acme.email, 'acme@client.example'); // not consignee@example.com
  const beta = plan.clientGroups.find(g => g.name === 'Beta Traders');
  assert.equal(beta.awbCount, 1); // delivered today in, old delivered out
  assert.equal(beta.email, 'beta@client.example'); // explicit clientEmail column
  assert.equal(beta.emailSource, 'clientEmail column');
  assert.deepEqual(plan.missingClients, ['Gamma']);
});

test('courier grouping: anomalies only, partner contact covers accounts', () => {
  const plan = buildEveningPlan(rows, settings, NOW);
  const del = plan.courierGroups.find(g => g.partner === 'Delhivery');
  assert.equal(del.awbCount, 1); // delayed only; not_found row has no account, separate Delhivery group
  assert.equal(plan.courierGroups.filter(g => g.partner === 'Delhivery').length, 2);
  assert.equal(del.email, 'delhivery@courier.example');
  const dtdc = plan.courierGroups.find(g => g.partner === 'DTDC');
  assert.equal(dtdc.awbCount, 1);
  assert.equal(dtdc.missing, true);
  assert.ok(!plan.courierGroups.some(g => g.partner === 'Xpressbees'));
  assert.deepEqual(courierIssues(rows[0], NOW), []);
});

test('HTML escaping in client + courier mails', () => {
  const plan = buildEveningPlan(rows, settings, NOW);
  const acme = plan.clientGroups.find(g => g.name.startsWith('Acme'));
  const mail = buildClientMail(acme, { dateIst: plan.dateIst, now: NOW });
  assert.ok(mail.html.includes('&lt;script&gt;'));
  assert.ok(!mail.html.includes('<script>alert'));
  assert.ok(mail.html.includes('36170000000001'));
  assert.ok(mail.text.includes('36170000000002'));
  const del = plan.courierGroups.find(g => g.partner === 'Delhivery');
  const chase = buildCourierMail(del, { dateIst: plan.dateIst, now: NOW });
  assert.match(chase.html, /reason for the delay/);
  assert.match(chase.text, /corrective action/);
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});

test('preview: counts, missing contacts, stale warning, subjects', () => {
  const staleRows = [...rows, { awb: '36170000000007', client: 'Gamma', vendor: 'Delhivery',
    stage: 'In Transit', status: 'In Transit', lastCheckedAt: '2026-12-27T10:00:00+05:30',
    lastScanAt: '2026-12-29T10:00:00+05:30', bookingDate: '2026-12-28' }];
  const preview = previewFromPlan(buildEveningPlan(staleRows, settings, NOW));
  assert.equal(preview.totals.clientMails, 3);
  assert.deepEqual(preview.missingCouriers, ['DTDC']);
  assert.equal(preview.stale.count, 1);
  assert.ok(preview.warnings.some(w => w.includes('26 hours')));
  assert.ok(preview.clientGroups[0].subject.includes('MIS'));
});

test('execute: live blocked when OFF; test redirects all to test email', async () => {
  const plan = buildEveningPlan(rows, settings, NOW);
  const sent = [];
  const sendOne = async (m) => { sent.push(m); };
  const blocked = await executeEveningPlan(plan, { mode: 'live', now: NOW, sendOne });
  assert.equal(blocked.blocked, true);
  assert.equal(sent.length, 0);

  const runs = [];
  const test1 = await executeEveningPlan(plan, {
    mode: 'test', now: NOW, sendOne,
    findRun: async (key) => runs.find(r => r.key === key) || null,
    recordRun: async (run) => { runs.push(run); },
  });
  assert.equal(test1.sent.length, 6); // 3 clients + 3 courier groups, even missing-contact groups in test
  assert.ok(sent.every(m => m.to === 'millie@test.example' && !m.cc));
  assert.ok(sent.every(m => m.subject.startsWith('[TEST]')));
  assert.ok(sent.some(m => m.text.includes('intended recipient: acme@client.example')));

  // Duplicate guard: same IST date + type + group + recipient.
  const again = await executeEveningPlan(plan, {
    mode: 'test', now: NOW, sendOne,
    findRun: async (key) => runs.find(r => r.key === key) || null,
    recordRun: async (run) => { runs.push(run); },
  });
  assert.equal(again.sent.length, 0);
  assert.equal(again.duplicates.length, 6);
  assert.equal(mailRunKey({ dateIst: '2026-12-29', type: 'client', groupKey: 'acme', recipient: 'A@B.co' }),
    '2026-12-29|client|acme|a b co');
});

test('execute: manual live skips missing contacts, applies CC, records failures', async () => {
  const plan = buildEveningPlan(rows, settings, NOW);
  const sent = [];
  const result = await executeEveningPlan(plan, {
    mode: 'live', forceLive: true, now: NOW,
    sendOne: async (m) => { if (m.to.includes('beta')) throw new Error('SMTP boom'); sent.push(m); },
    findRun: async () => null, recordRun: async () => {},
  });
  assert.equal(result.sent.length, 3); // Acme client + 2 Delhivery courier groups
  assert.equal(result.failed.length, 1); // Beta
  assert.ok(result.skipped.some(s => s.name === 'Gamma'));
  assert.ok(result.skipped.some(s => s.name === 'DTDC'));
  assert.ok(sent.every(m => m.cc === 'ops@fru.example'));
});

test('import: clientEmail column mapped separately from consignee email', () => {
  const { records, errors } = parseImportRows([
    ['AWB_NO', 'Merchant_Name', 'Vendor_Name', 'Email', 'Client_Email'],
    ['36170000000009', 'Acme', 'Delhivery', 'consignee@example.com', 'acme@client.example'],
  ]);
  assert.equal(errors.length, 0);
  assert.equal(records[0].email, 'consignee@example.com');
  assert.equal(records[0].clientEmail, 'acme@client.example');
});
