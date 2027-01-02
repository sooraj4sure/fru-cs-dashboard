import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { isAwbManager } from '@/lib/awb';
import { parseImportRows, parseDelimited, parseXlsx, deriveStage } from '@/lib/awb-core';
import { trackShipmentsBulk } from '@/lib/courier';

// Bulk status check (Admin/Manager): upload/paste AWBs, fetch live status,
// download client-wise. Deliberately does NOT save to AWB Master and does
// NOT create proactive tickets.
export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'Bulk status is admin/manager only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  if (body.action === 'parse') {
    let rows;
    try {
      if (body.xlsxBase64) rows = parseXlsx(Buffer.from(body.xlsxBase64, 'base64'));
      else if (body.text) rows = parseDelimited(body.text);
      else return NextResponse.json({ ok: false, error: 'Upload an .xlsx file or paste rows first' }, { status: 400 });
    } catch (e) {
      return NextResponse.json({ ok: false, error: 'Could not read file: ' + e.message }, { status: 400 });
    }
    if (rows.length > 1001) return NextResponse.json({ ok: false, error: 'Max 1000 AWBs per bulk check' }, { status: 400 });
    const { records, errors } = parseImportRows(rows);
    const seen = new Set(); const unique = [];
    for (const r of records) {
      const k = String(r.awb).toUpperCase();
      if (!seen.has(k)) { seen.add(k); unique.push(r); }
    }
    return NextResponse.json({ ok: true, records: unique, errors,
      duplicates: records.length - unique.length });
  }
  if (body.action === 'fetch') {
    const records = Array.isArray(body.records) ? body.records.slice(0, 100) : [];
    if (!records.length) return NextResponse.json({ ok: false, error: 'No AWBs to fetch' }, { status: 400 });
    const fetchable = records.filter(r => !/blue\s*dart/i.test(String(r.vendor || '')));
    const results = await trackShipmentsBulk(fetchable.map(r => ({
      awb: r.awb, vendor: r.vendor || '', partnerHint: r.vendor || '',
      serviceType: r.serviceType || 'C2C',
    })));
    const nowIso = new Date().toISOString();
    const rows = records.map(r => {
      const s = results.get(String(r.awb).toUpperCase().replace(/[\s-]/g, ''));
      const row = { ...r, clientName: r.clientName || r.client || '',
        status: /blue\s*dart/i.test(String(r.vendor || '')) ? 'Blue Dart not fetched in bulk check' : (s?.found ? s.status : ''), location: s?.location || '',
        lastScanAt: s?.scanTime || '', expectedDate: s?.expectedDate ? String(s.expectedDate).slice(0, 10) : (r.expectedDate || ''),
        trackingCourier: s?.courierPartner || '', trackingAccount: s?.accountLabel || '',
        trackingOutcome: /blue\s*dart/i.test(String(r.vendor || '')) ? 'skipped_bluedart' : (s?.demo ? 'demo' : (s?.found ? 'found' : (s?.outcome || 'error'))),
        trackingNote: s?.note || '', lastCheckedAt: nowIso };
      // Courier stage wins except Delayed, and except a courier Unknown
      // for a real fetched status (deriveStage: unmatched = In Transit,
      // Office Closed = NDR, Network Issues = Exception).
      row.stage = deriveStage(row);
      if (row.stage !== 'Delayed' && s?.found && s.stage && s.stage !== 'Unknown') row.stage = s.stage;
      return row;
    });
    return NextResponse.json({ ok: true, rows,
      found: rows.filter(r => r.trackingOutcome === 'found').length,
      notFound: rows.filter(r => r.trackingOutcome === 'not_found').length,
      failed: rows.filter(r => !['found', 'not_found'].includes(r.trackingOutcome)).length });
  }
  return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
}
