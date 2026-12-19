'use client';
import { useEffect, useMemo, useState } from 'react';
import BookingForm from './booking-form';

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


const deliveryBadge = (t) => {
  if (!t?.deliveryStatus) return null;
  const map = { sent:['Sent ✓','badge'], delivered:['Delivered ✓✓','badge open'],
    read:['Read ✓✓','badge delivery-read'], failed:['Failed','badge delivery-failed'] };
  const [label, cls] = map[t.deliveryStatus] || [t.deliveryStatus, 'badge'];
  return <span className={cls} title={t.deliveryStatus==='failed' ? (t.deliveryError||'Delivery failed') : ('WhatsApp ' + t.deliveryStatus + (t.deliveryStatusAt ? ' · ' + new Date(t.deliveryStatusAt).toLocaleString() : ''))}>{label}{t.deliveryStatus==='failed' && t.deliveryError ? ': ' + t.deliveryError : ''}</span>;
};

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

  const isAdminMgr = user && ['admin','manager'].includes(user.role);
  const userName = (id) => users.find(u=>u.id===id)?.name || (id ? id : 'Unassigned');

  async function loadAll() {
    try {
      const [tRes, uRes, sRes] = await Promise.all([fetch('/api/tickets'), fetch('/api/users'), fetch('/api/settings')]);
      const t = await tRes.json(), u = await uRes.json(), s = await sRes.json();
      if (t.tickets) { setTickets(t.tickets); setStorage(t.storage || ''); setSelectedId(cur => t.tickets.some(x=>x.id===cur) ? cur : (t.tickets.find(x=>!x.deletedAt)?.id || '')); }
      if (u.users) setUsers(u.users);
      if (s.categoryOwners) setOwners(s.categoryOwners);
      if (isAdminMgr) {
        const [rRes, aRes] = await Promise.all([fetch('/api/reports'), fetch('/api/audit')]);
        const r = await rRes.json(), a = await aRes.json();
        if (r.ok) setReports(r);
        if (a.audit) setAudit(a.audit);
      }
    } catch {}
    setLastUpdated(new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}));
  }
  useEffect(() => { fetch('/api/auth/me').then(r=>r.json()).then(d=>{ if(d.user) setUser(d.user); setStorage(d.storage||''); setWhatsappDirectSend(Boolean(d.whatsappDirectSend)); setAuthChecked(true); }).catch(()=>setAuthChecked(true)); }, []);
  useEffect(() => { if (user) loadAll(); }, [user?.id]);
  useEffect(() => { if (!user || !auto) return; const id=setInterval(loadAll,15000); return ()=>clearInterval(id); }, [user?.id, auto]);

  async function doLogin(e) {
    e.preventDefault(); setBusy(true);
    const r = await fetch('/api/auth/login', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(login) });
    const d = await r.json(); setBusy(false);
    if (d.ok) { setUser(d.user); setNotice('Welcome, ' + d.user.name); fetch('/api/auth/me').then(r=>r.json()).then(m=>setWhatsappDirectSend(Boolean(m.whatsappDirectSend))).catch(()=>{}); } else setNotice(d.error || 'Login failed');
  }
  async function doLogout() { await fetch('/api/auth/logout', {method:'POST'}); setUser(null); setTickets([]); }

  const selected = tickets.find(t=>t.id===selectedId) || tickets.find(t=>!t.deletedAt) || tickets[0];
  const counts = useMemo(() => ({
    open: tickets.filter(t=>!t.deletedAt && !['Closed','Sent'].includes(t.status)).length,
    waitAwb: tickets.filter(t=>!t.deletedAt && t.status==='Waiting for AWB').length,
    high: tickets.filter(t=>!t.deletedAt && t.priority==='High' && !['Closed','Sent'].includes(t.status)).length,
    unassigned: tickets.filter(t=>!t.deletedAt && !t.assigneeId && !['Closed','Sent'].includes(t.status)).length,
    mine: user ? tickets.filter(t=>!t.deletedAt && t.assigneeId===user.id && !['Closed','Sent'].includes(t.status)).length : 0,
    done: tickets.filter(t=>!t.deletedAt && ['Sent','Closed'].includes(t.status)).length,
  }), [tickets, user]);

  const visible = tickets.filter(t => {
    if (filter==='Trash') { if(!t.deletedAt) return false; }
    else if (t.deletedAt) return false;
    else if (filter==='My Tasks' && t.assigneeId!==user?.id) return false;
    else if (filter==='Unassigned' && t.assigneeId) return false;
    else if (filter==='Waiting' && t.status!=='Waiting') return false;
    else if (filter==='Waiting for AWB' && t.status!=='Waiting for AWB') return false;
    else if (filter==='In Progress' && t.status!=='In Progress') return false;
    else if (filter==='High' && t.priority!=='High') return false;
    else if (filter==='Sent / Closed' && !['Sent','Closed'].includes(t.status)) return false;
    return JSON.stringify(t).toLowerCase().includes(query.toLowerCase());
  });

  async function patchTicket(t, body, msg) {
    const r = await fetch('/api/tickets', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id, ...body}) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error || 'Update failed'); return; }
    setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    if (msg) setNotice(msg);
    if (isAdminMgr) loadAll();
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
        if(i>=full.length){ clearInterval(timer); setNotice('Draft ready ('+d.source+'). Edit it, then press Send this msg.'); } },14);
    } catch { setNotice('Draft failed, write reply manually.'); }
    setBusy(false);
  }
  async function sendReply(t) {
    const msg = drafts[t.id] || '';
    if (!msg.trim()) { setNotice('First draft or write the reply, then send.'); return; }
    if (t.channel==='Email' || whatsappDirectSend) {
      const r = await fetch('/api/tickets/reply', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id,message:msg}) });
      const d = await r.json();
      if (!d.ok) { setNotice(d.error); return; }
      setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
      if (d.mode==='chatomatic-whatsapp-sent') setNotice('WhatsApp message sent directly to customer from dashboard.');
      else if (d.mode==='n8n-email-sent') setNotice('Email reply sent through n8n.');
      else if (t.channel==='Email') { window.open('mailto:'+(t.email||'')+'?subject='+encodeURIComponent('Re: '+(t.subject||'FR U Logistics support '+t.awb))+'&body='+encodeURIComponent(msg),'_blank');
        setNotice('Email opened prefilled. Press send in mail app. (Connect n8n send webhook for auto-send.)'); }
      else { window.open('https://wa.me/'+String(t.phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(msg),'_blank');
        setNotice('Manual mode: WhatsApp opened with final edited message prefilled. Press send in WhatsApp.'); }
    } else {
      window.open('https://wa.me/'+String(t.phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(msg),'_blank');
      await patchTicket(t, { status:'Sent', sentMessage:msg }, 'Manual mode: WhatsApp opened with final edited message prefilled. Press send in WhatsApp.');
    }
  }
  async function askAwb(t) {
    if (!whatsappDirectSend) {
      window.open('https://wa.me/'+String(t.phone||'').replace(/\D/g,'')+'?text='+encodeURIComponent(ASK_AWB),'_blank');
      setNotice('Manual mode: WhatsApp opened with Ask-AWB message prefilled. Press send in WhatsApp.');
      return;
    }
    const r = await fetch('/api/tickets/reply', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id,message:ASK_AWB,kind:'ask_awb'}) });
    const d = await r.json();
    if (!d.ok) { setNotice(d.error); return; }
    setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    setNotice(d.mode==='chatomatic-whatsapp-sent' ? 'Ask-AWB WhatsApp message sent directly to customer.' : 'Ask-AWB message recorded in manual mode.');
  }
  async function refreshTracking(t) {
    setBusy(true);
    const r = await fetch('/api/tickets/track', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id:t.id}) });
    const d = await r.json(); setBusy(false);
    if (!d.ok) { setNotice(d.error); return; }
    setTickets(x=>x.map(y=>y.id===t.id?d.ticket:y));
    setNotice('Shipment status: ' + d.shipment.status + (d.shipment.demo ? ' (demo - connect Delhivery token for live)' : ' (live)'));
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

  if (!authChecked) return <div className="login-wrap"><div className="card login-card">Loading FR U Ops...</div></div>;
  if (!user) return (
    <div className="login-wrap">
      <form className="card login-card" onSubmit={doLogin}>
        <div className="logo" style={{margin:'0 auto 10px'}}>FR</div>
        <h1 style={{textAlign:'center',margin:'4px 0'}}>FR U Logistics Ops</h1>
        <p className="small" style={{textAlign:'center'}}>Support · Assignment · Admin · Reports<br/>Storage: {storage || '...'}</p>
        {notice && <div className="notice">{notice}</div>}
        <label>Email<input value={login.email} onChange={e=>setLogin({...login,email:e.target.value})} /></label>
        <label>Password<input type="password" value={login.password} onChange={e=>setLogin({...login,password:e.target.value})} /></label>
        <button className="btn primary" style={{width:'100%'}} disabled={busy}>{busy?'Logging in...':'Login'}</button>
        <p className="small">Demo logins are in README. Change demo passwords before real use.</p>
      </form>
    </div>
  );

  const badgeClass = (t) => t.deletedAt ? 'badge done' : t.status==='Waiting for AWB' ? 'badge waitawb' : ['Sent','Closed'].includes(t.status) ? 'badge done' : 'badge open';
  const tabs = [['queue','Support Queue'],['booking','Book Pickup'], ...(isAdminMgr ? [['admin','Admin']] : []), ...(user.role==='admin' ? [['users','Users & Categories']] : []), ...(isAdminMgr ? [['reports','Reports']] : [])];

  return (<>
    <header>
      <div className="brand"><div className="logo">FR</div><div><h1>FR U Logistics — Ops Dashboard</h1>
        <div className="sub">WhatsApp / Email · AI category + assignment · {storage}</div></div></div>
      <div className="head-actions">
        <span className={'live-dot'+(auto?' on':'')}></span>
        <span className="sub">{auto?'Live':'Paused'}{lastUpdated?' · '+lastUpdated:''}</span>
        <button className="btn ghost" onClick={()=>setAuto(!auto)}>{auto?'Pause live':'Go live'}</button>
        <button className="btn ghost" onClick={loadAll}>Refresh</button>
        <span className="avatar">{initials(user.name)}</span>
        <span className="sub">{user.name} · {user.role}</span>
        <button className="btn ghost" onClick={doLogout}>Logout</button>
      </div>
    </header>
    <div className="wrap">
      {notice && <div className="notice">{notice}</div>}
      <div className="tabs">{tabs.map(([k,label])=>(
        <button key={k} className={'tab'+(tab===k?' active':'')} onClick={()=>setTab(k)}>{label}</button>))}</div>

      {tab==='queue' && <>
        <div className="kpis">
          {[['Open tickets',counts.open,'◉'],['My tasks',counts.mine,'●'],['Waiting for AWB',counts.waitAwb,'◎'],['Unassigned',counts.unassigned,'?'],['High priority',counts.high,'▲'],['Sent / Closed',counts.done,'✓']].map(([l,n,icon],i)=>(
            <div className="kpi" key={l} style={{animationDelay:(i*60)+'ms'}}><div className="kpi-icon">{icon}</div><div><div className="n">{n}</div><div className="l">{l}</div></div></div>))}
        </div>
        <div className="card sim-card">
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
        </div>
        <div className="layout">
          <div className="card">
            <h2>Support queue</h2>
            <input placeholder="Search AWB / customer / category / assignee" value={query} onChange={e=>setQuery(e.target.value)} />
            <div>{['All','My Tasks','Unassigned','Waiting','Waiting for AWB','In Progress','High','Sent / Closed',...(isAdminMgr?['Trash']:[])].map(f=>(
              <button key={f} className={'chip'+(filter===f?' active':'')} onClick={()=>setFilter(f)}>{f}</button>))}</div>
            {visible.length===0 && <p className="small">No tickets in this filter.</p>}
            {visible.map(t=>(
              <button key={t.id} className={'ticket'+(selected&&t.id===selected.id?' sel':'')} onClick={()=>setSelectedId(t.id)}>
                <span className="avatar">{initials(t.client)}</span>
                <span className="ticket-main"><b>{t.client}</b> · {t.awb} <span className="small">{timeAgo(t.createdAt)}</span><br/>
                <span className={badgeClass(t)}>{t.deletedAt?'Deleted':t.status}</span>
                <span className="badge">{t.category}{t.confidence!=null?' '+t.confidence+'%':''}</span>
                {t.priority==='High' && <span className="badge high">High</span>}
                <span className="badge">{t.channel}</span>
                <span className="badge">{t.serviceType||'C2C'}</span>
                {deliveryBadge(t)}
                <span className="badge">{userName(t.assigneeId)}</span>
                {!['Closed','Sent'].includes(t.status) && ageHours(t.createdAt)>=24 && <span className="badge high">SLA {ageHours(t.createdAt)}h</span>}
                <span className="small ticket-summary">{t.summary||t.message}</span></span>
              </button>))}
          </div>

          {selected && (
            <div className="card detail" key={selected.id}>
              <div className="detail-head"><span className="avatar big">{initials(selected.client)}</span>
                <div><h2>{selected.client} — {selected.awb}</h2><div className="small">{windowLeft(selected.replyWindowExpiresAt)} · Open {ageHours(selected.createdAt)}h</div></div></div>
              <div className="steps">{['Received','AI summary','Support reply','Sent'].map((label,i)=>(
                <div key={label} className={'step'+(stageOf(selected)>i?' done':'')+(stageOf(selected)===i+1?' current':'')}>
                  <span className="step-dot">{stageOf(selected)>i+1||(selected.status==='Sent'&&i===3)?'✓':i+1}</span>{label}</div>))}</div>
              <div className="progress"><div className="progress-bar" style={{width:(stageOf(selected)/4*100)+'%'}}></div></div>
              <span className={badgeClass(selected)}>{selected.deletedAt?'Deleted':selected.status}</span>
              <span className="badge">{selected.category} {selected.confidence!=null?selected.confidence+'%':''}</span>
              {(selected.tags||[]).map(tag=><span key={tag} className="badge">{tag}</span>)}
              {selected.priority==='High' && <span className="badge high">High priority</span>}
              <span className="badge">{selected.channel}</span>
              <span className="badge">{selected.serviceType||'C2C'}</span>
              {selected.source && <span className="badge">{selected.source}</span>}
              {deliveryBadge(selected)}
              <p className="small">Ticket {selected.id} · {selected.phone||selected.email||''} · Assignee: <b>{userName(selected.assigneeId)}</b></p>
              {selected.subject && <p className="small">Subject: {selected.subject}</p>}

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

              <b>Customer real message</b><div className="msg">{selected.message}</div>
              <b>AI summary — what support customer wants</b><div className="summary">{selected.summary||'Summary pending'}</div>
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
              {selected.messages?.length>1 && <><b>Full chat</b>{selected.messages.map((m,i)=><div className="msg" key={i}>{m.text}</div>)}</>}

              <hr/><b>Shipment status</b>
              {selected.shipment ? <div className="summary">
                <b>{selected.shipment.status}</b>{selected.shipment.location?' · '+selected.shipment.location:''}<br/>
                <span className="small">{selected.shipment.instruction||''} {selected.shipment.scanTime?'· Scan: '+new Date(selected.shipment.scanTime).toLocaleString():''}
                {selected.shipment.expectedDate?' · Expected: '+selected.shipment.expectedDate:''}<br/>{selected.shipment.note}</span></div>
              : <p className="small">Not fetched yet. Refresh to get {selected.partner||'Delhivery'} {selected.serviceType||'C2C'} status for this AWB.</p>}
              <button className="btn" disabled={busy} onClick={()=>refreshTracking(selected)}>Refresh shipment status</button>

              {selected.status==='Waiting for AWB' && <><hr/>
                <p className="small">AWB not given. Ask customer, or add AWB manually:</p>
                <button className="btn" onClick={()=>askAwb(selected)}>Ask AWB on WhatsApp</button>
                <div className="row"><input placeholder="Enter AWB manually" value={manualAwb} onChange={e=>setManualAwb(e.target.value)} />
                <button className="btn" onClick={()=>{ if(manualAwb.trim()){ patchTicket(selected,{awb:manualAwb.trim()},'AWB added.'); setManualAwb(''); }}}>Add AWB</button></div></>}

              <hr/><b>Support reply</b>
              <p className="small">Claude drafts with shipment facts, human edits, human approves send.</p>
              <button className="btn" disabled={busy} onClick={()=>draftWithClaude(selected)}>Draft reply with Claude</button>
              <textarea placeholder="Write or edit reply here..." value={drafts[selected.id]||''} onChange={e=>setDrafts({...drafts,[selected.id]:e.target.value})} />
              <p className="small">{selected.channel==='WhatsApp' ? (whatsappDirectSend ? 'Direct WhatsApp send active: Send this msg will deliver to customer from dashboard.' : 'Manual WhatsApp mode: Send this msg opens WhatsApp prefilled; connect CHATOMATIC_SEND_WEBHOOK for direct send.') : 'Email reply sends through n8n when configured, otherwise opens mail app prefilled.'}</p>
              <button className="btn primary" onClick={()=>sendReply(selected)}>Send this msg</button>
              {selected.status!=='Closed'
                ? <button className="btn" onClick={()=>patchTicket(selected,{status:'Closed'},'Ticket closed. Good work!')}>Close ticket</button>
                : <button className="btn" onClick={()=>patchTicket(selected,{status:selected.awb==='AWB pending'?'Waiting for AWB':'Waiting'},'Ticket reopened.')}>Reopen ticket</button>}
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

      {tab==='booking' && <>
        <div className="card"><h2>Book Pickup / Shipment</h2>
          <p className="small">Submitting creates a Pickup category ticket and auto-assigns it to the pickup owner. Public form link: <b>/book-pickup</b></p>
          <BookingForm onCreated={(d)=>{ setNotice('Pickup ticket created: ' + d.reference); loadAll(); }} />
        </div>
      </>}

      {tab==='admin' && isAdminMgr && <>
        <div className="kpis">
          {[['Total tickets',reports?.totals.tickets??'-'],['Open',reports?.totals.open??'-'],['Unassigned',reports?.totals.unassigned??'-'],['Waiting AWB',reports?.totals.waitingAwb??'-'],['High priority',reports?.totals.high??'-'],['Closed',reports?.totals.closed??'-']].map(([l,n],i)=>(
            <div className="kpi" key={l} style={{animationDelay:(i*60)+'ms'}}><div><div className="n">{n}</div><div className="l">{l}</div></div></div>))}
        </div>
        <div className="card"><h2>Evening admin summary email</h2>
          <p className="small">Daily 7:00 PM IST by Vercel Cron via n8n: pickups requested/arranged/completed, complicated cases, open by category, completed and pending by user.</p>
          <button className="btn" disabled={busy} onClick={previewSummary}>Preview summary</button>
          <button className="btn primary" disabled={busy} onClick={sendSummary}>Send evening summary now</button>
          {summary?.report && <div className="summary">
            <b>{summary.subject}</b><br/>
            <span className="small">Pickups: requested {summary.report.pickupsRequested} · arranged {summary.report.pickupsArranged} · completed {summary.report.pickupsCompleted} · pending {summary.report.pickupsPending}<br/>
            Complicated: {summary.report.complicatedCount} · Open: {summary.report.openTotal} · NDR: {summary.report.ndrOpen} · Delay: {summary.report.delayOpen}</span>
            <pre className="summary-pre">{summary.text}</pre>
          </div>}
        </div>
        <div className="card"><h2>Bulk transfer — user on leave</h2>
          <p className="small">Transfer all open tasks from one user to another in one click.</p>
          <div className="row">
            <label>From user<select value={transfer.fromUserId} onChange={e=>setTransfer({...transfer,fromUserId:e.target.value})}>
              <option value="">Select user</option>{users.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
            <label>To user<select value={transfer.toUserId} onChange={e=>setTransfer({...transfer,toUserId:e.target.value})}>
              <option value="">Select user</option>{users.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}</select></label>
          </div>
          <button className="btn primary" onClick={bulkTransfer}>Transfer all open tasks</button>
        </div>
        <div className="card"><h2>Category open counts</h2>
          <div>{CATEGORIES.map(c=><span key={c} className="badge">{c}: {reports?.categoryCounts?.[c]??0}</span>)}</div>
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
        <div className="card"><h2>Per-user performance</h2>
          <div className="table-wrap"><table><thead><tr><th>User</th><th>Open</th><th>Total</th><th>Completed</th><th>Today</th><th>This week</th><th>Avg resolution</th><th>Categories</th></tr></thead>
          <tbody>{(reports?.perUser||[]).map(r=><tr key={r.user.id}>
            <td><b>{r.user.name}</b><br/><span className="small">{r.user.role}{r.user.onLeave?' · on leave':''}</span></td>
            <td>{r.open}</td><td>{r.total}</td><td>{r.completed}</td><td>{r.doneToday}</td><td>{r.doneWeek}</td>
            <td>{r.avgResolutionHours!=null?r.avgResolutionHours+'h':'-'}</td>
            <td className="small">{Object.entries(r.byCategory).map(([c,n])=>c+': '+n).join(', ')||'-'}</td></tr>)}</tbody></table></div>
        </div>
        <div className="card"><h2>Category breakdown (open)</h2>
          {CATEGORIES.map(c=><div className="bar-row" key={c}><span>{c}</span>
            <div className="progress" style={{flex:1,margin:0}}><div className="progress-bar" style={{width:Math.min(100,(reports?.categoryCounts?.[c]||0)*12)+'%'}}></div></div>
            <b>{reports?.categoryCounts?.[c]??0}</b></div>)}
        </div>
      </>}
    </div>
  </>);
}
