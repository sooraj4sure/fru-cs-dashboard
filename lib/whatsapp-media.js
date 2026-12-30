// Meta WhatsApp media metadata + secure download helper.
// Uses the existing WHATSAPP_ACCESS_TOKEN only; no extra credential/webhook.
export const WHATSAPP_MEDIA_TYPES = ['image', 'document', 'video', 'audio', 'sticker'];
export const WHATSAPP_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

export function extractWhatsAppMedia(metaMsg) {
  if (!metaMsg || typeof metaMsg !== 'object') return null;
  const type = String(metaMsg.type || '').toLowerCase();
  if (!WHATSAPP_MEDIA_TYPES.includes(type)) return null;
  const raw = metaMsg[type] || {};
  const mediaId = String(raw.id || '').trim();
  if (!mediaId && !raw.caption && !raw.filename) return null;
  return {
    mediaId,
    type,
    mimeType: String(raw.mime_type || raw.mimeType || '').trim(),
    filename: String(raw.filename || '').trim(),
    caption: String(raw.caption || metaMsg.caption || '').trim(),
    sha256: String(raw.sha256 || '').trim(),
    ...(raw.animated !== undefined ? { animated: Boolean(raw.animated) } : {}),
  };
}

export function sanitizeMediaFilename(filename, mimeType = '', type = 'document') {
  let name = String(filename || '').split(/[\\/]/).pop().replace(/[\r\n"]/g, '').trim();
  if (!name) {
    const ext = {
      'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
      'application/pdf': 'pdf', 'video/mp4': 'mp4', 'audio/ogg': 'ogg',
      'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/amr': 'amr',
    }[String(mimeType).split(';')[0].trim().toLowerCase()] || 'bin';
    name = `whatsapp-${type || 'media'}.${ext}`;
  }
  return name.slice(0, 180);
}

function mediaError(message, status, code) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: ctrl.signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw mediaError('WhatsApp media download timed out. Please try again.', 504, 'media_timeout');
    throw mediaError('Could not reach Meta to download this media. Please try again.', 502, 'media_unreachable');
  } finally {
    clearTimeout(timer);
  }
}

// Fetch temporary URL from Graph, then bytes. Caller MUST verify ownership
// (media belongs to a stored conversation message) before calling this.
export async function fetchWhatsAppMedia({ mediaId, filename = '', mimeType = '', type = 'document',
  download = false, fetchImpl = fetch, env = process.env,
  maxBytes = WHATSAPP_MEDIA_MAX_BYTES, timeoutMs = 20000 } = {}) {
  const id = String(mediaId || '').trim();
  if (!id) throw mediaError('Media ID missing for this message.', 404, 'media_missing');
  const token = String(env.WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!token) throw mediaError('WhatsApp media is not configured: WHATSAPP_ACCESS_TOKEN is missing in Vercel.', 503, 'media_not_configured');
  const headers = { authorization: 'Bearer ' + token };

  const metaRes = await fetchWithTimeout(fetchImpl,
    `https://graph.facebook.com/v21.0/${encodeURIComponent(id)}`,
    { headers }, timeoutMs);
  const meta = await metaRes.json().catch(() => null);
  if (!metaRes.ok || !meta?.url) {
    if (metaRes.status === 404 || metaRes.status === 400) {
      throw mediaError('This WhatsApp media has expired or is no longer available from Meta.', 404, 'media_expired');
    }
    throw mediaError(meta?.error?.message || 'Meta could not provide this media. Please try again.', 502, 'media_meta_failed');
  }
  const declaredSize = Number(meta.file_size || meta.fileSize || 0);
  if (declaredSize > maxBytes) {
    throw mediaError('This WhatsApp media is too large to open in the dashboard.', 413, 'media_too_large');
  }
  const contentType = String(meta.mime_type || mimeType || 'application/octet-stream').split(';')[0].trim()
    || 'application/octet-stream';

  const fileRes = await fetchWithTimeout(fetchImpl, meta.url, { headers }, timeoutMs);
  if (!fileRes.ok) {
    if (fileRes.status === 404 || fileRes.status === 410) {
      throw mediaError('This WhatsApp media has expired or is no longer available from Meta.', 404, 'media_expired');
    }
    throw mediaError('Meta media download failed. Please try again.', 502, 'media_download_failed');
  }
  const length = Number(fileRes.headers?.get?.('content-length') || 0);
  if (length > maxBytes) {
    throw mediaError('This WhatsApp media is too large to open in the dashboard.', 413, 'media_too_large');
  }
  const bytes = Buffer.from(await fileRes.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw mediaError('This WhatsApp media is too large to open in the dashboard.', 413, 'media_too_large');
  }
  const safeName = sanitizeMediaFilename(filename, contentType, type);
  const inline = !download && (contentType.startsWith('image/') || contentType.startsWith('video/') ||
    contentType.startsWith('audio/') || contentType === 'application/pdf');
  return {
    bytes,
    contentType,
    filename: safeName,
    size: bytes.byteLength,
    contentDisposition: `${inline ? 'inline' : 'attachment'}; filename="${safeName.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
  };
}
