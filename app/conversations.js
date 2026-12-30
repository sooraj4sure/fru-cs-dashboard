'use client';
import { useEffect, useRef, useState } from 'react';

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
const sourceLabel = (m) => m.direction === 'in' ? ''
  : m.source === 'auto' ? 'Auto reply · '
  : m.source === 'ask_awb' ? 'Ask AWB · ' : 'Agent · ';

export default function Conversations({ setNotice }) {
  const [list, setList] = useState([]);
  const [q, setQ] = useState('');
  const [selectedPhone, setSelectedPhone] = useState('');
  const [conv, setConv] = useState(null);
  const [replyWindow, setReplyWindow] = useState(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const chatRef = useRef(null);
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
    setSelectedPhone(phone);
    try {
      const r = await fetch('/api/conversations?phone=' + encodeURIComponent(phone));
      const d = await r.json();
      if (d.ok) { setConv(d.conversation); setReplyWindow(d.replyWindow);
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

  async function send() {
    if (!draft.trim() || !selectedPhone) return;
    setBusy(true);
    try {
      const r = await fetch('/api/conversations', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: selectedPhone, message: draft.trim() }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Send failed'); }
      else {
        setDraft(''); setConv(d.conversation); setReplyWindow(d.replyWindow);
        setNotice('WhatsApp message sent to customer.');
        loadList();
      }
    } catch (e) { setNotice('Send failed: ' + e.message); }
    setBusy(false);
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
                <span className="conv-phone">{c.phone}</span>
                <span className="conv-preview">{c.lastMessagePreview || ''}</span>
              </span>
              <span className="conv-item-side">
                <span className="conv-time">{fmtTime(c.lastMessageAt)}</span>
                {c.unreadCount > 0 && <span className="conv-unread">{c.unreadCount}</span>}
              </span>
            </button>))}
        </div>
      </div>

      <div className="conv-chat card">
        {!conv && <div className="conv-empty">
          <h2>Select a client</h2>
          <p className="small">Choose a conversation from the list to read the last 30 WhatsApp messages and reply.</p>
        </div>}
        {conv && <>
          <div className="conv-head">
            <button className="btn ghost conv-back" onClick={() => { setSelectedPhone(''); setConv(null); }}>← Back</button>
            <span className="avatar">{initials(conv.name)}</span>
            <div style={{ flex: 1 }}>
              <b>{conv.name || 'WhatsApp Customer'}</b>
              <div className="small">{conv.phone}{' · Last '}{(conv.messages || []).length} messages</div>
            </div>
            <span className={'badge ' + (windowOpen ? 'open' : 'delivery-failed')}>
              {windowOpen ? 'Reply window open' : 'Template required'}
            </span>
          </div>
          <div className="conv-messages" ref={chatRef}>
            {(conv.messages || []).map((m, i) => (
              <div key={(m.id || 'm') + '-' + i}
                className={'conv-bubble ' + (m.direction === 'out' ? 'out' : 'in')}>
                {(m.media || ['image','document','video','audio','sticker'].includes(m.type)) &&
                  <MediaBubble phone={conv.phone} m={m} />}
                {m.text && !isPlaceholder(m) && <div className="conv-text">{m.text}</div>}
                <div className="conv-meta">
                  {sourceLabel(m)}{fmtTime(m.at)}
                  {m.direction === 'out' && <> <span title={m.status || 'sent'}
                    className={'conv-ticks' + (m.status === 'read' ? ' conv-read' : '')}>{ticks(m)}</span></>}
                  {m.ticketId ? ' · ' + m.ticketId : ''}
                </div>
              </div>))}
            {(conv.messages || []).length === 0 && <p className="small">No messages in this conversation yet.</p>}
          </div>
          {!windowOpen && <p className="small conv-window-note">
            24-hour WhatsApp reply window is closed (last customer message{' '}
            {replyWindow?.lastIncomingAt ? fmtTime(replyWindow.lastIncomingAt) : 'never'}).
            Free-text reply is disabled — an approved template message is required.
          </p>}
          <div className="conv-reply">
            <textarea rows={2} placeholder={windowOpen ? 'Type a WhatsApp reply...' : 'Reply window closed — template required'}
              value={draft} disabled={!windowOpen || busy}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
            <button className="btn primary" disabled={!windowOpen || busy || !draft.trim()} onClick={send}>
              {busy ? '…' : '➤ Send'}
            </button>
          </div>
        </>}
      </div>
    </div>
  );
}
