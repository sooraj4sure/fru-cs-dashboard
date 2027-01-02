import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import {
  isAwbManager, createBlueDartBulkJob, getBlueDartBulkJob,
  latestBlueDartBulkJob, retryBlueDartBulkJob, clearBlueDartBulkJob,
} from '@/lib/awb';
import { parseXlsx } from '@/lib/awb-core';

// Blue Dart Bulk Tracking (Admin/Manager, Bulk Status tab): paste/upload
// 11-digit AWBs into a temporary job. The office-PC / Agent Hub agent
// fetches them through the existing pending/update contract. Bulk never
// creates tickets and never saves new AWB Master rows.
export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'Blue Dart bulk tracking is admin/manager only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === 'create') {
      let text = String(body.text || '');
      if (body.xlsxBase64) {
        const rows = parseXlsx(Buffer.from(body.xlsxBase64, 'base64'));
        text = rows.map(r => (r || []).join(' ')).join('\n');
      }
      if (!text.trim()) return NextResponse.json({ ok: false, error: 'Paste Blue Dart AWBs or upload a file first' }, { status: 400 });
      const result = await createBlueDartBulkJob(text, { user });
      if (result.error) return NextResponse.json({ ok: false, ...result }, { status: 400 });
      return NextResponse.json({ ok: true, ...result });
    }
    if (body.action === 'get') {
      const result = await getBlueDartBulkJob(body.jobId);
      if (result.error) return NextResponse.json({ ok: false, error: result.error }, { status: 404 });
      return NextResponse.json({ ok: true, ...result });
    }
    if (body.action === 'latest') {
      return NextResponse.json({ ok: true, ...(await latestBlueDartBulkJob()) });
    }
    if (body.action === 'retry') {
      const result = await retryBlueDartBulkJob(body.jobId, { user });
      if (result.error) return NextResponse.json({ ok: false, error: result.error }, { status: 404 });
      return NextResponse.json({ ok: true, ...result });
    }
    if (body.action === 'clear') {
      return NextResponse.json({ ok: true, ...(await clearBlueDartBulkJob(body.jobId, { user })) });
    }
    return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Blue Dart bulk tracking failed: ' + e.message }, { status: 500 });
  }
}
