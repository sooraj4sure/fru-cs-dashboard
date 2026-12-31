// AWB Master strict 3-header import + FR U logo.
// Bulk Status flexible parsing and Blue Dart messy paste-import are
// separate features and must stay unchanged (asserted below).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { fileURLToPath } from 'url';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fru-awb-import-'));
delete process.env.MONGODB_URI;

import { parseAwbMasterImportRows, parseImportRows, parseDelimited,
  AWB_MASTER_FORMAT_ERROR } from '../lib/awb-core.js';
import { extractBlueDartAwbs } from '../lib/bluedart-core.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('strict: exact headers, extra columns ignored, only 3 fields imported', () => {
  const { records, errors, formatError } = parseAwbMasterImportRows([
    ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO', 'Vendor_Name', 'Client_Email', 'COD'],
    ['36170000000001', 'ABC Traders', 'ORD-001', 'Xpressbees', 'abc@client.example', '500'],
    ['154015660001570', 'Beta Co', '000123', 'Delhivery', 'beta@client.example', '0'],
  ]);
  assert.equal(formatError, '');
  assert.equal(errors.length, 0);
  assert.deepEqual(records[0], { _row: 2, awb: '36170000000001',
    client: 'ABC Traders', clientName: 'ABC Traders', orderNo: 'ORD-001' });
  assert.equal(records[1].orderNo, '000123'); // leading zeros kept
  assert.ok(!('vendor' in records[0]) && !('clientEmail' in records[0]));
});

test('strict: surrounding spaces trimmed, column order free', () => {
  const { records, formatError } = parseAwbMasterImportRows([
    ['  ORDER_NO ', ' CLIENT_NAME', 'AWB_NO  '],
    ['ORD-9', 'Gamma', '36170000000002'],
  ]);
  assert.equal(formatError, '');
  assert.equal(records[0].awb, '36170000000002');
  assert.equal(records[0].clientName, 'Gamma');
  assert.equal(records[0].orderNo, 'ORD-9');
});

test('strict: missing/misspelled/wrong-case header rejects whole file', () => {
  for (const [headers, missing] of [
    [['AWB_NO', 'CLIENT_NAME'], ['ORDER_NO']],
    [['AWB_NO', 'Client_Name', 'ORDER_NO'], ['CLIENT_NAME']],
    [['awb_no', 'CLIENT_NAME', 'ORDER_NO'], ['AWB_NO']],
    [['AWB', 'Client', 'Order'], ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO']],
    [['AWB_NO', 'CLIENT_NAME', 'ORDER NUMBER'], ['ORDER_NO']],
    [[], ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO']],
  ]) {
    const out = parseAwbMasterImportRows([headers, ['36170000000001', 'ABC', 'ORD-1']]);
    assert.deepEqual(out.records, [], JSON.stringify(headers));
    assert.deepEqual(out.missingHeaders, missing);
    assert.equal(out.formatError,
      `${AWB_MASTER_FORMAT_ERROR} Missing: ${missing.join(', ')}`);
    assert.match(out.formatError, /^File format is wrong\. Please upload correct file\./);
  }
  const empty = parseAwbMasterImportRows([]);
  assert.deepEqual(empty.records, []);
  assert.deepEqual(empty.missingHeaders, ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO']);
});

test('strict: title rows before header (within 10), row numbers preserved', () => {
  const { records, errors, headerRow } = parseAwbMasterImportRows([
    ['FR U daily dispatch'],
    [],
    ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO'],
    ['36170000000003', 'Delta', 'ORD-3'],
    [],
    ['bad!', 'Delta', 'ORD-4'],
    ['', 'Delta', 'ORD-5'],
  ]);
  assert.equal(headerRow, 3);
  assert.equal(records.length, 1);
  assert.equal(records[0]._row, 4);
  assert.deepEqual(errors.map(e => e.row), [6, 7]);
  // Header after row 10 is not searched.
  const late = parseAwbMasterImportRows([
    ...Array.from({ length: 10 }, () => ['title']),
    ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO'],
    ['36170000000003', 'Delta', 'ORD-3'],
  ]);
  assert.deepEqual(late.records, []);
  assert.match(late.formatError, /File format is wrong/);
});

test('strict paste: TSV/CSV with exact headers; wrong paste headers reject', () => {
  const tsv = parseAwbMasterImportRows(parseDelimited(
    'Daily file\nAWB_NO\tCLIENT_NAME\tORDER_NO\tExtra\n36170000000004\tEcho\tORD-4\tignored'));
  assert.equal(tsv.formatError, '');
  assert.equal(tsv.records[0].clientName, 'Echo');
  assert.equal(tsv.records[0]._row, 3);

  const csv = parseAwbMasterImportRows(parseDelimited(
    'AWB_NO,CLIENT_NAME,ORDER_NO\n36170000000005,"Foxtrot, Inc",ORD-5'));
  assert.equal(csv.records[0].clientName, 'Foxtrot, Inc');

  const wrong = parseAwbMasterImportRows(parseDelimited(
    'AWB_NO\tMerchant_Name\tOrder_No\n36170000000006\tGolf\tORD-6'));
  assert.deepEqual(wrong.records, []);
  assert.deepEqual(wrong.missingHeaders, ['CLIENT_NAME', 'ORDER_NO']);
});

test('unchanged: Bulk Status flexible parser + Blue Dart messy paste', () => {
  // Bulk Status still accepts its old flexible headers (incl. vendor/email).
  const bulk = parseImportRows([
    ['AWB_NO', 'Merchant_Name', 'Vendor_Name', 'Client_Email'],
    ['36170000000009', 'Acme', 'Delhivery', 'acme@client.example'],
  ]);
  assert.equal(bulk.errors.length, 0);
  assert.equal(bulk.records[0].client, 'Acme');
  assert.equal(bulk.records[0].vendor, 'Delhivery');
  assert.equal(bulk.records[0].clientEmail, 'acme@client.example');
  // Headerless AWB-only bulk paste still works.
  assert.equal(parseImportRows([['36170000000010'], ['36170000000011']]).records.length, 2);
  // Blue Dart AWB-only messy text extraction unchanged.
  const bd = extractBlueDartAwbs('today booked: 53710656720, 58175458390 and 53710656720 again');
  assert.deepEqual(bd.awbs, ['53710656720', '58175458390']);
  assert.equal(bd.duplicates, 1);
});

test('import merge: re-upload preserves status/tracking/vendor/lot, updates client+order', async () => {
  const { insert, get, list } = await import('../lib/db.js');
  const { importAwbRecords } = await import('../lib/awb.js');
  const user = { email: 'mgr@fru.local', role: 'manager' };
  // Existing Blue Dart row with live tracking + lot + old client email.
  await insert('awb_master', { id: 'awb-58175458390', awb: '58175458390',
    client: 'Old Name', clientName: 'Old Name', orderNo: 'OLD-1',
    vendor: 'Blue Dart', serviceType: 'C2C', status: 'In Transit', stage: 'In Transit',
    location: 'Delhi Hub', lastScanAt: '2026-12-30T08:00:00.000Z',
    lastCheckedAt: '2026-12-30T09:00:00.000Z', trackingCourier: 'Blue Dart',
    trackingAccount: 'Corporate portal (agent)', detailsPending: false,
    clientEmail: 'old@client.example', batchId: 'upl-old-lot', batchFileName: 'old.xlsx',
    history: [{ at: '2026-12-30T08:00:00.000Z', status: 'In Transit' }],
    createdAt: '2026-12-29T00:00:00.000Z', updatedAt: '2026-12-30T09:00:00.000Z' });

  const { records, errors } = parseAwbMasterImportRows([
    ['AWB_NO', 'CLIENT_NAME', 'ORDER_NO', 'Client_Email'],
    ['58175458390', 'File Client Name', 'ORD-BD-1', 'new@client.example'],
    ['154015660001571', 'Xpress Client', 'ORD-X1', 'x@client.example'],
    ['D1023659017', 'DTDC Client', 'ORD-D1', ''],
    ['36170000000012', 'Delhivery Client', 'ORD-L1', ''],
    ['36170000000012', 'Duplicate Client', 'ORD-DUP', ''],
  ]);
  const result = await importAwbRecords(records, errors, { fileName: 'today.xlsx', user });
  assert.equal(result.inserted, 3);
  assert.equal(result.duplicates, 2); // existing Blue Dart + in-file repeat
  assert.equal(result.updatedExisting, 1);

  const bd = await get('awb_master', 'awb-58175458390');
  assert.equal(bd.client, 'File Client Name'); // client name from file
  assert.equal(bd.clientName, 'File Client Name');
  assert.equal(bd.orderNo, 'ORD-BD-1');
  assert.equal(bd.vendor, 'Blue Dart'); // not overwritten with a default
  assert.equal(bd.status, 'In Transit');
  assert.equal(bd.stage, 'In Transit');
  assert.equal(bd.location, 'Delhi Hub');
  assert.equal(bd.lastScanAt, '2026-12-30T08:00:00.000Z');
  assert.equal(bd.trackingCourier, 'Blue Dart');
  assert.equal(bd.batchId, 'upl-old-lot'); // lot preserved
  assert.equal(bd.batchFileName, 'old.xlsx');
  assert.equal(bd.clientEmail, 'old@client.example'); // extra column not imported
  assert.equal(bd.history.length, 1);

  const rows = await list('awb_master');
  const byAwb = Object.fromEntries(rows.map(r => [r.awb, r]));
  assert.equal(byAwb['154015660001571'].vendor, 'Xpressbees'); // inferred
  assert.equal(byAwb['D1023659017'].vendor, 'DTDC'); // inferred
  assert.equal(byAwb['36170000000012'].vendor, 'Delhivery');
  assert.equal(byAwb['36170000000012'].clientName, 'Delhivery Client'); // first wins
  assert.equal(byAwb['154015660001571'].clientEmail, ''); // not imported
  assert.equal(byAwb['154015660001571'].orderNo, 'ORD-X1');
  assert.equal(byAwb['154015660001571'].batchId, result.batch.id);
});

test('logo: asset copied, referenced in sidebar/login/book-pickup, favicon', () => {
  const logo = read('public/fru-logo.svg');
  assert.match(logo, /viewBox="0 0 200\.63 127\.51"/);
  assert.match(logo, /#c44340/); // red element of the supplied artwork
  for (const f of ['app/page.js', 'app/book-pickup/page.js']) {
    const src = read(f);
    assert.match(src, /src="\/fru-logo\.svg" alt="FR U Logistics logo"/, f);
    assert.doesNotMatch(src, /className="logo"[^>]*>FR</, f);
  }
  assert.equal((read('app/page.js').match(/\/fru-logo\.svg/g) || []).length, 2);
  assert.match(read('app/layout.js'), /icons:\s*\{\s*icon: '\/fru-logo\.svg'/);
  const css = read('app/globals.css');
  assert.match(css, /\.fru-logo\{[^}]*background:#171516/); // dark container
  assert.match(css, /\.fru-logo img\{[^}]*object-fit:contain/);
  assert.match(css, /aspect-ratio:200\.63\/127\.51/);
});
