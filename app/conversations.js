'use client';
import { Fragment, useEffect, useRef, useState } from 'react';
import {
  WHATSAPP_SEND_ACCEPT, validateWhatsAppSendFile, validateWhatsAppCaption,
  formatFileSize,
} from '../lib/whatsapp-media-allowlist';
import { outgoingSenderLabel, senderKind } from '../lib/sender-label';

const initials = (name = '?') => String(name).split(' ').filter(Boolean).slice(0, 2)
  .map(w => w[0].toUpperCase()).join('') || '?';
const fmtTime = (v) => {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d)) return '';
  const today = new Date(); const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ' ' +
      d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
};

const IST = 'Asia/Kolkata';
const istDateKey = (v) => {
  const d = new Date(v);
  if (isNaN(d)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: IST,
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (type) => parts.find(x => x.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};
const shiftDateKey = (key, days) => {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const fmtDateSeparator = (v) => {
  const key = istDateKey(v);
  if (!key) return '';
  const today = istDateKey(new Date());
  if (key === today) return 'Today';
  if (key === shiftDateKey(today, -1)) return 'Yesterday';
  return new Date(v).toLocaleDateString('en-IN', { timeZone: IST,
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
};
const fmtBubbleTime = (v) => {
  const d = new Date(v);
  if (isNaN(d)) return '';
  return d.toLocaleTimeString('en-IN', { timeZone: IST,
    hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase();
};
function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="m20.7 11.1-8.4 8.4a5.2 5.2 0 0 1-7.4-7.4l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.3 8.3a2.2 2.2 0 0 1-3.1-3.1l7.4-7.4 1.4 1.4-7.4 7.4a.35.35 0 0 0 .5.5l8.3-8.3a1.85 1.85 0 0 0-2.6-2.6l-8.5 8.5a3.35 3.35 0 0 0 4.7 4.7l8.4-8.4 1.3 1.3Z" />
    </svg>
  );
}
function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M3.4 20.4 21.8 12 3.4 3.6l2.7 6.7L14 12l-7.9 1.7-2.7 6.7Z" />
    </svg>
  );
}

const ticks = (m) => {
  if (m.direction !== 'out') return '';
  if (m.status === 'failed') return 'Failed';
  if (m.status === 'read') return '✓✓';
  if (m.status === 'delivered') return '✓✓';
  return '✓';
};
const mediaUrl = (phone, m, download = false) =>
  '/api/conversations/media?phone=' + encodeURIComponent(phone) +
  (m.id ? '&messageId=' + encodeURIComponent(m.id)
    : '&mediaId=' + encodeURIComponent(m.media?.mediaId || '')) +
  (download ? '&download=1' : '');
const mediaLabel = (m) => ({ image: 'Photo', sticker: 'Sticker', document: 'Document',
  video: 'Video', audio: 'Audio' }[m.media?.type || m.type] || 'Media');
const isPlaceholder = (m) => /^\[(image|document|video|audio|sticker|media) message\]$/i.test(String(m.text || '').trim());

function MediaBubble({ phone, m }) {
  const [failed, setFailed] = useState(false);
  const media = m.media;
  const type = media?.type || m.type;
  if (!media?.mediaId) {
    return <div className="conv-media-missing">{mediaLabel(m)} unavailable
      <span>Old media was not stored by the dashboard.</span></div>;
  }
  if (failed) {
    return <div className="conv-media-missing">{mediaLabel(m)} could not be loaded
      <span>It may have expired on Meta. Ask the customer to send it again.</span></div>;
  }
  const src = mediaUrl(phone, m);
  if (type === 'image' || type === 'sticker') {
    return <a className={'conv-media-img' + (type === 'sticker' ? ' sticker' : '')}
      href={src} target="_blank" rel="noreferrer" title="Open full image">
      <img src={src} alt={media.caption || mediaLabel(m)} loading="lazy"
        onError={() => setFailed(true)} /></a>;
  }
  if (type === 'video') {
    return <video className="conv-media-video" src={src} controls preload="metadata"
      onError={() => setFailed(true)} />;
  }
  if (type === 'audio') {
    return <audio className="conv-media-audio" src={src} controls preload="metadata"
      onError={() => setFailed(true)} />;
  }
  return <div className="conv-doc">
    <span className="conv-doc-icon">▤</span>
    <span className="conv-doc-main">
      <b>{media.filename || 'Document'}</b>
      <span>{media.mimeType || 'File'}</span>
    </span>
    <span className="conv-doc-actions">
      <a href={src} target="_blank" rel="noreferrer">Open</a>
      <a href={mediaUrl(phone, m, true)}>Download</a>
    </span>
  </div>;
}
const MASTER_ACCESS_TAG = 'Master Access';
// Multi-tag display helpers: clientTags array is authoritative, legacy
// clientTag is the fallback for older API rows.
const clientTagsOf = (c) => {
  const tags = Array.isArray(c?.clientTags) ? c.clientTags.filter(Boolean) : [];
  return tags.length ? tags : (c?.clientTag ? [c.clientTag] : []);
};
const sourceLabel = (m) => outgoingSenderLabel(m);

export default function Conversations({ setNotice, user, onOpenTicket }) {
  const [list, setList] = useState([]);
  const [q, setQ] = useState('');
  const [selectedPhone, setSelectedPhone] = useState('');
  const [conv, setConv] = useState(null);
  const [replyWindow, setReplyWindow] = useState(null);
  const [draft, setDraft] = useState('');
  const [attachment, setAttachment] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tagDrafts, setTagDrafts] = useState([]);
  const [tagFilter, setTagFilter] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const isAdminMgr = user && ['admin','manager'].includes(user.role);
  const [loading, setLoading] = useState(true);
  const chatRef = useRef(null);
  const draftRef = useRef(null);
  const fileInputRef = useRef(null);
  const menuRef = useRef(null);
  const menuButtonRef = useRef(null);
  const tagDirtyRef = useRef(false);
  const selectedRef = useRef('');
  selectedRef.current = selectedPhone;

  async function loadList(query = q) {
    try {
      const r = await fetch('/api/conversations?q=' + encodeURIComponent(query));
      const d = await r.json();
      if (d.ok) setList(d.conversations || []);
      else setNotice(d.error || 'Conversations load failed');
    } catch (e) { setNotice('Conversations load failed: ' + e.message); }
    setLoading(false);
  }
  async function openConv(phone) {
    const switching = selectedRef.current !== phone;
    if (switching) { setMenuOpen(false); tagDirtyRef.current = false; clearAttachment(); }
    setSelectedPhone(phone);
    try {
      const r = await fetch('/api/conversations?phone=' + encodeURIComponent(phone));
      const d = await r.json();
      if (d.ok) { setConv(d.conversation); setReplyWindow(d.replyWindow);
        // The 15-second refresh must not wipe a tag the user is still editing
        // inside the hamburger menu.
        if (switching || !tagDirtyRef.current) {
          // Draft starts from saved tags only; suggestions are never
          // auto-assigned or pre-selected.
          setTagDrafts(clientTagsOf(d.conversation));
          setTagFilter('');
        }
        setList(x => x.map(c => c.phone === phone ? { ...c, unreadCount: 0 } : c)); }
      else setNotice(d.error || 'Conversation load failed');
    } catch (e) { setNotice('Conversation load failed: ' + e.message); }
  }
  useEffect(() => { loadList(''); }, []);
  useEffect(() => {
    const id = setInterval(() => {
      loadList();
      if (selectedRef.current) openConv(selectedRef.current);
    }, 15000);
    return () => clearInterval(id);
  }, [q]);
  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [conv?.messages?.length, selectedPhone]);
  useEffect(() => {
    const el = draftRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
  }, [draft, conv?.phone]);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false);
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  function clearAttachment() {
    setAttachment(current => {
      if (current?.previewUrl) URL.revokeObjectURL(current.previewUrl);
      return null;
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
  }
  function chooseAttachment(file) {
    if (!file) return;
    try {
      const meta = validateWhatsAppSendFile(file);
      validateWhatsAppCaption(draft);
      clearAttachment();
      setAttachment({
        file, ...meta,
        previewUrl: meta.type === 'image' ? URL.createObjectURL(file) : '',
      });
      setNotice(meta.captionSupported
        ? 'File attached. Add an optional caption in the message box, then send.'
        : 'Audio attached. Any message text will send separately after the audio.');
    } catch (e) {
      if (fileInputRef.current) fileInputRef.current.value = '';
      setNotice(e.message);
    }
  }
  useEffect(() => () => {
    if (attachment?.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
  }, [attachment?.previewUrl]);

  async function send() {
    if ((!draft.trim() && !attachment) || !selectedPhone) return;
    try {
      if (attachment) validateWhatsAppCaption(draft);
    } catch (e) { setNotice(e.message); return; }
    setBusy(true);
    try {
      let r;
      if (attachment) {
        const form = new FormData();
        form.append('phone', selectedPhone);
        form.append('caption', draft.trim());
        form.append('file', attachment.file, attachment.filename);
        r = await fetch('/api/conversations', { method: 'POST', body: form });
      } else {
        r = await fetch('/api/conversations', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phone: selectedPhone, message: draft.trim() }) });
      }
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Send failed'); }
      else {
        const sentFile = attachment;
        setDraft(''); clearAttachment();
        setConv(d.conversation); setReplyWindow(d.replyWindow);
        setNotice((sentFile ? 'WhatsApp file sent to customer. ' : 'WhatsApp message sent. ') +
          (conv?.paused
            ? 'Siya AI remains paused until Resume AI is clicked.'
            : 'Siya AI remains active; both of you can reply in this chat.'));
        loadList();
      }
    } catch (e) { setNotice('Send failed: ' + e.message); }
    setBusy(false);
  }
  async function postAction(body, okMsg) {
    setBusy(true);
    try {
      const r = await fetch('/api/conversations', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (!d.ok) setNotice(d.error || 'Action failed');
      else {
        setConv(d.conversation); setReplyWindow(d.replyWindow); setNotice(okMsg); loadList();
        if (body.action === 'tag') {
          tagDirtyRef.current = false;
          setTagDrafts(clientTagsOf(d.conversation));
        }
        setMenuOpen(false);
      }
    } catch (e) { setNotice('Action failed: ' + e.message); }
    setBusy(false);
  }
  async function deleteConv() {
    if (!conv || !isAdminMgr) return;
    setMenuOpen(false);
    const label = `${conv.name || 'WhatsApp Customer'} (${conv.phone})`;
    const savedTags = clientTagsOf(conv);
    if (!window.confirm(`Delete chat history with ${label}?\n\nThis clears messages, unread count, preview and media references only. The client tags${savedTags.length ? ` (${savedTags.join(', ')})` : ''}, AI pause/takeover and greeting state will remain. Tickets, AWB Master rows, AI token usage and audit history will NOT be deleted.\n\nThis cannot be undone.`)) return;
    setBusy(true);
    try {
      const r = await fetch('/api/conversations', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete', phone: conv.phone }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Delete chat history failed'); return; }
      setConv(d.conversation); setReplyWindow(d.replyWindow); setDraft(''); clearAttachment();
      setList(x => x.map(c => c.phone === conv.phone
        ? { ...c, unreadCount: 0, lastMessageAt: '', lastMessagePreview: '',
            lastMessageDirection: '', lastMessageStatus: '', lastMessageSource: '', lastMessageSenderLabel: '', messageCount: 0,
            clientTags: clientTagsOf(d.conversation),
            clientTag: d.conversation.clientTag || c.clientTag || '' }
        : c));
      const remainingTags = clientTagsOf(d.conversation);
      setNotice(`Chat history deleted: ${label}. Client tags remain${remainingTags.length ? ': ' + remainingTags.join(', ') : ''}.`);
    } catch (e) { setNotice('Delete chat history failed: ' + e.message); }
    finally { setBusy(false); }
  }
  const windowOpen = replyWindow?.open;
  return (
    <div className={'conv-wrap' + (selectedPhone ? ' has-selected' : '')}>
      <div className="conv-list card">
        <div className="card-head conv-list-head"><h2>Conversations</h2>
          <button className="btn ghost" onClick={() => loadList()}>↻ Refresh</button></div>
        <input className="conv-search" placeholder="Search name / phone / AWB..." value={q}
          onChange={e => { setQ(e.target.value); loadList(e.target.value); }} />
        <div className="conv-items">
          {loading && <p className="small">Loading conversations...</p>}
          {!loading && list.length === 0 && <p className="small">No WhatsApp conversations yet.</p>}
          {list.map(c => (
            <button key={c.phone}
              className={'conv-item' + (c.phone === selectedPhone ? ' sel' : '')}
              onClick={() => openConv(c.phone)}>
              <span className="avatar">{initials(c.name)}</span>
              <span className="conv-item-main">
                <b>{c.name || 'WhatsApp Customer'}</b>
                <span className="conv-phone">{c.phone}
                  {clientTagsOf(c).map(tag => (
                    <span key={tag} className="badge open conv-list-tag">{tag}</span>))}
                  {c.aiPaused ? ' · AI paused' : ''}</span>
                <span className="conv-preview">
                  {c.lastMessageDirection === 'out' && (
                    <span title={c.lastMessageStatus || 'sent'}
                      className={'conv-ticks conv-preview-ticks' +
                        (c.lastMessageStatus === 'read' ? ' conv-read' : '') +
                        (c.lastMessageStatus === 'failed' ? ' conv-failed' : '')}>
                      {ticks({ direction: 'out', status: c.lastMessageStatus })}
                    </span>)}
                  <span>{c.lastMessageDirection === 'out' && c.lastMessageSenderLabel
                    ? c.lastMessageSenderLabel + ': ' : ''}{c.lastMessagePreview || ''}</span>
                </span>
              </span>
              <span className="conv-item-side">
                <span className={'conv-time' + (c.unreadCount > 0 ? ' conv-time-unread' : '')}>
                  {fmtTime(c.lastMessageAt)}
                </span>
                {c.unreadCount > 0 && <span className="conv-unread">{c.unreadCount}</span>}
              </span>
            </button>))}
        </div>
      </div>

      <div className="conv-chat card">
        {!conv && <div className="conv-empty">
          <h2>Select a client</h2>
          <p className="small">Choose a conversation from the list to read the last 200 WhatsApp messages and reply.</p>
        </div>}
        {conv && <>
          <div className="conv-head">
            <button className="btn ghost conv-back" onClick={() => { setMenuOpen(false); clearAttachment(); setSelectedPhone(''); setConv(null); }}>← Back</button>
            <span className="avatar">{initials(conv.name)}</span>
            <div className="conv-head-main">
              <b>{conv.name || 'WhatsApp Customer'}</b>
              <div className="conv-head-meta">
                <span>{conv.phone}</span>
                <span>Last {(conv.messages || []).length} messages</span>
                {clientTagsOf(conv).length
                  ? clientTagsOf(conv).map(tag => (
                      <span key={tag} className="badge open conv-tag-chip">Client: {tag}</span>))
                  : <span>Untagged / Walk-in</span>}
                <span>{conv.paused ? 'AI paused (human takeover)' : 'AI active'}</span>
              </div>
            </div>
            <span className={'badge conv-window-badge ' + (windowOpen ? 'open' : 'delivery-failed')}>
              {windowOpen ? 'Reply window open' : 'Template required'}
            </span>
            <div className="conv-menu-wrap" ref={menuRef}>
              <button ref={menuButtonRef} type="button" className="conv-menu-button"
                aria-label="Conversation options" aria-haspopup="true"
                aria-expanded={menuOpen} aria-controls="conversation-options-menu"
                title="Conversation options" onClick={() => setMenuOpen(open => !open)}>
                <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
              </button>
              {menuOpen && (
                <div id="conversation-options-menu" className="conv-menu-panel"
                  role="dialog" aria-label="Conversation options">
                  <section className="conv-menu-section" aria-labelledby="conv-menu-tag-title">
                    <h3 id="conv-menu-tag-title">Client tags</h3>
                    {isAdminMgr ? <>
                      <p className="small conv-menu-note">
                        Select every client this chat represents. Master Access can
                        raise complaints for any client AWB. Status is shared with
                        everyone; tags control complaint tickets only.
                      </p>
                      {tagDrafts.length > 0 && (
                        <div className="conv-selected-tags" aria-label="Selected client tags">
                          {tagDrafts.map(tag => (
                            <span key={tag} className="chip conv-selected-tag">
                              {tag}
                              <button type="button" aria-label={'Remove tag ' + tag}
                                title={'Remove tag ' + tag}
                                onClick={() => { tagDirtyRef.current = true;
                                  setTagDrafts(tagDrafts.filter(t => t !== tag)); }}>×</button>
                            </span>))}
                        </div>)}
                      <input className="conv-tag-filter" type="search"
                        aria-label="Filter client tags" placeholder="Filter clients..."
                        value={tagFilter} onChange={e => setTagFilter(e.target.value)} />
                      <div className="conv-tag-options" role="group" aria-label="Client tag options">
                        {[MASTER_ACCESS_TAG,
                          ...(conv.clientOptions || []).filter(o => o !== MASTER_ACCESS_TAG)]
                          .filter(o => !tagFilter.trim() ||
                            o.toLowerCase().includes(tagFilter.trim().toLowerCase()))
                          .map(option => {
                            const suggestion = (conv.suggestedTags || [])
                              .find(x => x.clientTag === option);
                            const checked = tagDrafts.includes(option);
                            return (
                              <label key={option}
                                className={'conv-tag-option' + (checked ? ' checked' : '')}>
                                <input type="checkbox" checked={checked}
                                  onChange={() => { tagDirtyRef.current = true;
                                    setTagDrafts(checked
                                      ? tagDrafts.filter(t => t !== option)
                                      : [...tagDrafts, option]); }} />
                                <span>{option}</span>
                                {option === MASTER_ACCESS_TAG &&
                                  <small>Complaints for any client</small>}
                                {suggestion && <small>Suggested · {suggestion.count} AWB{suggestion.count === 1 ? '' : 's'}</small>}
                              </label>);
                          })}
                      </div>
                      {(conv.suggestedTags || []).length > 0 && (
                        <div className="conv-menu-suggestions">
                          <span>Suggested from AWB Master:</span>
                          {(conv.suggestedTags || []).map(x => {
                            const selected = tagDrafts.includes(x.clientTag);
                            return (
                              <button key={x.clientTag} type="button"
                                className={'chip' + (selected ? ' chip-selected' : '')}
                                aria-pressed={selected}
                                onClick={() => { tagDirtyRef.current = true;
                                  setTagDrafts(selected
                                    ? tagDrafts.filter(t => t !== x.clientTag)
                                    : [...tagDrafts, x.clientTag]); }}>
                                {x.clientTag} ({x.count})
                              </button>);
                          })}
                        </div>)}
                      <button type="button" className="btn conv-menu-action" disabled={busy}
                        onClick={() => postAction(
                          { action: 'tag', phone: conv.phone, clientTags: tagDrafts },
                          tagDrafts.length ? 'Client tags saved: ' + tagDrafts.join(', ')
                            : 'Client tags removed.')}>
                        Save tags
                      </button>
                    </> : <p className="small conv-menu-note">
                      {clientTagsOf(conv).length
                        ? 'Tagged clients: ' + clientTagsOf(conv).join(', ')
                        : 'Untagged / Walk-in'}
                      {' · '}Tag change: Admin/Manager only
                    </p>}
                  </section>

                  <section className="conv-menu-section" aria-labelledby="conv-menu-ai-title">
                    <h3 id="conv-menu-ai-title">Siya AI</h3>
                    <p className="small conv-menu-note">
                      {conv.paused
                        ? 'AI is paused. You can still send messages; click Resume AI to re-enable Siya AI.'
                        : 'AI is active. You and Siya AI can both send messages in this chat. Sending manually will not pause AI.'}
                    </p>
                    <button type="button" className="btn conv-menu-action" disabled={busy}
                      onClick={() => postAction(
                        { action: 'ai-toggle', phone: conv.phone, enabled: Boolean(conv.paused) },
                        conv.paused ? 'Siya AI resumed for this chat.'
                          : 'Human takeover: Siya AI paused for this chat.')}>
                      {conv.paused ? 'Resume AI' : 'Pause AI / Take over'}
                    </button>
                  </section>

                  <section className="conv-menu-section" aria-labelledby="conv-menu-tickets-title">
                    <h3 id="conv-menu-tickets-title">Linked tickets</h3>
                    {(conv.ticketLinks || []).length > 0 ? (
                      <div className="conv-menu-tickets">
                        {(conv.ticketLinks || []).slice(0, 6).map(t => (
                          <button key={t.id} type="button" className="conv-menu-ticket"
                            disabled={!onOpenTicket}
                            onClick={() => { setMenuOpen(false); onOpenTicket?.(t); }}>
                            <span><b>{t.id}</b><small>{t.awb || 'AWB pending'}</small></span>
                            <span className="conv-menu-ticket-status">
                              {t.aiResolvedBySiya ? 'Resolved by Siya AI' : (t.status || 'Open')}
                            </span>
                          </button>))}
                      </div>
                    ) : <p className="small conv-menu-note">No linked tickets.</p>}
                  </section>

                  {isAdminMgr && (
                    <section className="conv-menu-section conv-menu-danger"
                      aria-labelledby="conv-menu-danger-title">
                      <h3 id="conv-menu-danger-title">Chat history</h3>
                      <p className="small conv-menu-note">
                        Deletes messages only. The client tags will remain.
                      </p>
                      <button type="button" className="btn danger conv-menu-action"
                        disabled={busy} onClick={deleteConv}>
                        Delete chat history
                      </button>
                    </section>)}
                </div>)}
            </div>
          </div>
          <div className="conv-messages" ref={chatRef}>
            {(conv.messages || []).map((m, i, messages) => {
              const showDate = i === 0 ||
                istDateKey(m.at) !== istDateKey(messages[i - 1]?.at);
              const label = sourceLabel(m);
              return (
                <Fragment key={(m.id || 'm') + '-' + i}>
                  {showDate && (
                    <div className="conv-date-separator">
                      <span>{fmtDateSeparator(m.at)}</span>
                    </div>)}
                  <div className={'conv-bubble ' + (m.direction === 'out' ? 'out' : 'in')}>
                    {label && <div className={'conv-source conv-source-' + senderKind(m)}>{label}</div>}
                    {(m.media || ['image','document','video','audio','sticker'].includes(m.type)) &&
                      <MediaBubble phone={conv.phone} m={m} />}
                    {m.text && !isPlaceholder(m) && <div className="conv-text">{m.text}</div>}
                    <div className="conv-meta">
                      {m.ticketId && <span className="conv-ticket-ref">{m.ticketId}</span>}
                      <span>{fmtBubbleTime(m.at)}</span>
                      {m.direction === 'out' && (
                        <span title={m.status || 'sent'}
                          className={'conv-ticks' +
                            (m.status === 'read' ? ' conv-read' : '') +
                            (m.status === 'failed' ? ' conv-failed' : '')}>
                          {ticks(m)}
                        </span>)}
                    </div>
                  </div>
                </Fragment>
              );
            })}
            {(conv.messages || []).length === 0 && (
              <div className="conv-empty-chat">No messages in this conversation yet.</div>)}
          </div>
          {!windowOpen && <p className="small conv-window-note">
            24-hour WhatsApp reply window is closed (last customer message{' '}
            {replyWindow?.lastIncomingAt ? fmtTime(replyWindow.lastIncomingAt) : 'never'}).
            Free-text reply is disabled — an approved template message is required.
          </p>}
          <div className="conv-reply">
            {attachment && (
              <div className="conv-attachment-preview">
                {attachment.previewUrl
                  ? <img src={attachment.previewUrl} alt="" />
                  : <span className="conv-attachment-icon"><PaperclipIcon /></span>}
                <span className="conv-attachment-main">
                  <b>{attachment.filename}</b>
                  <small>
                    {attachment.label} · {formatFileSize(attachment.size)}
                    {attachment.captionSupported
                      ? ' · Caption optional in message box'
                      : ' · Message text sends separately after audio'}
                  </small>
                </span>
                <button type="button" className="conv-attachment-remove"
                  aria-label={'Remove attached file ' + attachment.filename}
                  title="Remove attached file" disabled={busy}
                  onClick={clearAttachment}>×</button>
              </div>)}
            <div className="conv-composer-row">
              <input ref={fileInputRef} type="file" className="conv-file-input"
                accept={WHATSAPP_SEND_ACCEPT} aria-hidden="true" tabIndex={-1}
                onChange={e => chooseAttachment(e.target.files?.[0])} />
              <button type="button" className="conv-attach-button"
                aria-label="Attach file" title="Attach file"
                disabled={!windowOpen || busy}
                onClick={() => fileInputRef.current?.click()}>
                <PaperclipIcon /><span>Attach</span>
              </button>
              <div className="conv-composer-pill">
                <textarea ref={draftRef} rows={1}
                  aria-label={attachment ? 'WhatsApp caption or message' : 'WhatsApp message'}
                  placeholder={!windowOpen
                    ? 'Reply window closed — template required'
                    : attachment
                      ? (attachment.captionSupported ? 'Add a caption (optional)' : 'Message (optional)')
                      : 'Message'}
                  value={draft} disabled={!windowOpen || busy}
                  onChange={e => setDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                  }} />
              </div>
              <button type="button"
                className={'conv-send-button' + ((draft.trim() || attachment) ? ' ready' : '')}
                aria-label={busy ? 'Sending message' : attachment ? 'Send attached file' : 'Send message'}
                title={windowOpen ? (attachment ? 'Send attached file' : 'Send message')
                  : 'Reply window closed — template required'}
                disabled={!windowOpen || busy || (!draft.trim() && !attachment)} onClick={send}>
                {busy ? <span className="conv-send-spinner" aria-hidden="true" /> : <SendIcon />}
              </button>
            </div>
          </div>
        </>}
      </div>
    </div>
  );
}
