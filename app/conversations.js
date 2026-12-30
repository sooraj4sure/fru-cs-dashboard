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
  if (m.status === 'read') return '✓✓ Read';
  if (m.status === 'delivered') return '✓✓ Delivered';
  return '✓ Sent';
};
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
        <div className="card-head"><h2>Conversations</h2>
          <button className="btn ghost" onClick={() => loadList()}>↻ Refresh</button></div>
        <p className="small">WhatsApp chats, last 30 messages per client. Visible to all team members.</p>
        <input placeholder="Search name / phone / AWB..." value={q}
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
                <span className="small">{c.phone}</span>
                <span className="conv-preview">{c.lastMessagePreview || ''}</span>
                {c.awbs?.length > 0 && <span className="small">AWB: {c.awbs.slice(0, 3).join(', ')}</span>}
              </span>
              <span className="conv-item-side">
                <span className="small">{fmtTime(c.lastMessageAt)}</span>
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
              <div className="small">{conv.phone}
                {conv.awbs?.length ? ' · AWB: ' + conv.awbs.slice(0, 3).join(', ') : ''}
                {' · Last '}{(conv.messages || []).length} messages</div>
            </div>
            <span className={'badge ' + (windowOpen ? 'open' : 'delivery-failed')}>
              {windowOpen ? 'Reply window open' : 'Template required'}
            </span>
          </div>
          <div className="conv-messages" ref={chatRef}>
            {(conv.messages || []).map((m, i) => (
              <div key={(m.id || 'm') + '-' + i}
                className={'conv-bubble ' + (m.direction === 'out' ? 'out' : 'in')}>
                <div className="conv-text">{m.text}</div>
                <div className="conv-meta">
                  {sourceLabel(m)}{fmtTime(m.at)}
                  {m.direction === 'out' && <> · <span className={m.status === 'read' ? 'conv-read' : ''}>{ticks(m)}</span></>}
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
              {busy ? 'Sending...' : 'Send'}
            </button>
          </div>
        </>}
      </div>
    </div>
  );
}
