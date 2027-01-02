'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import BookingForm from './booking-form';
import AwbMaster from './awb-master';
import Conversations from './conversations';
import { classifyTicketLogEntry, filterTicketLogEntries, isOwnershipMismatchTag, ticketHasOwnershipMismatch } from '../lib/ticket-log';
import { isProactiveTicket, ticketMatchesQueueFilter, ticketQueueCounts, ticketQueueSection, PROACTIVE_TICKET_LABEL } from '../lib/ticket-sections';
import { ticketRecipientLine, canCloseTicket, CLOSE_NEEDS_REPLY_MESSAGE, hasReopenedTag } from '../lib/ticket-lifecycle';

const CATEGORIES = ['Pickup','NDR / Address','Delay / Stuck','Not Delivered','RTO / Return','COD / Payment','Damage / Lost','Tracking / Status','Booking / New Shipment','Address Change / Cancellation','Invoice / Billing','General Support'];
const PARTNERS = ['Delhivery','Xpressbees','DTDC','Blue Dart','In-house','Other'];
const SERVICE_TYPES = ['C2C','B2B','B2C'];
const ASK_AWB = 'Hello, thank you for contacting FR U Logistics. Please share your airway bill / AWB number so our support team can check your shipment and help you.';
const presets = [
  ['NDR + AWB', 'Address sahi hai, dobara bhejo. AWB 1234567890123'],
  ['Pickup missed', 'Pickup wala aaya hi nahi, aaj pickup karwana hai'],
  ['No AWB', 'Mera parcel delay ho gaya hai, kab milega?'],
  ['COD query', 'COD remittance kab milega? AWB 9876543210987'],
];
const initials = (name='?') => name.split(' ').filter(Boolean).slice(0,2).map(w=>w[0].toUpperCase()).join('') || '?';
const timeAgo = (iso) => { if(!iso) return ''; const m=Math.max(0,Math.floor((Date.now()-new Date(iso))/60000)); if(m<1) return 'just now'; if(m<60) return m+'m ago'; const h=Math.floor(m/60); if(h<24) return h+'h ago'; return Math.floor(h/24)+'d ago'; };
const ageHours = (iso) => iso ? Math.floor((Date.now()-new Date(iso))/3600000) : 0;
const windowLeft = (iso) => { if(!iso) return ''; const ms=new Date(iso)-Date.now(); if(ms<=0) return 'Reply window closed - template needed'; return `Reply window: ${Math.floor(ms/3600000)}h ${Math.floor(ms%3600000/60000)}m left`; };
const stageOf = (t) => t.status==='Sent'||t.status==='Closed' ? 4 : t.status==='Waiting for AWB' ? 2 : 3;


const cleanSubject = (v) => String(v || '').replace(/^(\s*subject\s*:\s*)+/i, '').trim();
const fmtDate = (v) => { if(!v) return ''; const d=new Date(v); return isNaN(d) ? String(v) : d.toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}); };
const fmtDateTime = (v) => { if(!v) return ''; const d=new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-IN',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}); };
const CHART_COLORS = ['#4a6b8a','#6b8560','#a3823d','#7d93ab','#8c6a5d','#5d7f8a'];

function CountUp({ value }) {
  const [shown, setShown] = useState(0);
  const prev = useRef(0);
  useEffect(() => {
    const target = Number(value) || 0, from = prev.current, t0 = performance.now(), dur = 750;
    let raf;
    const tick = (now) => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      setShown(Math.round(from + (target - from) * e)); if (k < 1) raf = requestAnimationFrame(tick); else prev.current = target; };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span>{shown}</span>;
}
function Sparkline({ data }) {
  const w = 132, h = 30, max = Math.max(1, ...data);
  const pts = data.map((v, i) => [data.length > 1 ? i * (w / (data.length - 1)) : 0, h - 3 - (v / max) * (h - 7)]);
  const line = pts.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ');
  return (<svg className="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
    <polygon points={`0,${h} ${line} ${w},${h}`} />
    <polyline points={line} style={{ '--dash': 340 }} />
  </svg>);
}
function CategoryBars({ data }) {
  const max = Math.max(1, ...data.map(d => d.value));
  return (<div>{data.map((d, i) => (
    <div className="bar-row" key={d.label}><span title={d.label}>{d.label}</span>
      <div className="bar-track"><div className={'bar-fill' + (i % 3 === 1 ? ' alt' : i % 3 === 2 ? ' warn' : '')}
        style={{ width: (d.value / max * 100) + '%', transitionDelay: (i * 55) + 'ms' }} /></div>
      <b>{d.value}</b></div>))}</div>);
}
function ChannelDonut({ data }) {
  const total = data.reduce((a, d) => a + d.value, 0), R = 52, C = 2 * Math.PI * R;
  let acc = 0;
  const segs = data.map((d, i) => { const frac = total ? d.value / total : 0;
    const seg = { ...d, color: CHART_COLORS[i % CHART_COLORS.length], dash: frac * C, offset: -acc * C }; acc += frac; return seg; });
  return (<div className="donut-wrap">
    <div className="donut-center">
      <svg className="donut" width="132" height="132" viewBox="0 0 132 132" aria-hidden="true">
        <circle cx="66" cy="66" r={R} stroke="#e7edf3" strokeDasharray={`${C} ${C}`} />
        {segs.filter(d => d.value > 0).map(d => (
          <circle key={d.label} cx="66" cy="66" r={R} stroke={d.color}
            strokeDasharray={`${Math.max(0, d.dash - 2.5)} ${C}`} strokeDashoffset={d.offset} />))}
      </svg>
      <div className="donut-total"><div><b><CountUp value={total} /></b><br /><span>tickets</span></div></div>
    </div>
    <div className="donut-legend">{segs.map(d => (
      <div key={d.label}><span className="dot" style={{ background: d.color }} />{d.label} · <b>{d.value}</b>
        <span className="small"> ({total ? Math.round(d.value / total * 100) : 0}%)</span></div>))}</div>
  </div>);
}
function Area7({ data }) {
  const w = 520, h = 168, padL = 26, padB = 24, padT = 14;
  const max = Math.max(1, ...data.map(d => d.value));
  const x = i => padL + i * ((w - padL - 12) / Math.max(1, data.length - 1));
  const y = v => padT + (1 - v / max) * (h - padT - padB);
  const line = data.map((d, i) => `${x(i).toFixed(1)},${y(d.value).toFixed(1)}`).join(' ');
  return (<svg className="area-chart" viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Tickets created in last 7 days">
    {[0, .5, 1].map(f => <line key={f} className="grid-line" x1={padL} x2={w - 8}
      y1={y(max * f)} y2={y(max * f)} />)}
    {[0, .5, 1].map(f => <text key={'t' + f} x={padL - 6} y={y(max * f) + 3} textAnchor="end">{Math.round(max * f)}</text>)}
    <polygon className="area-fill" points={`${padL},${h - padB} ${line} ${x(data.length - 1)},${h - padB}`} />
    <polyline className="area-line" points={line} style={{ '--dash': 900 }} />
    {data.map((d, i) => (<g key={d.label}>
      <circle className="pt" cx={x(i)} cy={y(d.value)} r="4" style={{ animationDelay: (350 + i * 110) + 'ms' }} />
      <text x={x(i)} y={y(d.value) - 9} textAnchor="middle" fontWeight="700" fill="#3a5874">{d.value}</text>
      <text x={x(i)} y={h - 7} textAnchor="middle">{d.label}</text></g>))}
  </svg>);
}
function ShipmentTimeline({ shipment }) {
  const st = String(shipment?.status || '').toLowerCase();
  const problem = /ndr|undelivered|failed|rto|return|lost|damage|exception/.test(st);
  let stage = 1;
  if (/delivered/.test(st) && !problem) stage = 4;
  else if (/out for delivery/.test(st)) stage = 3;
  else if (/transit|dispatch|shipped|picked|hub|facility|reached/.test(st)) stage = 2;
  const labels = ['Booked', 'In transit', 'Out for delivery', problem ? 'Needs attention' : 'Delivered'];
  return (<div className="ship-timeline">{labels.map((label, i) => {
    const n = i + 1, cls = problem && n === 4 ? 'problem' : n < stage || (n === stage && stage === 4) ? 'done' : n === stage ? 'current' : '';
    return (<div key={label} className={'ship-node ' + cls}>
      <div className="ship-dot">{cls === 'done' ? '✓' : cls === 'problem' ? '!' : n}</div>{label}</div>);
  })}</div>);
}

const deliveryBadge = (t) => {
  if (!t?.deliveryStatus) return null;
  const map = { sent:['Sent ✓','badge'], delivered:['Delivered ✓✓','badge open'],
    read:['Read ✓✓','badge delivery-read'], failed:['Failed','badge delivery-failed'] };
  const [label, cls] = map[t.deliveryStatus] || [t.deliveryStatus, 'badge'];
  return <span className={cls} title={t.deliveryStatus==='failed' ? (t.deliveryError||'Delivery failed') : ('WhatsApp ' + t.deliveryStatus + (t.deliveryStatusAt ? ' · ' + new Date(t.deliveryStatusAt).toLocaleString() : ''))}>{label}{t.deliveryStatus==='failed' && t.deliveryError ? ': ' + t.deliveryError : ''}</span>;
};

function WhatsAppFormattedText({ text }) {
  const parts = String(text || '').split(/(\*[^*\n]+\*)/g);
  return <>{parts.map((part, i) => part.startsWith('*') && part.endsWith('*') && part.length > 2
    ? <b key={i}>{part.slice(1, -1)}</b> : <span key={i}>{part}</span>)}</>;
}
function TicketConversationLog({ ticket }) {
  const entries = filterTicketLogEntries(ticket);
  if (!entries.length) return null;
  const target = ticket.awb && ticket.awb !== 'AWB pending' ? ticket.awb : '';
  return (<div className="ticket-log-wrap">
    <b>Conversation log{target ? ` — AWB ${target} only` : ' — this query only'}</b>
    <div className="ticket-log" aria-label="Ticket conversation log">
      {entries.map((m, i) => {
        const meta = classifyTicketLogEntry(m, ticket);
        const delivery = m.deliveryStatus || m.status ||
          (m.messageId && ticket.outgoingMessageId === m.messageId ? ticket.deliveryStatus : '');
        if (meta.kind === 'system') return (
          <div className="ticket-log-system" key={m.messageId || i}>
            <span>{m.text}{m.at ? ` · ${fmtDateTime(m.at)}` : ''}</span>
          </div>);
        return (
          <div className={'ticket-log-row ' + meta.side} key={m.messageId || i}>
            <div className={'ticket-log-bubble ' + meta.kind}>
              <div className="ticket-log-label">{meta.label}</div>
              <div className="ticket-log-text"><WhatsAppFormattedText text={m.text || m.media?.caption || `[${m.messageType || 'media'} message]`} /></div>
              <div className="ticket-log-meta">
                {m.at ? fmtDateTime(m.at) : ''}
                {meta.side === 'right' && delivery ? ` · ${delivery}${delivery === 'read' ? ' ✓✓' : delivery === 'delivered' ? ' ✓✓' : delivery === 'sent' ? ' ✓' : ''}` : ''}
              </div>
            </div>
          </div>);
      })}
    </div>
  </div>);
}

export default function Page() {
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [login, setLogin] = useState({ email:'admin@fru.local', password:'' });
  const [tab, setTab] = useState('queue');
  const [tickets, setTickets] = useState([]);
  const [users, setUsers] = useState([]);
  const [owners, setOwners] = useState({});
  const [reports, setReports] = useState(null);
  const [audit, setAudit] = useState([]);
  const [storage, setStorage] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [filter, setFilter] = useState('All');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const [drafts, setDrafts] = useState({});
  const [manualAwb, setManualAwb] = useState('');
  const [note, setNote] = useState('');
  const [sim, setSim] = useState({ name:'Demo Customer', phone:'919800000099', message:presets[0][1] });
  const [simOpen, setSimOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(true);
  const [lastUpdated, setLastUpdated] = useState('');
  const [transfer, setTransfer] = useState({ fromUserId:'', toUserId:'' });
  const [newUser, setNewUser] = useState({ name:'', email:'', password:'', role:'agent', categories:[] });
  const [deleteTransfer, setDeleteTransfer] = useState({});
  const [summary, setSummary] = useState(null);
  const [whatsappDirectSend, setWhatsappDirectSend] = useState(false);
  const [whatsappEnabled, setWhatsappEnabled] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [awbInfo, setAwbInfo] = useState(null);
  const [skippedMails, setSkippedMails] = useState(null);
  const [ignoredTickets, setIgnoredTickets] = useState([]);
  const [ignoreReason, setIgnoreReason] = useState('');
  const [restoreNotes, setRestoreNotes] = useState({});
  const [whatsappAutoAck, setWhatsappAutoAck] = useState({ enabled:false });
  const [whatsappAutoAckStats, setWhatsappAutoAckStats] = useState(null);
  const [whatsappAi, setWhatsappAi] = useState({ enabled:false });
  const [whatsappAiEnv, setWhatsappAiEnv] = useState(null);
  const [aiUsage, setAiUsage] = useState(null);
  const [aiPeriod, setAiPeriod] = useState('30d');
  useEffect(() => { if (!notice) return; const id = setTimeout(() => setNotice(''), 5200); return () => clearTimeout(id); }, [notice]);

  const isAdminMgr = user && ['admin','manager'].includes(user.role);
  const isAdmin = user?.role === 'admin';
  const userName = (id) => users.find(u=>u.id===id)?.name || (id ? id : 'Unassigned');

  async function loadAll() {
    try {
      const [tRes, uRes, sRes] = await Promise.all([fetch('/api/tickets'), fetch('/api/users'), fetch('/api/settings')]);
      const t = await tRes.json(), u = await uRes.json(), s = await sRes.json();
      if (t.tickets) { setTickets(t.tickets); setStorage(t.storage || ''); setSelectedId(cur => t.tickets.some(x=>x.id===cur) ? cur : (t.tickets.find(x=>!x.deletedAt)?.id || '')); }
      if (u.users) setUsers(u.users);
      if (s.categoryOwners) setOwners(s.categoryOwners);
      if (s.whatsappAutoAck) setWhatsappAutoAck(s.whatsappAutoAck);
      if (s.whatsappAutoAckStats) setWhatsappAutoAckStats(s.whatsappAutoAckStats);
      if (s.whatsappAi) setWhatsappAi(s.whatsappAi);
      if (s.whatsappAiEnv) setWhatsappAiEnv(s.whatsappAiEnv);
      if (s.aiUsage) setAiUsage(s.aiUsage);
      if (isAdminMgr) {
        const [rRes, aRes, wRes, skRes, igRes] = await Promise.all([fetch('/api/reports'), fetch('/api/audit'), fetch('/api/awb-master'), fetch('/api/admin/skipped-mails'), fetch('/api/admin/ignored-tickets')]);
        const r = await rRes.json(), a = await aRes.json(), w = await wRes.json().catch(()=>({})), sk = await skRes.json().catch(()=>({})), ig = await igRes.json().catch(()=>({}));
        if (sk.ok) setSkippedMails(sk);
        if (ig.ok) setIgnoredTickets(ig.tickets || []);
        if (r.ok) setReports(r);
        if (a.audit) setAudit(a.audit);
        if (w.ok) setAwbInfo({ alert: w.alert, unsolved: w.proactive?.unsolvedCount || 0, total: w.rows?.length || 0 });
      }
    } catch {}
    setLoaded(true);
    setLastUpdated(new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}));
  }
  useEffect(() => { fetch('/api/auth/me').then(r=>r.json()).then(d=>{ if(d.user) setUser(d.user); setStorage(d.storage||''); setWhatsappDirectSend(Boolean(d.whatsappDirectSend)); setWhatsappEnabled(Boolean(d.whatsappEnabled)); setAuthChecked(true); }).catch(()=>setAuthChecked(true)); }, []);
  useEffect(() => { if (user) loadAll(); }, [user?.id]);
  useEffect(() => { if (!user || !auto) return; const id=setInterval(loadAll,15000); return ()=>clearInterval(id); }, [user?.id, auto]);

  async function doLogin(e) {
    e.preventDefault(); setBusy(true);
    const r = await fetch('/api/auth/login', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(login) });
    const d = await r.json(); setBusy(false);
    if (d.ok) { setUser(d.user); setNotice('Welcome, ' + d.user.name); fetch('/api/auth/me').then(r=>r.json()).then(m=>{ setWhatsappDirectSend(Boolean(m.whatsappDirectSend)); setWhatsappEnabled(Boolean(m.whatsappEnabled)); }).catch(()=>{}); } else setNotice(d.error || 'Login failed');
  }
  async function doLogout() { await fetch('/api/auth/logout', {method:'POST'}); setUser(null); setTickets([]); }

  const counts = useMemo(() => ({
    open: tickets.filter(t=>!t.deletedAt && !t.ignoredAt && !['Closed','Sent'].includes(t.status)).length,
    waitAwb: tickets.filter(t=>!t.deletedAt && t.status==='Waiting for AWB').length,
    high: tickets.filter(t=>!t.deletedAt && t.priority==='High' && !['Closed','Sent'].includes(t.status)).length,
    unassigned: tickets.filter(t=>!t.deletedAt && !t.assigneeId && !['Closed','Sent'].includes(t.status)).length,
    mine: user ? tickets.filter(t=>!t.deletedAt && t.assigneeId===user.id && !['Closed','Sent'].includes(t.status)).length : 0,
    done: tickets.filter(t=>!t.deletedAt && ['Sent','Closed'].includes(t.status)).length,
    sent: tickets.filter(t=>!t.deletedAt && !t.ignoredAt && t.status==='Sent').length,
    closed: tickets.filter(t=>!t.deletedAt && !t.ignoredAt && t.status==='Closed').length,
    ...ticketQueueCounts(tickets),
  }), [tickets, user]);


  const chartData = useMemo(() => {
    const live = tickets.filter(t => !t.deletedAt && !t.ignoredAt);
    const open = live.filter(t => !['Closed','Sent'].includes(t.status));
    const byCategory = CATEGORIES.map(c => ({ label: c, value: open.filter(t => t.category === c).length }))
      .filter(d => d.value > 0).sort((a, b) => b.value - a.value).slice(0, 7);
    const channels = (whatsappEnabled ? ['WhatsApp','Email','Booking Form'] : ['Email','Booking Form']).map(ch => ({ label: ch,
      value: live.filter(t => ch === 'Booking Form' ? (t.source === 'Booking form' || t.channel === 'Booking Form') : t.channel === ch).length }));
    const days = [...Array(7)].map((_, i) => { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - (6 - i)); return d; });
    const perDay = (pred) => days.map(d => live.filter(t => { const c = new Date(t.createdAt);
      return c >= d && c < new Date(d.getTime() + 86400000) && pred(t); }).length);
    const last7 = days.map((d, i) => ({ label: d.toLocaleDateString('en-IN', { weekday: 'short' }), value: perDay(() => true)[i] }));
    const workload = users.map(u => ({ user: u, open: open.filter(t => t.assigneeId === u.id).length }))
      .sort((a, b) => b.open - a.open).slice(0, 6);
    return { byCategory, channels, last7, workload,
      sparkOpen: perDay(t => !['Closed','Sent'].includes(t.status)),
      sparkMine: perDay(t => user && t.assigneeId === user.id),
      sparkAwb: perDay(t => t.status === 'Waiting for AWB'),
      sparkUnassigned: perDay(t => !t.assigneeId),
      sparkHigh: perDay(t => t.priority === 'High'),
      sparkDone: perDay(t => ['Sent','Closed'].includes(t.status)) };
  }, [tickets, users, user, whatsappEnabled]);

  const visible = tickets.filter(t =>
    ticketMatchesQueueFilter(t, filter, user?.id) &&
    JSON.stringify(t).toLowerCase().includes(query.toLowerCase()));
  // Detail follows the current section, so a proactive ticket never remains
  // displayed beside Main Support (and vice versa).
  const selected = visible.find(t => t.id === selectedId) || visible[0] || null;

  async function patchTicket(t, body, msg) {
    const r = await fetch('/api/tickets', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id, ...body}) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error || 'Update failed'); return false; }
    if (d.ticket?.ignoredAt) {
      setTickets(x=>{ const rest=x.filter(y=>y.id!==t.id);
        setSelectedId(cur=>cur===t.id ? (rest.find(y=>!y.deletedAt)?.id || rest[0]?.id || '') : cur); return rest; });
    } else setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    if (msg) setNotice(msg);
    if (isAdminMgr) loadAll();
    return true;
  }
  async function ignoreTicket(t) {
    await patchTicket(t, { ignore:true, ignoreReason:ignoreReason.trim() }, 'Ticket ignored. It is removed from your queue; Admin/Manager can review it under Admin > Ignored tickets.');
    setIgnoreReason('');
  }
  async function restoreIgnored(t) {
    const note = (restoreNotes[t.id] || '').trim();
    if (!note) { setNotice('Restore note is required to add the ticket back.'); return; }
    const r = await fetch('/api/tickets', { method:'PATCH', headers:{'content-type':'application/json'},
      body:JSON.stringify({ id:t.id, restoreIgnored:true, restoreNote:note }) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error || 'Restore failed'); return; }
    setRestoreNotes(x=>({ ...x, [t.id]:'' }));
    setNotice('Ticket added back to queue with your note.');
    loadAll();
  }
  async function deleteIgnored(t) {
    if (!window.confirm(`Delete ignored ticket ${t.id} (${t.client}, AWB ${t.awb})? It will move to Trash.`)) return;
    const r = await fetch('/api/tickets', { method:'PATCH', headers:{'content-type':'application/json'},
      body:JSON.stringify({ id:t.id, deleted:true }) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error || 'Delete failed'); return; }
    setNotice('Ignored ticket moved to Trash.');
    loadAll();
  }
  async function clearTrash() {
    const count = tickets.filter(t=>t.deletedAt).length;
    if (!count) { setNotice('Trash is already empty.'); return; }
    if (!window.confirm(`Clear Trash permanently? All ${count} trashed ticket(s) will be permanently deleted. This cannot be undone. Active and ignored tickets will not be touched.`)) return;
    if (!window.confirm(`Final confirm: permanently delete ${count} trashed ticket(s)?`)) return;
    setBusy(true);
    const r = await fetch('/api/tickets/clear-trash', { method:'POST' });
    const d = await r.json(); setBusy(false);
    if (!d.ok) { setNotice(d.error || 'Clear Trash failed'); return; }
    setTickets(x=>x.filter(t=>!t.deletedAt));
    setNotice(`Trash cleared: ${d.cleared} ticket(s) permanently deleted.`);
    loadAll();
  }
  async function simulate() {
    setBusy(true);
    try {
      const r = await fetch('/api/webhooks/chatomatic', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ ...sim, message_id:'sim-'+Date.now() }) });
      const d = await r.json();
      await loadAll();
      if (d.ticketId) setSelectedId(d.ticketId);
      setNotice(d.ok ? `Ticket ${d.ticketId} | ${d.category} (${d.confidence}%) | Assignee: ${userName(d.assigneeId)} | AWB ${d.awb}` + (d.action==='ask_awb' ? ' | Ask-AWB reply ready' : '') : 'Error: ' + d.error);
    } catch(e) { setNotice('Error: '+e.message); }
    setBusy(false);
  }
  async function draftWithClaude(t) {
    setBusy(true);
    try {
      const r = await fetch('/api/claude-draft', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(t) });
      const d = await r.json();
      setNotice('Claude is drafting...');
      let i=0; const full=d.draft||'';
      const timer=setInterval(()=>{ i+=4; setDrafts(x=>({...x,[t.id]:full.slice(0,i)}));
        if(i>=full.length){ clearInterval(timer); setNotice('Draft ready ('+d.source+'). Edit it, then press Reply or Reply and Close.'); } },14);
    } catch { setNotice('Draft failed, write reply manually.'); }
    setBusy(false);
  }
  // Reply only sends (non-proactive -> Sent). Reply and Close sends
  // first and closes only on send success; a failure leaves the ticket
  // open and unclosed. Close ticket alone needs a substantive reply
  // already sent (server enforces; proactive exempt).
  async function sendReply(t, closeAfterReply = false) {
    const msg = drafts[t.id] || '';
    if (!msg.trim()) { setNotice('First draft or write the reply, then send.'); return; }
    if (t.channel==='WhatsApp' && !whatsappDirectSend) {
      const opened = window.open('https://wa.me/'+String(t.phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(msg),'_blank');
      if (!opened) { setNotice('WhatsApp could not be opened, so the reply was not recorded' + (closeAfterReply ? ' and the ticket was not closed.' : '.')); return; }
      const ok = await patchTicket(t, { manualReply:true, sentMessage:msg, closeAfterReply },
        closeAfterReply
          ? 'Manual mode: WhatsApp opened prefilled — press send in WhatsApp. Ticket closed in dashboard.'
          : 'Manual mode: WhatsApp opened with final edited message prefilled. Press send in WhatsApp. Ticket moved to Sent.');
      if (ok) setDrafts(x=>({ ...x, [t.id]:'' }));
      return;
    }
    setBusy(true);
    try {
      const r = await fetch('/api/tickets/reply', { method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({ id:t.id, message:msg, closeAfterReply }) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error || 'Reply failed. Ticket was not closed.'); return; }
      setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
      setDrafts(x=>({ ...x, [t.id]:'' }));
      if (d.mode==='meta-whatsapp-sent') setNotice(closeAfterReply ? 'WhatsApp reply sent and ticket closed.' : 'WhatsApp message sent directly to customer from dashboard. Ticket moved to Sent.');
      else if (['n8n-email-sent','zoho-smtp-sent'].includes(d.mode)) setNotice(closeAfterReply ? 'Email reply sent and ticket closed.' : 'Email reply sent directly to customer. Ticket moved to Sent.');
      else if (t.channel==='Email') { window.open('mailto:'+(t.email||'')+'?subject='+encodeURIComponent('Re: '+(cleanSubject(t.subject)||'FR U Logistics support '+t.awb))+'&body='+encodeURIComponent(msg),'_blank');
        setNotice('Email opened prefilled. Press send in mail app, then Close ticket. (Connect email sender for auto-send.)'); }
      else setNotice(closeAfterReply ? 'Reply recorded in ticket log and ticket closed.' : 'Reply recorded in ticket log' + (isProactiveTicket(t) ? '.' : '. Ticket moved to Sent.'));
    } catch(e) { setNotice('Reply failed: ' + e.message + (closeAfterReply ? ' Ticket was not closed.' : '')); }
    setBusy(false);
  }
  async function closeTicket(t) {
    await patchTicket(t, { closeTicket:true }, 'Ticket closed. Good work!');
  }
  async function reopenTicket(t) {
    await patchTicket(t, { reopenTicket:true }, 'Ticket reopened.');
  }
  async function askAwb(t) {
    if (t.channel==='Email') {
      const r = await fetch('/api/tickets/reply', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id,message:ASK_AWB,kind:'ask_awb'}) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error); return; }
      setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
      if (['n8n-email-sent','zoho-smtp-sent'].includes(d.mode)) setNotice('Ask-AWB email sent directly to customer.');
      else { window.open('mailto:'+(t.email||'')+'?subject='+encodeURIComponent('Re: '+(cleanSubject(t.subject)||'FR U Logistics support'))+'&body='+encodeURIComponent(ASK_AWB),'_blank');
        setNotice('Ask-AWB email opened prefilled. Press send in mail app.'); }
      return;
    }
    if (!whatsappDirectSend) {
      window.open('https://wa.me/'+String(t.phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(ASK_AWB),'_blank');
      setNotice('Manual mode: WhatsApp opened with Ask-AWB message prefilled. Press send in WhatsApp.');
      return;
    }
    const r = await fetch('/api/tickets/reply', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id,message:ASK_AWB,kind:'ask_awb'}) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error); return; }
    setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    setNotice(['chatomatic-whatsapp-sent','meta-whatsapp-sent'].includes(d.mode) ? 'Ask-AWB WhatsApp message sent directly to customer.' : 'Ask-AWB message recorded in manual mode.');
  }
  function downloadStatusCsv(t) {
    const ships = (t.shipments && t.shipments.length ? t.shipments : (t.shipment ? [{ awb: t.awb, ...t.shipment }] : []));
    if (!ships.length) { setNotice('Refresh shipment status first, then download CSV.'); return; }
    const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [['AWB','Courier','Account','Status','Location','Last Scan','Expected Delivery','Note'],
      ...ships.map(x => [x.awb || '', x.courierPartner || x.partner || '', x.accountLabel || '', x.status || '', x.location || '',
        x.scanTime ? new Date(x.scanTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
        x.expectedDate ? new Date(x.expectedDate).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '', x.note || ''])];
    const blob = new Blob([rows.map(r => r.map(esc).join(',')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = 'shipment-status-' + (t.id || 'ticket') + '.csv'; a.click(); URL.revokeObjectURL(a.href);
  }
  async function refreshTracking(t) {
    setBusy(true);
    const r = await fetch('/api/tickets/track', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id}) });
    const d = await r.json(); setBusy(false);
    if (!d.ok) { setNotice(d.error); return; }
    setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    const ships = d.shipments && d.shipments.length ? d.shipments : [d.shipment];
    setNotice(ships.length > 1 ? `Status refreshed for all ${ships.length} AWBs.` : 'Shipment status: ' + d.shipment.status + (d.shipment.demo ? ' (demo - no courier API configured)' : d.shipment.accountLabel ? ' (live via ' + d.shipment.accountLabel + ')' : ''));
  }
  async function bulkTransfer() {
    const r = await fetch('/api/tickets/transfer', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(transfer) });
    const d = await r.json();
    setNotice(d.ok ? d.transferred + ' open tasks transferred.' : d.error);
    if (d.ok) loadAll();
  }
  async function saveOwners() {
    const r = await fetch('/api/settings', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({categoryOwners:owners}) });
    const d = await r.json(); setNotice(d.ok ? 'Category owners saved. New tickets will auto-assign by this mapping.' : d.error);
  }
  async function saveWhatsappAutoAck(enabled) {
    setBusy(true);
    const r = await fetch('/api/settings', { method:'PATCH', headers:{'content-type':'application/json'},
      body:JSON.stringify({ whatsappAutoAck:{ enabled } }) });
    const d = await r.json(); setBusy(false);
    if (d.ok) { setWhatsappAutoAck(d.whatsappAutoAck); setWhatsappAutoAckStats(d.whatsappAutoAckStats);
      setNotice(enabled ? 'WhatsApp auto greeting / AWB gate enabled.' : 'WhatsApp auto greeting / AWB gate disabled. Old WhatsApp flow restored.'); }
    else setNotice(d.error || 'Setting save failed');
  }
  async function saveWhatsappAi(enabled) {
    setBusy(true);
    const r = await fetch('/api/settings', { method:'PATCH', headers:{'content-type':'application/json'},
      body:JSON.stringify({ whatsappAi:{ enabled } }) });
    const d = await r.json(); setBusy(false);
    if (d.ok) { setWhatsappAi(d.whatsappAi); setWhatsappAiEnv(d.whatsappAiEnv); setAiUsage(d.aiUsage);
      setNotice(enabled ? 'WhatsApp Siya AI automation enabled for all chats. Tag clients in Conversations.' : 'WhatsApp Siya AI automation disabled. Previous gate/manual flow restored.'); }
    else setNotice(d.error || 'Setting save failed');
  }
  async function loadAiUsage(period) {
    setAiPeriod(period);
    const r = await fetch('/api/settings?period=' + period); const d = await r.json();
    if (d.aiUsage) setAiUsage(d.aiUsage);
  }
  function downloadAiUsageCsv() {
    if (!aiUsage) return;
    const rows = [['Client','Calls','Input tokens','Output tokens','Total tokens','Conversations','Avg tokens/conversation','Estimated cost'],
      ...(aiUsage.byClient||[]).map(x=>[x.label,x.calls,x.inputTokens,x.outputTokens,x.totalTokens,x.conversations,x.avgTokensPerConversation,aiUsage.priceConfigured?x.estimatedCost:''])];
    const csv = rows.map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'}));
    a.download = 'whatsapp-ai-token-usage-' + aiPeriod + '.csv'; a.click();
    URL.revokeObjectURL(a.href);
  }
  async function addUser() {
    const r = await fetch('/api/users', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(newUser) });
    const d = await r.json();
    if (d.ok) { setNotice('User created: ' + d.user.email); setNewUser({name:'',email:'',password:'',role:'agent',categories:[]}); loadAll(); }
    else setNotice(d.error);
  }
  async function deleteUser(u) {
    const to = deleteTransfer[u.id] || '';
    const toName = to ? userName(to) : 'Unassigned';
    if (!window.confirm(`Delete user ${u.name} (${u.email})? Their open tickets will move to ${toName}. History will be preserved and they cannot login.`)) return;
    const r = await fetch('/api/users', { method:'DELETE', headers:{'content-type':'application/json'}, body:JSON.stringify({id:u.id, transferToId:to}) });
    const d = await r.json();
    setNotice(d.ok ? `User deleted. ${d.transferred} open tickets moved to ${toName}.` : d.error);
    if (d.ok) loadAll();
  }
  async function previewSummary() {
    setBusy(true);
    const r = await fetch('/api/admin/daily-summary'); const d = await r.json(); setBusy(false);
    if (d.ok) { setSummary(d); setNotice(d.configured ? 'Evening summary preview ready.' : 'Preview ready. n8n summary webhook not configured yet, so email cannot send.'); }
    else setNotice(d.error);
  }
  async function sendSummary() {
    setBusy(true);
    const r = await fetch('/api/admin/daily-summary', { method:'POST' }); const d = await r.json(); setBusy(false);
    setSummary(d);
    setNotice(d.ok ? 'Evening summary sent to admin through n8n.' : (d.message || d.error));
  }
  async function patchUser(u, body) {
    const r = await fetch('/api/users', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({id:u.id,...body}) });
    const d = await r.json(); if (d.ok) loadAll(); else setNotice(d.error);
  }

  if (!authChecked) return <div className="login-wrap"><div className="card login-card" style={{textAlign:'center'}}><div className="spinner"></div><b>Loading FR U Ops...</b></div></div>;
  if (!user) return (
    <div className="login-wrap">
      <form className="card login-card" onSubmit={doLogin}>
        <div className="fru-logo fru-logo-login"><img src="/fru-logo.svg" alt="FR U Logistics logo" /></div>
        <h1 style={{textAlign:'center',margin:'4px 0',fontSize:22}}>FR U Logistics Ops</h1>
        <p className="small" style={{textAlign:'center',marginTop:0}}>Support · Assignment · Admin · Reports<br/>Storage: {storage || '...'}</p>
        {notice && <div className="notice inline">{notice}</div>}
        <label>Email<input value={login.email} onChange={e=>setLogin({...login,email:e.target.value})} /></label>
        <label>Password<input type="password" value={login.password} onChange={e=>setLogin({...login,password:e.target.value})} /></label>
        <button className="btn primary" style={{width:'100%'}} disabled={busy}>{busy?'Logging in...':'Login'}</button>
        <p className="small">Demo logins are in README. Change demo passwords before real use.</p>
      </form>
    </div>
  );

  const badgeClass = (t) => t.deletedAt ? 'badge done' : t.status==='Waiting for AWB' ? 'badge waitawb' : ['Sent','Closed'].includes(t.status) ? 'badge done' : 'badge open';
  const tabs = [['queue','Main Support Queue','▦',counts.main],['multi','Multi-AWB Queue','▦',counts.multiAwb],['noawb','No-AWB Queue','▦',counts.noAwb],['proactive','Proactive Ticket','⬢',counts.proactive],['sent','Sent Tickets','✓',counts.sent],['closed','Closed Tickets','▣',counts.closed],['conversations','Conversations','✉',null],['booking','Book Pickup','▣',null], ...(isAdminMgr ? [['awb','AWB Master','⬢',awbInfo?.unsolved||null],['bulk','Bulk Status','⬡',null]] : []), ...(isAdminMgr ? [['admin','Admin','⚙',counts.unassigned||null]] : []), ...(user.role==='admin' ? [['users','Users & Categories','◉',users.length||null]] : []), ...(isAdminMgr ? [['reports','Reports','▥',null]] : [])];
  const tabTitle = { queue:'Main Support Queue', multi:'Multi-AWB Queue', noawb:'No-AWB Queue', proactive:'Proactive Ticket', sent:'Sent Tickets', closed:'Closed Tickets', conversations:'Conversations', booking:'Book Pickup', awb:'AWB Master', bulk:'Bulk Status Check', admin:'Admin', users:'Users & Categories', reports:'Reports' }[tab];
  const goTab = (k) => {
    const queueFilters = { queue:'Main Support Queue', multi:'Multi-AWB Queue',
      noawb:'No-AWB Queue', proactive:PROACTIVE_TICKET_LABEL,
      sent:'Sent Tickets', closed:'Closed Tickets' };
    if (queueFilters[k]) {
      setTab('queue'); setFilter(queueFilters[k]);
      const first = tickets.find(t => ticketMatchesQueueFilter(t, queueFilters[k], user?.id));
      if (first) setSelectedId(first.id);
    } else setTab(k);
    setSideOpen(false);
  };
  const openConversationTicket = (link) => {
    const ticket = tickets.find(t => t.id === link?.id && !t.deletedAt && !t.ignoredAt);
    if (!ticket) { setNotice('That ticket is no longer available in the support queues.'); return; }
    const section = ticketQueueSection(ticket);
    const nextFilter = ticket.status === 'Sent' ? 'Sent Tickets'
      : ticket.status === 'Closed' ? 'Closed Tickets'
      : section === 'multi-awb' ? 'Multi-AWB Queue'
      : section === 'no-awb' ? 'No-AWB Queue'
      : section === 'proactive' ? PROACTIVE_TICKET_LABEL
      : 'Main Support Queue';
    setQuery(''); setFilter(nextFilter); setSelectedId(ticket.id); setTab('queue');
  };

  return (
    <div className={'shell'+(sideCollapsed?' collapsed':'')}>
      {sideOpen && <div className="scrim" onClick={()=>setSideOpen(false)}></div>}
      <aside className={'sidebar'+(sideOpen?' open':'')}>
        <div className="side-brand"><div className="fru-logo"><img src="/fru-logo.svg" alt="FR U Logistics logo" /></div>
          <div><h1>FR U Logistics</h1><div className="sub">Ops Dashboard · {storage}</div></div></div>
        <div className="nav-label">Workspace</div>
        {tabs.map(([k,label,icon,count])=>(
          <button key={k} className={'nav-item'+(((k==='queue'&&tab==='queue'&&filter==='Main Support Queue')||(k==='multi'&&filter==='Multi-AWB Queue')||(k==='noawb'&&filter==='No-AWB Queue')||(k==='proactive'&&filter===PROACTIVE_TICKET_LABEL)||(k==='sent'&&filter==='Sent Tickets')||(k==='closed'&&filter==='Closed Tickets')||(!['queue','multi','noawb','proactive','sent','closed'].includes(k)&&tab===k))?' active':'')} onClick={()=>goTab(k)} title={label}>
            <span className="nav-icon">{icon}</span><span className="nav-text">{label}</span>
            {count!=null && <span className="nav-count">{count}</span>}</button>))}
        <div className="side-foot">
          <button className="nav-item collapse-btn" onClick={()=>setSideCollapsed(!sideCollapsed)} title="Collapse sidebar">
            <span className="nav-icon">{sideCollapsed?'»':'«'}</span><span className="nav-text">Collapse</span></button>
          <div className="side-user"><span className="avatar">{initials(user.name)}</span>
            <div className="who"><b>{user.name}</b><span className="sub">{user.role}</span></div></div>
          <button className="nav-item" onClick={doLogout} title="Logout">
            <span className="nav-icon">⏻</span><span className="nav-text">Logout</span></button>
        </div>
      </aside>
      <div className="main">
        <div className="topbar">
          <button className="icon-btn" onClick={()=>setSideOpen(true)} aria-label="Open menu">☰</button>
          <div><h2>{tab==='queue' ? filter : tabTitle}</h2><div className="sub">{whatsappEnabled ? 'WhatsApp / Email' : 'Email support'} · AI category + assignment</div></div>
          <div className="search-box"><span className="search-icon">⌕</span>
            <input placeholder="Search AWB / customer / category..." value={query}
              onChange={e=>{ setQuery(e.target.value); if(tab!=='queue' && tab!=='conversations') setTab('queue'); }} /></div>
          <div className="top-actions">
            <span className="live-pill"><span className={'live-dot'+(auto?' on':'')}></span>{auto?'Live':'Paused'}{lastUpdated?' · '+lastUpdated:''}</span>
            <button className="btn ghost" onClick={()=>setAuto(!auto)}>{auto?'Pause':'Go live'}</button>
            <button className="btn ghost" onClick={loadAll}>↻ Refresh</button>
            <span className="avatar" title={user.name+' · '+user.role}>{initials(user.name)}</span>
          </div>
        </div>
        <div className="wrap">
          {notice && <div className="notice" role="status">{notice}
            <button className="notice-close" onClick={()=>setNotice('')} aria-label="Dismiss">✕</button></div>}
          <div className="tab-panel" key={tab}>
      {tab==='queue' && <>
        {!loaded && <><div className="kpis">{[0,1,2,3,4,5].map(i=><div key={i} className="skeleton skel-kpi"></div>)}</div>
          <div className="skeleton skel-card"></div></>}
        {loaded && <>
        <div className="kpis">
          {[['Open tickets',counts.open,'◉',chartData.sparkOpen],['My tasks',counts.mine,'●',chartData.sparkMine],['Waiting for AWB',counts.waitAwb,'◎',chartData.sparkAwb],['Unassigned',counts.unassigned,'?',chartData.sparkUnassigned],['High priority',counts.high,'▲',chartData.sparkHigh],['Sent / Closed',counts.done,'✓',chartData.sparkDone]].map(([l,n,icon,spark],i)=>(
            <div className="kpi" key={l} style={{animationDelay:(i*60)+'ms'}}>
              <div className="kpi-top"><div><div className="n"><CountUp value={n} /></div><div className="l">{l}</div></div>
              <div className="kpi-icon">{icon}</div></div>
              <Sparkline data={spark} /></div>))}
        </div>
        <div className="analytics">
          <div className="card chart-card"><h3>Open tickets by category</h3>
            <div className="chart-sub">Where the queue is piling up right now</div>
            {chartData.byCategory.length ? <CategoryBars data={chartData.byCategory} />
              : <p className="small">No open tickets — queue is clear.</p>}</div>
          <div className="card chart-card"><h3>Channel split</h3>
            <div className="chart-sub">{whatsappEnabled ? 'WhatsApp vs Email vs Booking form' : 'Email vs Booking form'}</div>
            <ChannelDonut data={chartData.channels} /></div>
          <div className="card chart-card"><h3>Tickets created — last 7 days</h3>
            <div className="chart-sub">Daily incoming volume across all channels</div>
            <Area7 data={chartData.last7} /></div>
        </div>
        </>}
        {whatsappEnabled && <div className="card sim-card">
          <div className="card-head"><h2>Simulate incoming WhatsApp message</h2><button className="chip" onClick={()=>setSimOpen(!simOpen)}>{simOpen?'Hide':'Show'}</button></div>
          {simOpen && <>
            <div>{presets.map(([label,text])=><button key={label} className="chip preset" onClick={()=>setSim({...sim,message:text})}>{label}</button>)}</div>
            <div className="row">
              <label>Customer name<input value={sim.name} onChange={e=>setSim({...sim,name:e.target.value})} /></label>
              <label>WhatsApp number<input value={sim.phone} onChange={e=>setSim({...sim,phone:e.target.value})} /></label>
            </div>
            <label>Customer real message<textarea value={sim.message} onChange={e=>setSim({...sim,message:e.target.value})} /></label>
            <button className="btn primary" disabled={busy} onClick={simulate}>{busy?'Creating ticket...':'Receive message → Categorise → Assign'}</button>
          </>}
        </div>}
        <div className="layout">
          <div className="card">
            <h2>{filter===PROACTIVE_TICKET_LABEL ? 'Proactive Ticket' : 'Support queue'} <span className="small">({visible.length})</span></h2>
            {filter==='Trash' && isAdminMgr && <div className="trash-bar">
              <span className="small">{tickets.filter(t=>t.deletedAt).length} ticket(s) in Trash. Restore individually, or permanently delete all.</span>
              <button className="btn danger" disabled={busy || !tickets.some(t=>t.deletedAt)} onClick={clearTrash}>Clear Trash</button>
            </div>}
            <div>{['All','Main Support Queue','Multi-AWB Queue','No-AWB Queue','Proactive Ticket','My Tasks','Unassigned','Waiting','Waiting for AWB','In Progress','High','Sent Tickets','Closed Tickets',...(isAdminMgr?['Trash']:[])].map(f=>(
              <button key={f} className={'chip'+(filter===f?' active':'')} onClick={()=>setFilter(f)}>{f}</button>))}</div>
            <div className="queue-list">
            {visible.length===0 && <p className="small">No tickets in this filter.</p>}
            {visible.map(t=>(
              <button key={t.id} className={'ticket'+(selected&&t.id===selected.id?' sel':'')+(isProactiveTicket(t)?' proactive':t.channel==='WhatsApp'?' whatsapp':'')} onClick={()=>setSelectedId(t.id)}>
                <span className="avatar">{initials(t.client)}</span>
                <span className="ticket-main"><b>{t.client}</b> · {t.awb} <span className="small">{timeAgo(t.createdAt)}</span><br/>
                {isProactiveTicket(t) && <span className="badge proactive-badge">Proactive Ticket</span>}
                <span className={badgeClass(t)}>{t.deletedAt?'Deleted':t.status}</span>
                <span className="badge">{t.category}{t.confidence!=null?' '+t.confidence+'%':''}</span>
                {t.priority==='High' && <span className="badge high">High</span>}
                <span className="badge">{t.channel}</span>
                {(t.clientTags?.length?t.clientTags:(t.clientTag?[t.clientTag]:[])).map(tag=><span key={tag} className="badge open">Client: {tag}</span>)}
                {(t.tags||[]).filter(isOwnershipMismatchTag).map(tag=><span key={tag} className="badge mismatch">{tag}</span>)}
                {hasReopenedTag(t) && <span className="badge reopened-badge">Reopened</span>}
                {t.aiResolvedBySiya && <span className="badge done">Resolved by Siya AI</span>}
                <span className="badge">{t.serviceType||'C2C'}</span>
                {whatsappEnabled && deliveryBadge(t)}
                <span className="badge">{userName(t.assigneeId)}</span>
                {!['Closed','Sent'].includes(t.status) && ageHours(t.createdAt)>=24 && <span className="badge high">SLA {ageHours(t.createdAt)}h</span>}
                <span className="small ticket-summary">{t.summary||t.message}</span></span>
              </button>))}
            </div>
          </div>

          {selected && (
            <div className={'card detail'+(isProactiveTicket(selected)?' proactive-detail':selected.channel==='WhatsApp'?' whatsapp-detail':'')} key={selected.id}>
              <div className="detail-head"><span className="avatar big">{initials(selected.client)}</span>
                <div><h2>{selected.client} — {selected.awb}</h2><div className="small">{windowLeft(selected.replyWindowExpiresAt)} · Open {ageHours(selected.createdAt)}h</div></div></div>
              <div className="steps">{['Received','AI summary','Support reply','Sent'].map((label,i)=>(
                <div key={label} className={'step'+(stageOf(selected)>i?' done':'')+(stageOf(selected)===i+1?' current':'')}>
                  <span className="step-dot">{stageOf(selected)>i+1||(selected.status==='Sent'&&i===3)?'✓':i+1}</span>{label}</div>))}</div>
              <div className="progress"><div className="progress-bar" style={{width:(stageOf(selected)/4*100)+'%'}}></div></div>
              {ticketHasOwnershipMismatch(selected) && <div className="mismatch-banner" role="alert">Old ownership-mismatch ticket — customer asked for another client’s AWB (status is now unlocked; complaint tickets remain ownership-gated).</div>}
              {isProactiveTicket(selected) && <span className="badge proactive-badge">Proactive Ticket{selected.anomalyType?' · '+selected.anomalyType.toUpperCase():''}</span>}
              <span className={badgeClass(selected)}>{selected.deletedAt?'Deleted':selected.status}</span>
              <span className="badge">{selected.category} {selected.confidence!=null?selected.confidence+'%':''}</span>
              {(selected.tags||[]).map(tag=><span key={tag} className={'badge'+(isOwnershipMismatchTag(tag)?' mismatch':'')}>{tag}</span>)}
              {selected.priority==='High' && <span className="badge high">High priority</span>}
              <span className="badge">{selected.channel}</span>
              <span className="badge">{selected.serviceType||'C2C'}</span>
              {selected.source && <span className="badge">{selected.source}</span>}
              {(selected.clientTags?.length?selected.clientTags:(selected.clientTag?[selected.clientTag]:[])).map(tag=><span key={tag} className="badge open">Client: {tag}</span>)}
              {hasReopenedTag(selected) && <span className="badge reopened-badge">Reopened</span>}
              {selected.aiResolvedBySiya && <span className="badge done">Resolved by Siya AI</span>}
              {whatsappEnabled && deliveryBadge(selected)}
              <p className="small">Ticket {selected.id} · {selected.phone||selected.email||''} · Assignee: <b>{userName(selected.assigneeId)}</b></p>
              {cleanSubject(selected.subject) && <p className="small">Subject: {cleanSubject(selected.subject)}</p>}

              {isAdmin ? <>
              <div className="row">
                <label>Category<select value={selected.category} onChange={e=>patchTicket(selected,{category:e.target.value},'Category changed, ticket reassigned by mapping.')}>
                  {CATEGORIES.map(c=><option key={c}>{c}</option>)}</select></label>
                <label>Assignee<select value={selected.assigneeId||''} onChange={e=>patchTicket(selected,{assigneeId:e.target.value},'Assignee updated.')}>
                  <option value="">Unassigned</option>{users.map(u=><option key={u.id} value={u.id}>{u.name} ({u.role}){u.onLeave?' - on leave':''}</option>)}</select></label>
              </div>
              <div className="row">
                <label>Status<select value={selected.status} onChange={e=>patchTicket(selected,{status:e.target.value},'Status updated.')}>
                  {['Waiting','Waiting for AWB','In Progress','Sent','Closed'].map(s=><option key={s}>{s}</option>)}</select></label>
                <label>Courier partner<select value={selected.partner||'Delhivery'} onChange={e=>patchTicket(selected,{partner:e.target.value},'Partner updated.')}>
                  {PARTNERS.map(p=><option key={p}>{p}</option>)}</select></label>
                <label>Service type (Delhivery client)<select value={selected.serviceType||'C2C'} onChange={e=>patchTicket(selected,{serviceType:e.target.value},'Service type updated. Refresh tracking to use that client token.')}>
                  {SERVICE_TYPES.map(s=><option key={s} value={s}>{s}</option>)}</select></label>
              </div>
              </> : (
              <div className="ticket-locked-fields" aria-label="Ticket fields (Admin only)">
                {[['Category', selected.category || '-'],
                  ['Assignee', userName(selected.assigneeId)],
                  ['Status', selected.status || '-'],
                  ['Courier partner', selected.partner || 'Delhivery'],
                  ['Service type (Delhivery client)', selected.serviceType || 'C2C'],
                ].map(([label, value]) => (
                  <div className="ticket-locked-field" key={label}>
                    <span>{label}</span><b>{value}</b>
                  </div>))}
                <p className="small ticket-locked-note">Admin only — these fields cannot be changed from here.</p>
              </div>)}

              <b>Customer real message</b><div className="msg">{selected.message}</div>
              <b>{isProactiveTicket(selected) ? 'Proactive alert summary' : 'AI summary — what support customer wants'}</b><div className="summary">{selected.summary||'Summary pending'}</div>
              {selected.suggestedAction && <div className="summary"><b>Suggested action:</b> {selected.suggestedAction}</div>}
              {selected.pickup && <><hr/><b>Pickup booking details</b>
                <span className="badge" style={{marginLeft:8}}>{selected.pickupStatus || 'Requested'}</span>
                <div className="pickup-grid">
                  {[['Client',selected.pickup.client],['Contact',selected.pickup.contact],['Mobile',selected.pickup.mobile],
                    ['Email',selected.pickup.email],['Pickup address',selected.pickup.address],['Landmark',selected.pickup.landmark],
                    ['Pincode',selected.pickup.pincode],['Boxes',selected.pickup.boxes],['Weight',selected.pickup.weight],
                    ['Size',selected.pickup.size],['Product',selected.pickup.product],['Destination',selected.pickup.destination],
                    ['Destination pincode',selected.pickup.destinationPincode],['Shipment type',selected.pickup.serviceType||selected.serviceType||'C2C'],['Payment',selected.pickup.payment],
                    ['COD amount',selected.pickup.payment==='COD' ? 'Rs ' + selected.pickup.codAmount : ''],
                    ['Pickup date',selected.pickup.pickupDate],['Slot',selected.pickup.slot],['Notes',selected.pickup.notes]
                  ].filter(([,v])=>v).map(([k,v])=><div key={k}><span className="small">{k}</span><br/><b>{v}</b></div>)}
                </div>
                {selected.pickupArrangedAt && <p className="small">Arranged at {new Date(selected.pickupArrangedAt).toLocaleString()} by {userName(selected.pickupArrangedBy)}</p>}
                {selected.pickupStatus!=='Arranged' && selected.status!=='Closed' &&
                  <button className="btn primary" onClick={()=>patchTicket(selected,{pickupArranged:true},'Pickup marked arranged.')}>Pickup Arranged</button>}
              </>}
              <TicketConversationLog ticket={selected} />

              <hr/><b>Shipment status{(selected.awbs?.length>1) ? ' — all ' + selected.awbs.length + ' AWBs' : ''}</b>
              {(selected.shipments?.length>1) ? <div className="summary" style={{overflowX:'auto'}}>
                <table className="mis-table"><thead><tr><th>AWB</th><th>Courier</th><th>Status</th><th>Location</th><th>Last scan</th><th>Expected delivery</th></tr></thead>
                <tbody>{selected.shipments.map((x,i)=><tr key={i}><td><b>{x.awb}</b></td><td>{x.courierPartner||x.partner||'-'}{x.accountLabel?' ('+x.accountLabel+')':''}</td><td>{x.status||'-'}</td><td>{x.location||'-'}</td><td>{x.scanTime?fmtDateTime(x.scanTime):'-'}</td><td>{x.expectedDate?fmtDate(x.expectedDate):'-'}</td></tr>)}</tbody></table>
                </div>
              : selected.shipment ? <div className="summary">
                <b>{selected.shipment.status}</b>{selected.shipment.location?' · '+selected.shipment.location:''}
                <ShipmentTimeline shipment={selected.shipment} />
                <span className="small">{selected.shipment.accountLabel ? 'Via ' + selected.shipment.accountLabel + ' · ' : ''}{selected.shipment.instruction||''} {selected.shipment.scanTime?'· Scan: '+fmtDateTime(selected.shipment.scanTime):''}
                {selected.shipment.expectedDate?' · Expected delivery: '+fmtDate(selected.shipment.expectedDate):''}<br/>{selected.shipment.note}</span></div>
              : <p className="small">Not fetched yet. Refresh tries courier accounts by AWB pattern (36 Delhivery first, 15 Xpressbees first, D1/X1 DTDC first, 9-digit Delhivery B2B LR, Xpressbees B2B by vendor/type or 11/15-digit length — never 91/95 prefix) with automatic fallback.</p>}
              <button className="btn" disabled={busy} onClick={()=>refreshTracking(selected)}>Refresh shipment status</button>
              {(selected.shipments?.length || selected.shipment) ? <button className="btn" style={{marginLeft:8}} onClick={()=>downloadStatusCsv(selected)}>Download status CSV</button> : null}

              {selected.status==='Waiting for AWB' && <><hr/>
                <p className="small">AWB not given. Ask customer, or add AWB manually:</p>
                <button className="btn" onClick={()=>askAwb(selected)}>Ask AWB {selected.channel==='Email' ? 'by email' : 'on WhatsApp'}</button>
                <div className="row"><input placeholder="Enter AWB manually" value={manualAwb} onChange={e=>setManualAwb(e.target.value)} />
                <button className="btn" onClick={()=>{ if(manualAwb.trim()){ patchTicket(selected,{awb:manualAwb.trim()},'AWB added.'); setManualAwb(''); }}}>Add AWB</button></div></>}

              <hr/><b>Support reply</b>
              <p className="reply-to">{ticketRecipientLine(selected)}</p>
              <p className="small">Claude drafts with shipment facts, human edits, human approves send.</p>
              <button className="btn" disabled={busy} onClick={()=>draftWithClaude(selected)}>Draft reply with Claude</button>
              <textarea placeholder="Write or edit reply here..." value={drafts[selected.id]||''} onChange={e=>setDrafts({...drafts,[selected.id]:e.target.value})} />
              <p className="small">{selected.channel==='WhatsApp' ? (whatsappDirectSend ? 'Direct WhatsApp send active: Reply will deliver to the customer from the dashboard and move this ticket to Sent. Your manual reply will not pause Siya AI; both of you can send unless AI is explicitly paused in Conversations.' : 'Manual WhatsApp mode: Reply opens WhatsApp prefilled; add WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID in Vercel Production env and redeploy for direct send.') : selected.channel==='Email' ? 'Email reply sends from the dashboard when an email sender is configured, otherwise Reply opens the mail app prefilled.' : isProactiveTicket(selected) ? 'Proactive ticket: Reply records the reply in the ticket log and keeps it in the Proactive queue; Close ticket can be used without a reply.' : 'Booking-form ticket: reply goes to the recipient email address above when an email sender is configured, otherwise it is recorded in the ticket log.'}</p>
              {['admin','manager','agent'].includes(user.role) ? <>
              <div className="reply-actions">
                <button className="btn primary" disabled={busy || Boolean(selected.deletedAt)} onClick={()=>sendReply(selected,false)}>Reply</button>
                <button className="btn primary" disabled={busy || Boolean(selected.deletedAt)} onClick={()=>sendReply(selected,true)}>Reply and Close</button>
                {selected.status!=='Closed'
                  ? <button className="btn" disabled={busy || !canCloseTicket(selected)}
                      title={canCloseTicket(selected) ? 'Close this ticket' : CLOSE_NEEDS_REPLY_MESSAGE}
                      onClick={()=>closeTicket(selected)}>Close ticket</button>
                  : isAdmin
                    ? <button className="btn" disabled={busy} onClick={()=>reopenTicket(selected)}>Reopen ticket</button>
                    : <span className="small">Manual reopen is Admin only.</span>}
              </div>
              {selected.status!=='Closed' && !canCloseTicket(selected) && !selected.deletedAt &&
                <p className="small">{CLOSE_NEEDS_REPLY_MESSAGE}</p>}
              {selected.deletedAt && <p className="small">Deleted ticket — restore it from Trash before replying or closing.</p>}
              </> : <p className="small">Reply and Close are available to Agent, Manager and Admin ticket viewers.</p>}
              {!selected.deletedAt && <span className="ignore-box">
                <input placeholder="Ignore reason (optional)" value={ignoreReason} onChange={e=>setIgnoreReason(e.target.value)} />
                <button className="btn" onClick={()=>ignoreTicket(selected)}>Ignore ticket</button></span>}
              {isAdminMgr && !selected.deletedAt && <button className="btn danger" onClick={()=>patchTicket(selected,{deleted:true},'Ticket moved to Trash.')}>Delete ticket</button>}
              {isAdminMgr && selected.deletedAt && <button className="btn" onClick={()=>patchTicket(selected,{deleted:false},'Ticket restored.')}>Restore ticket</button>}
              {selected.sentMessage && <p className="small">Last sent/opened message: {selected.sentMessage}</p>}

              <hr/><b>Internal notes</b>
              {(selected.notes||[]).map((n,i)=><div className="msg" key={i}><b>{n.by}</b> <span className="small">{timeAgo(n.at)}</span><br/>{n.text}</div>)}
              <div className="row"><input placeholder="Add internal note for team..." value={note} onChange={e=>setNote(e.target.value)} />
              <button className="btn" onClick={()=>{ if(note.trim()){ patchTicket(selected,{note:note.trim()},'Note added.'); setNote(''); }}}>Add note</button></div>

              <hr/><b>History</b>
              {(selected.history||[]).slice().reverse().map((h,i)=><p className="small" key={i}>{new Date(h.at).toLocaleString()} · {h.actor} · {h.action} {h.details?'· '+h.details:''}</p>)}
            </div>)}
        </div>
      </>}

      {tab==='conversations' && <Conversations setNotice={setNotice} user={user} onOpenTicket={openConversationTicket} />}
      {tab==='awb' && isAdminMgr && <AwbMaster setNotice={setNotice} onChanged={loadAll} />}
      {tab==='bulk' && isAdminMgr && <AwbMaster bulkOnly setNotice={setNotice} onChanged={loadAll} />}

      {tab==='booking' && <>
        <div className="card"><h2>Book Pickup / Shipment</h2>
          <p className="small">Submitting creates a Pickup category ticket and auto-assigns it to the pickup owner. Public form link: <b>/book-pickup</b></p>
          <BookingForm onCreated={(d)=>{ setNotice('Pickup ticket created: ' + d.reference); loadAll(); }} />
        </div>
      </>}

      {tab==='admin' && isAdminMgr && <>
        {awbInfo?.alert && awbInfo.alert.state!=='received' && (
          <div className={'awb-alert '+awbInfo.alert.state} role="alert">
            <b>{awbInfo.alert.state==='alert' ? "⚠ Today's AWB Master file has not come" : "Today's AWB Master file is pending"}</b>
            <span> Cutoff {awbInfo.alert.cutoffHour}:00 IST. Open AWB Master tab and upload today's file.</span>
            <button className="btn" style={{marginLeft:10}} onClick={()=>goTab('awb')}>Open AWB Master</button>
          </div>)}
        <div className="kpis">
          {[['Total tickets',reports?.totals.tickets],['Open',reports?.totals.open],['Unassigned',reports?.totals.unassigned],['Waiting AWB',reports?.totals.waitingAwb],['High priority',reports?.totals.high],['Closed',reports?.totals.closed],['Ignored',reports?.totals.ignored]].map(([l,n],i)=>(
            <div className="kpi" key={l} style={{animationDelay:(i*60)+'ms'}}><div><div className="n">{n==null?'-':<CountUp value={n} />}</div><div className="l">{l}</div></div></div>))}
        </div>
        <div className="card"><h2>WhatsApp auto greeting / AWB gate</h2>
          <p className="small">When ON: first WhatsApp message of the day with AWB gets greeting + noted AWB and ticket is created. First message without AWB gets ask-AWB reply and <b>no ticket</b>. Later new AWB gets one noted reply per AWB per day. Email flow does not change.</p>
          <label className="small"><input type="checkbox" checked={Boolean(whatsappAutoAck.enabled)} disabled={busy}
            onChange={e=>saveWhatsappAutoAck(e.target.checked)} /> Enabled</label>
          <p className="small">Today: {whatsappAutoAckStats ? `${whatsappAutoAckStats.customersToday} customers · ${whatsappAutoAckStats.greetingsToday} greetings · ${whatsappAutoAckStats.askAwbToday} ask-AWB · ${whatsappAutoAckStats.notedAwbsToday} noted AWBs · ${whatsappAutoAckStats.pendingToday} pending no-AWB` : 'loading...'}
          {whatsappAutoAckStats?.lastAutoAt ? ` · Last auto reply ${new Date(whatsappAutoAckStats.lastAutoAt).toLocaleString()} (${whatsappAutoAckStats.lastAutoKind} ${whatsappAutoAckStats.lastAutoStatus})` : ''}</p>
        </div>

        <div className="card"><h2>WhatsApp Siya AI automation</h2>
          <p className="small">24/7 custom Claude replies for all WhatsApp chats. Status is unlocked: any customer can get status for any AWB. Complaint tickets are ownership-gated — the AWB must belong to one of the chat's client tags (or Master Access); mismatch complaints are refused without revealing the owner, untagged chats are asked their company name, and AWBs not in AWB Master are forwarded for verification. One number can carry multiple client tags plus Master Access (Conversations hamburger, Admin/Manager). Every AWB gets its own ticket with only that AWB’s conversation log. Status-only AI resolution adds <b>Resolved by Siya AI</b> tag and does not close the ticket. When AI is ON it replaces the auto-greeting gate, so customers get one reply only.</p>
          <label className="small"><input type="checkbox" checked={Boolean(whatsappAi.enabled)} disabled={busy || user.role!=='admin'}
            onChange={e=>saveWhatsappAi(e.target.checked)} /> Enabled (Admin master switch)</label>
          {user.role!=='admin' && <span className="small"> Admin only to change.</span>}
          <p className="small">Claude: {whatsappAiEnv ? (whatsappAiEnv.claudeConfigured ? 'configured · model '+whatsappAiEnv.model : 'ANTHROPIC_API_KEY missing') : 'loading...'} · WhatsApp send: {whatsappAiEnv?.whatsappSendConfigured ? 'configured' : 'check WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID'} · Before enabling: upload AWB Master master file with client names and tag clients in Conversations.</p>
          <h3>AI token burn</h3>
          <div>{[['today','Today'],['7d','Last 7 days'],['30d','Last 30 days'],['all','All time']].map(([v,l])=>(
            <button key={v} className={'chip'+(aiPeriod===v?' active':'')} onClick={()=>loadAiUsage(v)}>{l}</button>))}
            <button className="btn" style={{marginLeft:8}} disabled={!aiUsage} onClick={downloadAiUsageCsv}>Download CSV</button></div>
          {aiUsage ? <>
            <p className="small">Calls: <b>{aiUsage.totals.calls}</b> · Input: <b>{aiUsage.totals.inputTokens}</b> · Output: <b>{aiUsage.totals.outputTokens}</b> · Total: <b>{aiUsage.totals.totalTokens}</b> · Failures/fallbacks: {aiUsage.totals.failures}{aiUsage.priceConfigured ? ' · Estimated cost: '+aiUsage.totals.estimatedCost : ' · Cost not shown (token price env not configured)'}</p>
            <div className="ai-usage-grid">
              <div><h4>Client-wise (primary tag)</h4><p className="small">Multi-tag chats count once under their primary tag here, so totals add up. All-tags view below gives full credit to every tag (non-additive).</p><div className="table-wrap"><table><thead><tr><th>Client</th><th>Calls</th><th>Total</th><th>Avg/chat</th></tr></thead>
                <tbody>{(aiUsage.byClient||[]).slice(0,15).map(x=><tr key={x.key}><td>{x.label}</td><td>{x.calls}</td><td>{x.totalTokens}</td><td>{x.avgTokensPerConversation}</td></tr>)}</tbody></table></div>
                {(aiUsage.byClient||[]).length===0 && <p className="small">No AI usage in this period.</p>}</div>
              <div><h4>Client-wise (all tags, non-additive)</h4><div className="table-wrap"><table><thead><tr><th>Client</th><th>Calls</th><th>Total</th></tr></thead>
                <tbody>{(aiUsage.byClientAllTags||[]).slice(0,15).map(x=><tr key={x.key}><td>{x.label}</td><td>{x.calls}</td><td>{x.totalTokens}</td></tr>)}</tbody></table></div>
                {(aiUsage.byClientAllTags||[]).length===0 && <p className="small">No AI usage in this period.</p>}</div>
              <div><h4>Chat / phone-wise</h4><div className="table-wrap"><table><thead><tr><th>Chat</th><th>Calls</th><th>Total</th></tr></thead>
                <tbody>{(aiUsage.byPhone||[]).slice(0,15).map(x=><tr key={x.key}><td>{x.label}</td><td>{x.calls}</td><td>{x.totalTokens}</td></tr>)}</tbody></table></div></div>
              <div><h4>Ticket / AWB-wise</h4><div className="table-wrap"><table><thead><tr><th>Ticket</th><th>Calls</th><th>Total</th></tr></thead>
                <tbody>{(aiUsage.byTicket||[]).slice(0,15).map(x=><tr key={x.key}><td>{x.label}</td><td>{x.calls}</td><td>{x.totalTokens}</td></tr>)}</tbody></table></div></div>
            </div>
            <p className="small">Top clients: {(aiUsage.topClients||[]).map(x=>x.label+' ('+x.totalTokens+')').join(', ')||'-'}<br/>
            Lowest clients: {(aiUsage.bottomClients||[]).map(x=>x.label+' ('+x.totalTokens+')').join(', ')||'-'}</p>
          </> : <p className="small">Loading token usage...</p>}
        </div>
        <div className="card"><h2>Evening admin summary email</h2>
          <p className="small">Daily 7:00 PM IST by Vercel Cron via n8n: pickups requested/arranged/completed, complicated cases, open by category, completed and pending by user.</p>
          <button className="btn" disabled={busy} onClick={previewSummary}>Preview summary</button>
          <button className="btn primary" disabled={busy} onClick={sendSummary}>Send evening summary now</button>
          {summary?.report && <div className="summary">
            <b>{summary.subject}</b><br/>
            <span className="small">Pickups: requested {summary.report.pickupsRequested} · arranged {summary.report.pickupsArranged} · completed {summary.report.pickupsCompleted} · pending {summary.report.pickupsPending}<br/>
            Complicated: {summary.report.complicatedCount} · Open: {summary.report.openTotal} · NDR: {summary.report.ndrOpen} · Delay: {summary.report.delayOpen} · Info mails filtered: {summary.report.skippedMailsToday ?? 0} · Ignored tickets: {summary.report.ignoredTickets ?? 0}</span>
            <pre className="summary-pre">{summary.text}</pre>
          </div>}
        </div>
        <div className="card"><h2>Skipped mails — info-mail filter</h2>
          <p className="small">Only a mail with exactly one AWB — 15... (Xpressbees), 36... (Delhivery), D1.../X1... (DTDC) or a 9-digit LR number near LR/bulk words — becomes a ticket. 91/95 numbers are never counted (phone numbers).
          Mails with no such AWB, or many AWBs, are skipped and logged here so nothing is silently lost.
          {skippedMails ? <> Today: <b>{skippedMails.countToday}</b> skipped (no AWB: {skippedMails.noAwbToday} · multiple AWBs: {skippedMails.multipleAwbsToday}){skippedMails.filterEnabled ? '' : ' · Filter is OFF (EMAIL_REQUIRE_SINGLE_AWB=false)'}</> : ' Loading...'}</p>
          {skippedMails?.recent?.length ? skippedMails.recent.slice(0, 15).map(m=>(
            <p className="small" key={m.id}>{new Date(m.at).toLocaleString()} · <b>{m.reason==='multiple_awbs' ? 'Multiple AWBs ('+m.awbCount+')' : 'No AWB'}</b> · {m.from || m.name || 'unknown sender'} · {m.subject || '(no subject)'}{m.awbs?.length ? ' · ' + m.awbs.join(', ') : ''}</p>))
            : <p className="small">No skipped mails yet.</p>}
        </div>
        <div className="card"><h2>Ignored tickets ({ignoredTickets.length})</h2>
          <p className="small">Tickets agents ignored. Hidden from every queue, KPI and report. Add back to queue with a note (required, saved to ticket history), or delete to Trash.</p>
          {ignoredTickets.length===0 && <p className="small">No ignored tickets.</p>}
          {ignoredTickets.map(t=>(
            <div className="user-row" key={t.id}>
              <span className="avatar">{initials(t.client)}</span>
              <div style={{flex:1}}><b>{t.client}</b> · AWB {t.awb} <span className="small">{t.id} · {t.category} · {t.status} · Assignee: {userName(t.assigneeId)}</span><br/>
              {cleanSubject(t.subject) && <span className="small">Subject: {cleanSubject(t.subject)}<br/></span>}
              <span className="small">Ignored by <b>{t.ignoredByName || t.ignoredByEmail || userName(t.ignoredBy)}</b> · {t.ignoredAt ? new Date(t.ignoredAt).toLocaleString() : ''}{t.ignoreReason ? ' · Reason: ' + t.ignoreReason : ''}</span><br/>
              <span className="small">{t.summary || t.message}</span></div>
              <span className="delete-user">
                <input placeholder="Restore note (required)" value={restoreNotes[t.id]||''}
                  onChange={e=>setRestoreNotes(x=>({ ...x, [t.id]:e.target.value }))} />
                <button className="btn primary" disabled={!(restoreNotes[t.id]||'').trim()} onClick={()=>restoreIgnored(t)}>Add back to queue</button>
                <button className="btn danger" onClick={()=>deleteIgnored(t)}>Delete</button>
              </span>
            </div>))}
        </div>
        {isAdmin && <div className="card"><h2>Bulk transfer — user on leave</h2>
          <p className="small">Transfer all open tasks from one user to another in one click.</p>
          <div className="row">
            <label>From user<select value={transfer.fromUserId} onChange={e=>setTransfer({...transfer,fromUserId:e.target.value})}>
              <option value="">Select user</option>{users.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
            <label>To user<select value={transfer.toUserId} onChange={e=>setTransfer({...transfer,toUserId:e.target.value})}>
              <option value="">Select user</option>{users.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
          </div>
          <button className="btn primary" onClick={bulkTransfer}>Transfer all open tasks</button>
        </div>}
        <div className="analytics two">
          <div className="card chart-card"><h3>Open tickets by category</h3>
            <div className="chart-sub">Live queue load per category</div>
            <CategoryBars data={CATEGORIES.map(c=>({label:c,value:reports?.categoryCounts?.[c]??0})).filter(d=>d.value>0).sort((a,b)=>b.value-a.value).slice(0,8)} /></div>
          <div className="card chart-card"><h3>Team workload</h3>
            <div className="chart-sub">Open tickets per user right now</div>
            {chartData.workload.map(({user:u,open})=>(
              <div className="workload-row" key={u.id}><span className="avatar">{initials(u.name)}</span>
                <span className="wl-name" title={u.name}>{u.name}</span>
                <div className="bar-track"><div className="bar-fill alt"
                  style={{width:(open/Math.max(1,...chartData.workload.map(w=>w.open))*100)+'%'}} /></div>
                <b>{open}</b></div>))}</div>
        </div>
        <div className="card"><h2>Audit log</h2>
          {audit.slice(0,40).map(a=><p className="small" key={a.id}>{new Date(a.at).toLocaleString()} · {a.actor} · {a.action} {a.ticketId?'· '+a.ticketId:''} {a.details?'· '+a.details:''}</p>)}
        </div>
      </>}

      {tab==='users' && user.role==='admin' && <>
        <div className="card"><h2>Add user</h2>
          <div className="row">
            <label>Name<input value={newUser.name} onChange={e=>setNewUser({...newUser,name:e.target.value})} /></label>
            <label>Email<input value={newUser.email} onChange={e=>setNewUser({...newUser,email:e.target.value})} /></label>
            <label>Password<input value={newUser.password} onChange={e=>setNewUser({...newUser,password:e.target.value})} /></label>
            <label>Role<select value={newUser.role} onChange={e=>setNewUser({...newUser,role:e.target.value})}>
              {['admin','manager','agent','accounts'].map(r=><option key={r}>{r}</option>)}</select></label>
          </div>
          <div>{CATEGORIES.map(c=><button key={c} className={'chip'+(newUser.categories.includes(c)?' active':'')}
            onClick={()=>setNewUser({...newUser,categories:newUser.categories.includes(c)?newUser.categories.filter(x=>x!==c):[...newUser.categories,c]})}>{c}</button>)}</div>
          <button className="btn primary" onClick={addUser}>Create user</button>
        </div>
        <div className="card"><h2>Users</h2>
          {users.map(u=><div className="user-row" key={u.id}>
            <span className="avatar">{initials(u.name)}</span>
            <div style={{flex:1}}><b>{u.name}</b> <span className="small">{u.email} · {u.role}{u.onLeave?' · ON LEAVE':''}</span><br/>
            <span className="small">{(u.categories||[]).join(', ')||'No categories'}</span></div>
            <label className="small">Backup<select value={u.backupUserId||''} onChange={e=>patchUser(u,{backupUserId:e.target.value})}>
              <option value="">None</option>{users.filter(x=>x.id!==u.id).map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
            <button className="btn" onClick={()=>patchUser(u,{onLeave:!u.onLeave})}>{u.onLeave?'Back from leave':'Mark on leave'}</button>
            {u.id!==user.id && <span className="delete-user">
              <label className="small">Move open tickets to<select value={deleteTransfer[u.id]||''} onChange={e=>setDeleteTransfer({...deleteTransfer,[u.id]:e.target.value})}>
                <option value="">Unassigned</option>{users.filter(x=>x.id!==u.id).map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
              <button className="btn danger" onClick={()=>deleteUser(u)}>Delete user</button>
            </span>}
          </div>)}
        </div>
        <div className="card"><h2>Category → owner mapping</h2>
          <p className="small">New tickets auto-assign to this user. If owner is on leave, backup user gets it.</p>
          {CATEGORIES.map(c=><div className="row" key={c}><label>{c}</label>
            <select value={owners[c]||''} onChange={e=>setOwners({...owners,[c]:e.target.value})}>
              <option value="">Unassigned</option>{users.map(u=><option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}</select></div>)}
          <button className="btn primary" onClick={saveOwners}>Save mapping</button>
        </div>
      </>}

      {tab==='reports' && isAdminMgr && <>
        <div className="analytics">
          <div className="card chart-card"><h3>Tickets created — last 7 days</h3>
            <div className="chart-sub">Daily incoming volume</div><Area7 data={chartData.last7} /></div>
          <div className="card chart-card"><h3>Channel split</h3>
            <div className="chart-sub">Where tickets come from</div><ChannelDonut data={chartData.channels} /></div>
          <div className="card chart-card"><h3>Team workload</h3>
            <div className="chart-sub">Open tickets per user</div>
            {chartData.workload.map(({user:u,open})=>(
              <div className="workload-row" key={u.id}><span className="avatar">{initials(u.name)}</span>
                <span className="wl-name" title={u.name}>{u.name}</span>
                <div className="bar-track"><div className="bar-fill alt"
                  style={{width:(open/Math.max(1,...chartData.workload.map(w=>w.open))*100)+'%'}} /></div>
                <b>{open}</b></div>))}</div>
        </div>
        <div className="card"><h2>Per-user performance</h2>
          <div className="table-wrap"><table><thead><tr><th>User</th><th>Open</th><th>Total</th><th>Completed</th><th>Today</th><th>This week</th><th>Avg resolution</th><th>Categories</th></tr></thead>
          <tbody>{(reports?.perUser||[]).map(r=><tr key={r.user.id}>
            <td><b>{r.user.name}</b><br/><span className="small">{r.user.role}{r.user.onLeave?' · on leave':''}</span></td>
            <td>{r.open}</td><td>{r.total}</td><td>{r.completed}</td><td>{r.doneToday}</td><td>{r.doneWeek}</td>
            <td>{r.avgResolutionHours!=null?r.avgResolutionHours+'h':'-'}</td>
            <td className="small">{Object.entries(r.byCategory).map(([c,n])=>c+': '+n).join(', ')||'-'}</td></tr>)}</tbody></table></div>
        </div>
        <div className="card chart-card"><h3>Category breakdown (open)</h3>
          <div className="chart-sub">Animated from live report counts</div>
          <CategoryBars data={CATEGORIES.map(c=>({label:c,value:reports?.categoryCounts?.[c]??0})).sort((a,b)=>b.value-a.value)} />
        </div>
      </>}
          </div>
        </div>
      </div>
    </div>
  );
}
