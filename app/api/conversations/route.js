import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser } from '@/lib/auth';
import { listConversations, getConversation, sendConversationReply, conversationReplyWindow, setConversationClientTags, setConversationAiEnabled, clearConversationHistory, sendConversationMedia } from '@/lib/conversations';

// WhatsApp Conversations: visible to every logged-in user.
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const url = new URL(req.url);
  const phone = url.searchParams.get('phone') || '';
  if (phone) {
    const conversation = await getConversation(phone, { markRead: true });
    if (!conversation) return NextResponse.json({ ok: false, error: 'Conversation not found' }, { status: 404 });
    return NextResponse.json({ ok: true, conversation,
      replyWindow: conversationReplyWindow(conversation) });
  }
  const conversations = await listConversations({ q: url.searchParams.get('q') || '' });
  return NextResponse.json({ ok: true, conversations: conversations.map(c => ({
    id: c.id, phone: c.phone, name: c.name, unreadCount: c.unreadCount || 0,
    lastMessageAt: c.lastMessageAt, lastMessagePreview: c.lastMessagePreview,
    lastMessageDirection: c.lastMessageDirection || '',
    lastMessageStatus: c.lastMessageStatus || '',
    lastMessageSource: c.lastMessageSource || '',
    lastIncomingAt: c.lastIncomingAt, awbs: c.awbs || [],
    clientTags: c.clientTags || [], clientTag: c.clientTag || '',
    suggestedTags: c.suggestedTags || [],
    aiEnabled: c.aiEnabled, aiPaused: c.paused, aiPausedUntil: c.aiPausedUntil || '',
    ticketLinks: c.ticketLinks || [],
    messageCount: (c.messages || []).length,
    replyWindow: conversationReplyWindow(c),
  })) });
}

export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const contentType = req.headers.get('content-type') || '';
  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await req.formData();
      const file = form.get('file');
      const result = await sendConversationMedia({
        phone: String(form.get('phone') || ''),
        caption: String(form.get('caption') || ''),
        file: file && typeof file === 'object' ? file : null,
        user,
      });
      return NextResponse.json({ ok: true, ...result,
        replyWindow: conversationReplyWindow(result.conversation) });
    }
    const body = await req.json().catch(() => ({}));
    if (body.action === 'tag') {
      // Multi-tag checklist sends clientTags[]; legacy single clientTag
      // still works. Admin/Manager is enforced in the lib, not just UI.
      const conversation = await setConversationClientTags(body.phone,
        Array.isArray(body.clientTags) ? body.clientTags
          : (body.clientTag ? [body.clientTag] : []), user);
      return NextResponse.json({ ok: true, conversation,
        replyWindow: conversationReplyWindow(conversation) });
    }
    if (body.action === 'delete') {
      const result = await clearConversationHistory(body.phone, user);
      return NextResponse.json({ ok: true, ...result,
        replyWindow: conversationReplyWindow(result.conversation) });
    }
    if (body.action === 'ai-toggle') {
      const conversation = await setConversationAiEnabled(body.phone, Boolean(body.enabled), user);
      return NextResponse.json({ ok: true, conversation,
        replyWindow: conversationReplyWindow(conversation) });
    }
    const result = await sendConversationReply({
      phone: body.phone, message: body.message, user });
    return NextResponse.json({ ok: true, ...result,
      replyWindow: conversationReplyWindow(result.conversation) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e.message, code: e.code || '' },
      { status: e.status || 502 });
  }
}
