// Conversation header hamburger-menu UI regression checks.
// These are source-level checks because the dashboard has no browser/DOM
// test harness; behaviour is also covered by the production build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const conversations = await readFile(new URL('../app/conversations.js', import.meta.url), 'utf8');
const page = await readFile(new URL('../app/page.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../app/globals.css', import.meta.url), 'utf8');
const ticketReplyRoute = await readFile(
  new URL('../app/api/tickets/reply/route.js', import.meta.url), 'utf8');
const conversationsLib = await readFile(
  new URL('../lib/conversations.js', import.meta.url), 'utf8');

test('compact header keeps identity/status visible and controls inside hamburger panel', () => {
  const headStart = conversations.indexOf('<div className="conv-head">');
  const panelStart = conversations.indexOf('id="conversation-options-menu"');
  const messagesStart = conversations.indexOf('<div className="conv-messages"');
  assert.ok(headStart >= 0 && panelStart > headStart && messagesStart > panelStart);

  const visibleHeader = conversations.slice(headStart, panelStart);
  for (const text of [
    'conv.phone',
    'messages',
    'Client: {tag}',
    'clientTagsOf(conv).map(tag =>',
    'AI paused (human takeover)',
    'AI active',
    'Reply window open',
    'Template required',
    'aria-label="Conversation options"',
    'aria-expanded={menuOpen}',
    'aria-controls="conversation-options-menu"',
  ]) assert.ok(visibleHeader.includes(text), `visible header missing ${text}`);

  // Bulky controls must not render in the always-visible header.
  for (const text of ['Delete chat history', 'Save tags', 'Pause AI / Take over', 'conv-ai-bar']) {
    assert.ok(!visibleHeader.includes(text), `${text} should be inside the menu`);
  }
  assert.ok(!conversations.includes('conv-ai-bar'));

  const panel = conversations.slice(panelStart, messagesStart);
  for (const text of [
    'Client tags',
    'Suggested from AWB Master:',
    'Save tags',
    'Master Access can',
    'conv-tag-options',
    'type="checkbox"',
    'clientTags: tagDrafts',
    'Pause AI / Take over',
    'Resume AI',
    'Linked tickets',
    'Delete chat history',
    'Deletes messages only. The client tags will remain.',
  ]) assert.ok(panel.includes(text), `menu panel missing ${text}`);
});

test('menu permissions and close behaviour are preserved', () => {
  assert.match(conversations, /isAdminMgr \? <>[\s\S]*Save tags/);
  assert.match(conversations, /\{isAdminMgr && \([\s\S]*Delete chat history/);
  assert.match(conversations, /Tag change: Admin\/Manager only/);
  assert.match(conversations, /document\.addEventListener\('pointerdown', onPointerDown\)/);
  assert.match(conversations, /e\.key === 'Escape'/);
  assert.match(conversations, /menuButtonRef\.current\?\.focus\(\)/);
  assert.match(conversations, /setMenuOpen\(false\); onOpenTicket\?\.\(t\)/);
  // Refresh polling must not reset an unsaved tag draft being edited.
  assert.match(conversations, /switching \|\| !tagDirtyRef\.current/);
});

test('linked tickets navigate to their queue section', () => {
  assert.match(page, /onOpenTicket=\{openConversationTicket\}/);
  assert.match(page, /section === 'multi-awb' \? 'Multi-AWB Queue'/);
  assert.match(page, /section === 'no-awb' \? 'No-AWB Queue'/);
  assert.match(page, /ticket\.status === 'Sent' \? 'Sent Tickets'/);
  assert.match(page, /ticket\.status === 'Closed' \? 'Closed Tickets'/);
  assert.match(page, /setSelectedId\(ticket\.id\); setTab\('queue'\)/);
});

test('menu panel is bounded and responsive', () => {
  assert.match(css, /\.conv-menu-panel\{[^}]*width:min\(380px,calc\(100vw - 28px\)\)/);
  assert.match(css, /\.conv-menu-panel\{[^}]*max-height:min\(620px,calc\(100dvh - 190px\)\)/);
  assert.match(css, /\.conv-menu-panel\{[^}]*overflow-y:auto/);
  assert.match(css, /@media\(max-width:430px\)[\s\S]*\.conv-window-badge\{grid-column:3 \/ 5/);
  assert.ok(!css.includes('.conv-ai-bar'));
});

test('manual human reply does not auto-pause Siya AI', () => {
  assert.ok(!ticketReplyRoute.includes('pauseConversationAi'));
  assert.ok(!conversationsLib.includes('export async function pauseConversationAi'));
  assert.match(conversationsLib, /const paused = conv\?\.aiEnabled === false/);
  assert.match(conversations, /You and Siya AI can both send messages in this chat/);
  assert.match(conversations, /Sending manually will not pause AI/);
  assert.match(page, /Your manual reply will not pause Siya AI/);
});

test('iPhone WhatsApp chat styling, date separators and circular send button', () => {
  for (const text of [
    'conv-date-separator',
    'fmtDateSeparator(m.at)',
    'fmtBubbleTime(m.at)',
    'conv-composer-pill',
    'conv-send-button',
    'Send attached file',
    '<SendIcon />',
  ]) assert.ok(conversations.includes(text), `missing ${text}`);
  // Attach is paperclip + visible text; no camera/mic composer icons.
  for (const text of ['PaperclipIcon', 'conv-attach-button', '<span>Attach</span>',
    'conv-attachment-preview', 'Remove attached file', 'WHATSAPP_SEND_ACCEPT']) {
    assert.ok(conversations.includes(text), `missing attach UI ${text}`);
  }
  for (const text of ['CameraIcon', 'MicIcon', 'aria-label="Camera',
    'aria-label="Voice message']) {
    assert.ok(!conversations.includes(text), `unexpected composer icon ${text}`);
  }
  assert.match(css, /\.conv-bubble\.in\{background:#fff/);
  assert.match(css, /\.conv-bubble\.out\{background:#dcf8c6/);
  assert.match(css, /\.conv-read\{color:#34b7f1/);
  assert.match(css, /\.conv-composer-pill\{[^}]*border-radius:22px/);
  assert.match(css, /\.conv-send-button\{[^}]*border-radius:50%/);
  assert.match(css, /\.conv-send-button\.ready\{background:#25d366/);
  assert.match(css, /\.conv-date-separator span\{/);
});

test('multi-tag checklist/chips: suggestions toggle, never pre-selected, all tags displayed', () => {
  // Draft starts from saved tags only (no suggestion pre-selection).
  assert.match(conversations, /setTagDrafts\(clientTagsOf\(d\.conversation\)\)/);
  assert.ok(!conversations.includes('suggestedTags?.[0]?.clientTag'));
  // Checklist + selected chips with remove + suggestion counts.
  for (const text of ['conv-selected-tags', 'Remove tag ', 'conv-tag-filter',
    'Suggested · ', 'aria-pressed={selected}', 'Complaints for any client',
    'clientTagsOf(c).map(tag =>', 'conv-list-tag']) {
    assert.ok(conversations.includes(text), `missing ${text}`);
  }
  assert.match(css, /\.conv-tag-options\{[^}]*max-height:230px/);
  assert.match(css, /\.conv-tag-option\.checked\{/);
  assert.match(css, /\.conv-selected-tag\{/);
});
