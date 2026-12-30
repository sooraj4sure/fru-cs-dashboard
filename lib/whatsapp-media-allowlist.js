// Shared client/server allowlist for WhatsApp media sending.
// Dashboard upload cap is intentionally below Vercel's request-body limit;
// Meta allows larger documents, but this route receives the file first.
export const WHATSAPP_SEND_MAX_BYTES = 4 * 1024 * 1024;
export const WHATSAPP_CAPTION_MAX_CHARS = 1024;

export const WHATSAPP_SEND_MEDIA = {
  'image/jpeg': { type: 'image', extensions: ['jpg', 'jpeg'], label: 'JPEG image' },
  'image/png': { type: 'image', extensions: ['png'], label: 'PNG image' },
  'video/mp4': { type: 'video', extensions: ['mp4'], label: 'MP4 video' },
  'video/3gpp': { type: 'video', extensions: ['3gp'], label: '3GP video' },
  'audio/aac': { type: 'audio', extensions: ['aac'], label: 'AAC audio' },
  'audio/amr': { type: 'audio', extensions: ['amr'], label: 'AMR audio' },
  'audio/mpeg': { type: 'audio', extensions: ['mp3'], label: 'MP3 audio' },
  'audio/mp4': { type: 'audio', extensions: ['m4a'], label: 'M4A audio' },
  'audio/ogg': { type: 'audio', extensions: ['ogg'], label: 'OGG audio' },
  'application/pdf': { type: 'document', extensions: ['pdf'], label: 'PDF document' },
  'text/plain': { type: 'document', extensions: ['txt'], label: 'Text document' },
  'application/msword': { type: 'document', extensions: ['doc'], label: 'Word document' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    type: 'document', extensions: ['docx'], label: 'Word document' },
  'application/vnd.ms-powerpoint': { type: 'document', extensions: ['ppt'], label: 'PowerPoint document' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    type: 'document', extensions: ['pptx'], label: 'PowerPoint document' },
  'application/vnd.ms-excel': { type: 'document', extensions: ['xls'], label: 'Excel document' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    type: 'document', extensions: ['xlsx'], label: 'Excel document' },
};

const EXTENSION_TO_MIME = Object.fromEntries(
  Object.entries(WHATSAPP_SEND_MEDIA).flatMap(([mime, spec]) =>
    spec.extensions.map(ext => [ext, mime])));

export const WHATSAPP_SEND_ACCEPT = [
  ...Object.keys(WHATSAPP_SEND_MEDIA),
  ...Object.keys(EXTENSION_TO_MIME).map(ext => '.' + ext),
].join(',');

export function sanitizeSendFilename(filename, mimeType = '', type = 'document') {
  let name = String(filename || '').split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  if (!name) {
    const ext = WHATSAPP_SEND_MEDIA[mimeType]?.extensions[0] || 'bin';
    name = `whatsapp-${type}.${ext}`;
  }
  return name.slice(0, 180);
}

function mediaValidationError(message, code = 'media_invalid') {
  const e = new Error(message);
  e.status = code === 'media_too_large' ? 413 : 400;
  e.code = code;
  return e;
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  const mb = n / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

export function validateWhatsAppSendFile(file) {
  if (!file) throw mediaValidationError('Please choose a file to attach.', 'media_missing');
  const rawName = String(file.name || file.filename || '');
  const extension = rawName.includes('.')
    ? rawName.split('.').pop().trim().toLowerCase() : '';
  let mimeType = String(file.type || file.mimeType || '').split(';')[0].trim().toLowerCase();
  // Some browsers report Office/audio files as octet-stream; infer only from
  // an allowlisted extension in that case.
  if ((!mimeType || mimeType === 'application/octet-stream') && EXTENSION_TO_MIME[extension]) {
    mimeType = EXTENSION_TO_MIME[extension];
  }
  const spec = WHATSAPP_SEND_MEDIA[mimeType];
  if (!spec) {
    throw mediaValidationError(
      'This file type is not supported on WhatsApp. Attach a JPG/PNG image, MP4/3GP video, ' +
      'AAC/AMR/MP3/M4A/OGG audio, or PDF/TXT/DOC/DOCX/PPT/PPTX/XLS/XLSX document.',
      'media_type_not_supported');
  }
  if (extension && !spec.extensions.includes(extension)) {
    throw mediaValidationError(
      `File extension .${extension} does not match ${spec.label}. Please choose the original file.`,
      'media_extension_mismatch');
  }
  const size = Number(file.size ?? file.bytes?.byteLength ?? file.buffer?.byteLength ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw mediaValidationError('Attached file is empty. Please choose another file.', 'media_empty');
  }
  if (size > WHATSAPP_SEND_MAX_BYTES) {
    throw mediaValidationError(
      `Attached file is ${formatFileSize(size)}. Dashboard WhatsApp attach limit is ` +
      `${formatFileSize(WHATSAPP_SEND_MAX_BYTES)} per file. Please choose a smaller file.`,
      'media_too_large');
  }
  return {
    type: spec.type,
    mimeType,
    filename: sanitizeSendFilename(rawName, mimeType, spec.type),
    extension: extension || spec.extensions[0],
    size,
    label: spec.label,
    captionSupported: spec.type !== 'audio',
  };
}

export function validateWhatsAppCaption(caption) {
  const text = String(caption || '').trim();
  if (text.length > WHATSAPP_CAPTION_MAX_CHARS) {
    throw mediaValidationError(
      `Caption is too long. WhatsApp caption limit is ${WHATSAPP_CAPTION_MAX_CHARS} characters.`,
      'caption_too_long');
  }
  return text;
}
