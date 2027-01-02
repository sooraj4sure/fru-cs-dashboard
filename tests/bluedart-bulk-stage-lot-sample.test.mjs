// Parts B-E: Blue Dart Bulk Tracking, Unknown-stage correction,
// permanent lot deletion, AWB Master sample file.
// Run: node --test tests/bluedart-bulk-stage-lot-sample.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { fileURLToPath } from 'url';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-bulk-stage-lot-'));
delete process.env.MONGODB_URI;
delete process.env.BLUEDART_AGENT_WEBHOOK;
delete process.env.BLUEDART_AGENT_SECRET;

import { deriveStage, correctedStage, detectAnomalies,
  parseAwbMasterImportRows, parseDelimited } from '../lib/awb-core.js';
import { AWB_MASTER_SAMPLE_CSV, AWB_MASTER_SAMPLE_FILENAME } from '../lib/constants.js';
import { buildEveningPlan, courierIssues } from '../lib/evening-mails-core.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const mgr = { id: 'u-mgr', name: 'Mgr', email: 'mgr@fru.local', role: 'manager' };

// ---------- C: stage derivation ----------
test('C deriveStage: NDR equivalents, exception/delay, broad stages', () => {
  const cases = [
    ['Office Closed', 'NDR'], ['Unable To Deliver', 'NDR'],
    ['Undelivered - Office Closed', 'NDR'],
    ['Consignee unavailable', 'NDR'], ['Customer not available', 'NDR'],
    ['Delivery attempt failed', 'NDR'], ['Premises Closed', 'NDR'],
    ['Network Issues', 'Exception'], ['Network Issue', 'Exception'],
    ['Shipment Exception', 'Exception'], ['On Hold', 'Exception'],
    ['Delayed due to Network Issues', 'Exception'], // network issue wins
    ['Delayed in transit', 'Delayed'], ['Delivery delayed', 'Delayed'],
    ['Delivered', 'Delivered'], ['Shipment Delivered Successfully', 'Delivered'],
    ['DLVD', 'Delivered'], ['RTO Delivered', 'RTO'],
    ['Return to Origin Initiated', 'RTO'], ['RTO In Transit', 'RTO'],
    ['Out For Delivery', 'Out for Delivery'], ['OFD', 'Out for Delivery'],
    ['Picked Up', 'In Transit'], ['Shipment Picked', 'In Transit'],
    ['Reached at Hub', 'In Transit'], ['Departed from Facility', 'In Transit'],
    ['Arrived at Destination', 'In Transit'], ['In-Transit', 'In Transit'],
    ['Booked', 'Booked'], ['Pickup Awaited', 'Booked'],
    // Any other fetched non-empty status: In Transit, never Unknown.
    ['Customs Cleared', 'In Transit'], ['Linehaul Movement', 'In Transit'],
    ['Something Brand New', 'In Transit'], ['Pending', 'In Transit'],
    // Unknown only when there is no status.
    ['', 'Unknown'], ['   ', 'Unknown'], ['Not Found', 'Unknown'],
  ];
  for (const [status, stage] of cases) {
    assert.equal(deriveStage({ status }), stage, status);
  }
  // Instruction carries the failure reason.
  assert.equal(deriveStage({ status: 'Undelivered', instruction: 'Office Closed' }), 'NDR');
  assert.equal(deriveStage({ status: 'In Transit', instruction: 'Network Issues' }), 'Exception');
  // Passed expected date still means Delayed for moving parcels.
  assert.equal(deriveStage({ status: 'In Transit', expectedDate: '2020-01-01' }), 'Delayed');
  assert.equal(deriveStage({ status: 'Delivered', expectedDate: '2020-01-01' }), 'Delivered');
});

test('C correctedStage + anomaly preserved for stored Unknown', () => {
  assert.equal(correctedStage({ stage: 'Unknown', status: 'Office Closed' }), 'NDR');
  assert.equal(correctedStage({ stage: 'Unknown', status: 'Network Issues' }), 'Exception');
  assert.equal(correctedStage({ stage: 'Unknown', status: 'Linehaul' }), 'In Transit');
  assert.equal(correctedStage({ stage: 'Unknown', status: '' }), 'Unknown');
  assert.equal(correctedStage({ stage: 'Delayed', status: 'In Transit' }), 'Delayed');
  assert.deepEqual(detectAnomalies({ stage: 'Unknown', status: 'Office Closed' }), ['ndr']);
  assert.deepEqual(detectAnomalies({ stage: 'Unknown', status: 'Network Issues' }), ['exception']);
  // Evening courier issues see the corrected stage too.
  const issues = courierIssues({ awb: '58170000001', stage: 'Unknown',
    status: 'Office Closed', lastScanAt: new Date().toISOString() });
  assert.deepEqual(issues.map(i => i.type), ['ndr']);
  const plan = buildEveningPlan([
    { awb: '58170000002', client: 'Acme', vendor: 'Blue Dart', trackingCourier: 'Blue Dart',
      stage: 'Unknown', status: 'Network Issues', lastCheckedAt: new Date().toISOString() },
  ], {}, Date.now(), { tickets: [] });
  assert.equal(plan.courierGroups[0].rows[0].stage, 'Unknown'); // row untouched
  assert.deepEqual(plan.courierGroups[0].issueCounts, { Exception: 1 });
});

// ---------- E: sample file ----------
test('E sample: exact headers only, no fake rows, imports nothing', () => {
  assert.equal(AWB_MASTER_SAMPLE_FILENAME, 'fru-awb-master-sample.csv');
  assert.equal(AWB_MASTER_SAMPLE_CSV, 'AWB_NO,CLIENT_NAME,ORDER_NO\n');
  const parsed = parseAwbMasterImportRows(parseDelimited(AWB_MASTER_SAMPLE_CSV));
  assert.equal(parsed.formatError, '');
  assert.deepEqual(parsed.records, []);
  assert.deepEqual(parsed.errors, []);
  const ui = read('app/awb-master.js');
  assert.match(ui, /Download sample file/);
  assert.match(ui, /AWB_MASTER_SAMPLE_FILENAME/);
  assert.match(ui, /Fill paste box with sample headers/);
  assert.match(ui, /accept="\.xlsx,\.csv,\.txt"/);
});

// ---------- B: Blue Dart bulk job ----------
test('B bulk: dedupe/invalid, pending contract, results only real status, no Master/tickets', async () => {
  const { insert, list, get } = await import('../lib/db.js');
  const awb = await import('../lib/awb.js');
  // Existing Master row, not due (recently checked, client present).
  await insert('awb_master', { id: 'awb-58170000011', awb: '58170000011',
    client: 'Master Client', clientName: 'Master Client', vendor: 'Blue Dart',
    serviceType: 'C2C', status: 'In Transit', stage: 'In Transit',
    detailsPending: false, lastCheckedAt: new Date().toISOString(),
    history: [], createdAt: new Date().toISOString() });

  const created = await awb.createBlueDartBulkJob(
    'today: 58170000011, 58170000012, 58170000012 again, phone 9876543210, order 123456789012',
    { user: mgr });
  assert.equal(created.job.total, 2);
  assert.equal(created.job.duplicates, 1);
  assert.equal(created.job.invalidCount, 2); // 10-digit + 12-digit
  assert.equal(created.job.queued, 2);
  assert.equal(created.job.checking, 0);
  assert.equal(created.job.received, 0);
  assert.deepEqual(created.job.results, []); // no table rows / placeholders
  assert.equal(created.agentTrigger.configured, false); // queued poll fallback
  const jobId = created.job.id;

  // Pending contract: bulk AWBs included, marked checking on serve.
  const pending = await awb.blueDartPendingForAgent();
  const bulkPending = pending.pending.filter(p => p.bulk);
  assert.deepEqual(bulkPending.map(p => p.awb).sort(), ['58170000011', '58170000012']);
  assert.equal(pending.bulkPendingCount, 2);
  let job = (await awb.getBlueDartBulkJob(jobId)).job;
  assert.equal(job.checking, 2);
  assert.equal(job.queued, 0);
  assert.deepEqual(job.results, []);

  // Update: bulk-only AWB with NDR status -> job result only.
  // Existing Master AWB with Office Closed -> Master status updated,
  // stage NDR, but NO proactive ticket from bulk.
  const upd = await awb.applyBlueDartUpdates([
    { awb: '58170000012', clientName: 'Bulk Client', referenceNo: 'REF-12',
      service: 'Apex', pickupDate: '30 Dec 2026', from: 'Delhi', to: 'Pune',
      productType: 'Dox', weight: '1kg', status: 'Unable To Deliver',
      location: 'Pune', expectedDate: '02 Jan 2027' },
    { awb: '58170000011', clientName: 'Portal Name', status: 'Office Closed', location: 'Mumbai' },
  ]);
  assert.equal(upd.bulkResults, 2);
  assert.equal(upd.created, 0); // no new Master row for bulk-only AWB
  assert.equal(upd.ticketsCreated, 0);
  assert.equal(upd.bulkSuppressedTickets, 2);
  assert.equal(await get('awb_master', 'awb-58170000012'), null);
  const master = await get('awb_master', 'awb-58170000011');
  assert.equal(master.status, 'Office Closed');
  assert.equal(master.stage, 'NDR');
  assert.equal(master.clientName, 'Master Client'); // file client kept
  assert.equal((await list('tickets')).filter(x => ['58170000011','58170000012'].includes(x.awb) || x.proactive).length, 0);

  job = (await awb.getBlueDartBulkJob(jobId)).job;
  assert.equal(job.complete, true);
  assert.equal(job.received, 2);
  assert.equal(job.pending, 0);
  const byAwb = Object.fromEntries(job.results.map(r => [r.awb, r]));
  assert.equal(byAwb['58170000012'].stage, 'NDR');
  assert.equal(byAwb['58170000012'].clientName, 'Bulk Client');
  assert.equal(byAwb['58170000012'].referenceNo, 'REF-12');
  assert.equal(byAwb['58170000012'].bookingDate, '2026-12-30');
  assert.equal(byAwb['58170000012'].expectedDate, '2027-01-02');
  assert.equal(byAwb['58170000011'].clientName, 'Master Client');

  // Clear/remove job.
  assert.equal((await awb.clearBlueDartBulkJob(jobId, { user: mgr })).cleared, 1);
  assert.match((await awb.getBlueDartBulkJob(jobId)).error, /not found/);
});

test('B bulk: error/not-found + no-status stay pending/failed, retry requeues, no fabricate', async () => {
  const { list } = await import('../lib/db.js');
  const awb = await import('../lib/awb.js');
  const created = await awb.createBlueDartBulkJob('58170000021 58170000022 58170000023', { user: mgr });
  const jobId = created.job.id;
  await awb.blueDartPendingForAgent();
  const upd = await awb.applyBlueDartUpdates([
    { awb: '58170000021', notFound: true },
    { awb: '58170000022', clientName: 'No Status Yet' }, // no status
    { awb: '58170000023', status: 'Network Issues', location: 'Hub' },
  ]);
  assert.equal(upd.bulkErrors, 1);
  assert.equal(upd.bulkResults, 1);
  let job = (await awb.getBlueDartBulkJob(jobId)).job;
  assert.equal(job.received, 1);
  assert.equal(job.failed, 1);
  assert.equal(job.pending, 1); // no-status AWB still waiting
  assert.equal(job.results[0].stage, 'Exception');
  assert.ok(!job.results.some(r => r.stage === 'Unknown'));
  assert.equal((await list('awb_master')).filter(r => r.awb.startsWith('5817000002')).length, 0);
  assert.equal((await list('tickets')).filter(x => ['58170000011','58170000012'].includes(x.awb) || x.proactive).length, 0);

  // Failed AWB is not re-served until retry; no-status AWB is re-served.
  let pending = await awb.blueDartPendingForAgent();
  assert.deepEqual(pending.pending.filter(p => p.bulk).map(p => p.awb), ['58170000022']);
  const retry = await awb.retryBlueDartBulkJob(jobId, { user: mgr });
  assert.equal(retry.requeued, 1);
  assert.equal(retry.job.failed, 0);
  assert.equal(retry.job.pending, 2);
  pending = await awb.blueDartPendingForAgent();
  assert.deepEqual(pending.pending.filter(p => p.bulk).map(p => p.awb).sort(),
    ['58170000021', '58170000022']);
  await awb.clearBlueDartBulkJob(jobId, { user: mgr });
});

test('B bulk: existing Master row due for agent work still gets no ticket from bulk', async () => {
  const { insert, list, get } = await import('../lib/db.js');
  const awb = await import('../lib/awb.js');
  await insert('awb_master', { id: 'awb-58170000025', awb: '58170000025',
    client: '', clientName: '', vendor: 'Blue Dart', serviceType: 'C2C',
    status: '', stage: 'Unknown', detailsPending: true, history: [],
    createdAt: new Date().toISOString() });
  const created = await awb.createBlueDartBulkJob('58170000025', { user: mgr });
  const upd = await awb.applyBlueDartUpdates([
    { awb: '58170000025', clientName: 'Due Client', status: 'Office Closed' }]);
  assert.equal(upd.ticketsCreated, 0);
  assert.equal(upd.bulkSuppressedTickets, 1);
  const row = await get('awb_master', 'awb-58170000025');
  assert.equal(row.status, 'Office Closed');
  assert.equal(row.stage, 'NDR');
  assert.equal(row.clientName, 'Due Client');
  assert.equal((await list('tickets')).filter(x => x.awb === '58170000025').length, 0);
  await awb.clearBlueDartBulkJob(created.job.id, { user: mgr });
});

test('B bulk: webhook trigger payload includes bulk AWBs in pending', async () => {
  const awb = await import('../lib/awb.js');
  const created = await awb.createBlueDartBulkJob('58170000031', { user: mgr, trigger: false });
  let payload = null;
  process.env.BLUEDART_AGENT_WEBHOOK = 'https://example.invalid/hook';
  try {
    const trig = await awb.triggerBlueDartAgent('bulk-tracking', async (url, opts) => {
      payload = JSON.parse(opts.body);
      return { ok: true, status: 200 };
    });
    assert.equal(trig.triggered, true);
    assert.ok(trig.bulkCount >= 1);
  } finally { delete process.env.BLUEDART_AGENT_WEBHOOK; }
  assert.ok(payload.pendingAwbs.includes('58170000031'));
  assert.ok(payload.bulkAwbs.includes('58170000031'));
  assert.equal(payload.callback.pending, '/api/agent/bluedart/pending');
  assert.equal(payload.callback.update, '/api/agent/bluedart/update');
  await awb.clearBlueDartBulkJob(created.job.id, { user: mgr });
});

test('B UI: separate card, progress counts, no table before results, retry/keep waiting, CSV', () => {
  const ui = read('app/awb-master.js');
  assert.match(ui, /Blue Dart Bulk Tracking/);
  assert.match(ui, /received\} received · \{bdBulkJob\.checking\} checking · \{bdBulkJob\.queued\} queued/);
  assert.match(ui, /role="progressbar"/);
  assert.match(ui, /bdBulkJob\.results\.length > 0/); // table only after real statuses
  assert.match(ui, /never as Unknown rows/);
  assert.match(ui, /Keep waiting/);
  assert.match(ui, /agent may be offline or busy/);
  assert.match(ui, /bluedart-bulk-partial/);
  assert.match(ui, /bluedart-bulk-complete/);
  assert.match(ui, /Remove \/ clear job/);
  assert.match(ui, /setInterval/); // poll job
  const route = read('app/api/awb-master/bluedart-bulk/route.js');
  assert.match(route, /isAwbManager/);
});

// ---------- D: permanent lot deletion ----------
test('D lot: permanent delete solely-lot tickets any status, multi kept+stripped, history/mail kept', async () => {
  const { insert, list, get } = await import('../lib/db.js');
  const awb = await import('../lib/awb.js');
  const ticket = (id, extra = {}) => ({ id, channel: 'Email', client: 'C',
    awb: 'AWB pending', awbs: [], queueSection: 'main', category: 'General Support',
    status: 'Waiting', messages: [], conversationLog: [], history: [], notes: [],
    deletedAt: '', ignoredAt: '', createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z', ...extra });

  await insert('awb_uploads', { id: 'lotD', fileName: 'lotD.xlsx',
    at: '2026-12-30T00:00:00.000Z', inserted: 2, duplicates: 0, errorCount: 0,
    awbs: ['36170000000031', '36170000000032'] });
  await insert('awb_master', { id: 'awb-36170000000031', awb: '36170000000031',
    batchId: 'lotD', client: 'Acme', clientName: 'Acme', vendor: 'Delhivery',
    status: 'In Transit', stage: 'In Transit' });
  await insert('awb_master', { id: 'awb-36170000000032', awb: '36170000000032',
    batchId: 'lotD', client: 'Acme', clientName: 'Acme', vendor: 'Delhivery',
    status: 'In Transit', stage: 'In Transit' });
  await insert('awb_master', { id: 'awb-15400000000039', awb: '15400000000039',
    batchId: 'other-lot', client: 'Acme', clientName: 'Acme', vendor: 'Xpressbees',
    status: 'In Transit', stage: 'In Transit' });

  await insert('tickets', ticket('D-customer', { awb: '36170000000031',
    awbs: ['36170000000031'], clientTag: 'Acme' }));
  await insert('tickets', ticket('D-sent', { awb: '36170000000031', status: 'Sent' }));
  await insert('tickets', ticket('D-closed', { awb: '36170000000032', status: 'Closed' }));
  await insert('tickets', ticket('D-trash', { awb: '36170000000032',
    deletedAt: '2026-12-31T00:00:00.000Z' }));
  await insert('tickets', ticket('D-proactive', { awb: '36170000000031',
    awbs: ['36170000000031'], proactive: true, proactiveAwb: '36170000000031',
    source: 'AWB Watch', channel: 'AWB Watch', queueSection: 'proactive',
    anomalyType: 'ndr' }));
  await insert('tickets', ticket('D-multi', { awb: '36170000000031',
    awbs: ['36170000000031', '15400000000039'], queueSection: 'multi-awb',
    clientTag: 'Acme', tags: ['MULTI-AWB'],
    messages: [{ from: 'customer', text: 'both parcels', at: '2026-12-30T01:00:00.000Z',
      awb: '36170000000031', awbs: ['36170000000031', '15400000000039'] }],
    conversationLog: [{ from: 'customer', text: 'both parcels', at: '2026-12-30T01:00:00.000Z',
      awbs: ['36170000000031', '15400000000039'] }] }));
  await insert('tickets', ticket('D-noawb', { queueSection: 'no-awb', status: 'Waiting for AWB' }));
  await insert('whatsapp_conversations', { id: '919000000001', phone: '919000000001',
    name: 'Acme Person', clientTags: ['Acme'], awbs: ['36170000000031'],
    messages: [{ id: 'm1', direction: 'in', text: 'where is 36170000000031' }] });
  await insert('whatsapp_days', { id: '919000000001_2026-12-30', phone: '919000000001',
    dateIst: '2026-12-30', ticketIds: ['D-customer', 'D-multi'] });
  await insert('mail_runs', { id: 'run-D', key: 'k-D', at: '2026-12-30T17:00:00.000Z',
    type: 'client', groupName: 'Acme', awbCount: 2, status: 'sent' });

  const pv = await awb.previewRemoveAwbLot('lotD');
  assert.equal(pv.rowsToRemove, 2);
  assert.equal(pv.ticketsToDelete, 5);
  assert.equal(pv.customerTicketsToDelete, 4);
  assert.equal(pv.proactiveTicketsToDelete, 1);
  assert.equal(pv.ticketsKeptMultiLot, 1);
  assert.equal(pv.ticketsAlreadyTrashed, 1);
  assert.equal(pv.permanent, true);

  const r = await awb.removeAwbLot('lotD', mgr);
  assert.equal(r.removedRows, 2);
  assert.equal(r.ticketsDeleted, 5);
  assert.equal(r.ticketsKeptMultiLot, 1);
  for (const id of ['D-customer', 'D-sent', 'D-closed', 'D-trash', 'D-proactive']) {
    assert.equal(await get('tickets', id), null, id + ' permanently deleted, not Trash');
  }
  assert.equal(await get('awb_master', 'awb-36170000000031'), null);
  assert.equal(await get('awb_uploads', 'lotD'), null);
  const multi = await get('tickets', 'D-multi');
  assert.deepEqual(multi.awbs, ['15400000000039']);
  assert.equal(multi.awb, '15400000000039'); // primary moved
  assert.equal(multi.awbCount, 1);
  assert.equal(multi.queueSection, 'main');
  assert.deepEqual(multi.messages[0].awbs, ['15400000000039']);
  assert.equal(multi.messages[0].text, 'both parcels'); // history text kept
  assert.deepEqual(multi.conversationLog[0].awbs, ['15400000000039']);
  assert.ok(await get('tickets', 'D-noawb'));
  // Conversation history + mail_runs untouched; day state cleaned.
  const conv = await get('whatsapp_conversations', '919000000001');
  assert.equal(conv.messages.length, 1);
  assert.deepEqual(conv.clientTags, ['Acme']);
  assert.ok(await get('mail_runs', 'run-D'));
  assert.deepEqual((await get('whatsapp_days', '919000000001_2026-12-30')).ticketIds, ['D-multi']);

  // Future evening MIS: deleted lot AWBs cannot appear; kept AWB can.
  const rows = await list('awb_master');
  const tickets = await list('tickets');
  const plan = buildEveningPlan(rows, {}, Date.now(), { tickets });
  const misAwbs = plan.clientGroups.flatMap(g => g.rows.map(x => x.awb));
  assert.ok(!misAwbs.includes('36170000000031'));
  assert.ok(!misAwbs.includes('36170000000032'));
  assert.deepEqual(misAwbs, ['15400000000039']);
});

test('D classify + permissions wiring', () => {
  const route = read('app/api/awb-master/remove-lot/route.js');
  assert.match(route, /isAwbManager/); // Admin/Manager only, as before
  const ui = read('app/awb-master.js');
  assert.match(ui, /PERMANENTLY delete lot/);
  assert.match(ui, /cannot be restored/);
  assert.match(ui, /WhatsApp conversation history is not deleted/);
});
