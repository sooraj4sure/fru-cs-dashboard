'use client';
import { useState } from 'react';

const SLOTS = ['10 AM - 1 PM', '1 - 4 PM', '4 - 7 PM'];
const empty = { client: '', contact: '', mobile: '', email: '', address: '', landmark: '', pincode: '',
  boxes: '', weight: '', size: '', product: '', destination: '', destinationPincode: '',
  serviceType: 'C2C', payment: 'COD', codAmount: '', pickupDate: '', slot: SLOTS[0], notes: '', website: '' };

export default function BookingForm({ onCreated }) {
  const [form, setForm] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await fetch('/api/book-pickup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(form) });
      const d = await r.json();
      if (!d.ok) { setError(d.error || 'Booking failed. Please check details.'); }
      else { setDone(d); if (onCreated) onCreated(d); }
    } catch { setError('Network error. Please try again or call support.'); }
    setBusy(false);
  }

  if (done) return (
    <div className="booking-success">
      <div className="success-icon">✓</div>
      <h2>Pickup request received</h2>
      <p>Our team will update you soon.</p>
      <p>Booking reference: <b>{done.reference}</b></p>
      <button className="btn" onClick={() => { setDone(null); setForm(empty); }}>Book another pickup</button>
    </div>
  );

  return (
    <form onSubmit={submit}>
      {error && <div className="notice">{error}</div>}
      <div className="row">
        <label>Client / Company *<input value={form.client} onChange={set('client')} required /></label>
        <label>Contact person *<input value={form.contact} onChange={set('contact')} required /></label>
        <label>Mobile *<input value={form.mobile} onChange={set('mobile')} inputMode="tel" required /></label>
        <label>Email<input value={form.email} onChange={set('email')} type="email" /></label>
      </div>
      <label>Pickup address *<textarea value={form.address} onChange={set('address')} required /></label>
      <div className="row">
        <label>Landmark<input value={form.landmark} onChange={set('landmark')} /></label>
        <label>Pincode *<input value={form.pincode} onChange={set('pincode')} required /></label>
        <label>Number of boxes *<input value={form.boxes} onChange={set('boxes')} inputMode="numeric" required /></label>
        <label>Weight *<input value={form.weight} onChange={set('weight')} placeholder="e.g. 12 kg" required /></label>
        <label>Size / dimensions<input value={form.size} onChange={set('size')} placeholder="e.g. 40x30x30 cm" /></label>
        <label>Product<input value={form.product} onChange={set('product')} placeholder="e.g. Garments" /></label>
        <label>Destination city *<input value={form.destination} onChange={set('destination')} required /></label>
        <label>Destination pincode<input value={form.destinationPincode} onChange={set('destinationPincode')} /></label>
        <label>Shipment type<select value={form.serviceType} onChange={set('serviceType')}><option value="C2C">C2C</option><option value="B2B">B2B</option><option value="B2C">B2C</option></select></label>
        <label>Payment<select value={form.payment} onChange={set('payment')}><option>COD</option><option>Prepaid</option></select></label>
        {form.payment === 'COD' && <label>COD amount (Rs) *<input value={form.codAmount} onChange={set('codAmount')} inputMode="numeric" required /></label>}
        <label>Pickup date *<input type="date" value={form.pickupDate} onChange={set('pickupDate')} required /></label>
        <label>Time slot<select value={form.slot} onChange={set('slot')}>{SLOTS.map(s => <option key={s}>{s}</option>)}</select></label>
      </div>
      <label>Notes<textarea value={form.notes} onChange={set('notes')} /></label>
      <input value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off"
        style={{ position: 'absolute', left: '-9999px', opacity: 0 }} aria-hidden="true" />
      <button className="btn primary" style={{ width: '100%' }} disabled={busy}>
        {busy ? 'Booking pickup...' : 'Book Pickup'}
      </button>
    </form>
  );
}
