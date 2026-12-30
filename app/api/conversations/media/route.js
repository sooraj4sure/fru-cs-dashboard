import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { findConversationMedia } from '@/lib/conversations';
import { fetchWhatsAppMedia } from '@/lib/whatsapp-media';

// Secure WhatsApp media proxy. Login required, and the media must belong to
// a stored conversation message for that phone (never an open media proxy).
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const url = new URL(req.url);
  const phone = url.searchParams.get('phone') || '';
  const messageId = url.searchParams.get('messageId') || '';
  const mediaId = url.searchParams.get('mediaId') || '';
  const found = await findConversationMedia(phone, { messageId, mediaId });
  if (!found) {
    return NextResponse.json({ ok: false, code: 'media_not_found',
      error: 'This media is not available in the conversation.' }, { status: 404 });
  }
  try {
    const file = await fetchWhatsAppMedia({
      mediaId: found.media.mediaId,
      filename: found.media.filename,
      mimeType: found.media.mimeType,
      type: found.media.type || found.message.type,
      download: url.searchParams.get('download') === '1',
    });
    return new Response(file.bytes, {
      status: 200,
      headers: {
        'content-type': file.contentType,
        'content-length': String(file.size),
        'content-disposition': file.contentDisposition,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (e) {
    return NextResponse.json({ ok: false, code: e.code || 'media_failed',
      error: e.message || 'Media download failed' }, { status: e.status || 502 });
  }
}
