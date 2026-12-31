import { NextResponse } from 'next/server';
import { currentUser } from '@/lib/auth';
import { importAwbRecords, isAwbManager } from '@/lib/awb';
import { parseAwbMasterImportRows, parseDelimited, parseXlsx } from '@/lib/awb-core';

// AWB Master import (file upload + general paste-rows): strict exact
// headers AWB_NO, CLIENT_NAME, ORDER_NO. Wrong format rejects the whole
// file and imports nothing. Bulk Status and Blue Dart paste-import are
// separate routes and keep their own flexible parsing.
export async function POST(req) {
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  if (!isAwbManager(user)) return NextResponse.json({ ok: false, error: 'AWB Master is manager/admin only' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  let rows;
  try {
    if (body.xlsxBase64) rows = parseXlsx(Buffer.from(body.xlsxBase64, 'base64'));
    else if (body.text) rows = parseDelimited(body.text);
    else if (Array.isArray(body.rows)) rows = body.rows;
    else return NextResponse.json({ ok: false, error: 'Send an .xlsx file or paste rows first' }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ ok: false, error: 'Could not read file: ' + e.message }, { status: 400 });
  }
  if (rows.length > 5010) return NextResponse.json({ ok: false, error: 'Max 5000 rows per upload' }, { status: 400 });
  const { records, errors, formatError, missingHeaders } = parseAwbMasterImportRows(rows);
  if (formatError) {
    return NextResponse.json({ ok: false, error: formatError, missingHeaders }, { status: 400 });
  }
  const result = await importAwbRecords(records, errors, { fileName: body.fileName || 'paste', user });
  return NextResponse.json({ ok: true, ...result });
}
