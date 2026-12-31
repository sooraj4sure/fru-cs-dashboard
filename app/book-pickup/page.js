'use client';
import BookingForm from '../booking-form';

export default function BookPickupPage() {
  return (
    <div className="booking-wrap">
      <div className="card booking-card">
        <div className="brand" style={{ justifyContent: 'center', marginBottom: 6 }}>
          <div className="fru-logo fru-logo-booking"><img src="/fru-logo.svg" alt="FR U Logistics logo" /></div>
          <div><h1 style={{ margin: 0, fontSize: 22 }}>FR U Logistics</h1>
            <div className="small">Pickup / Shipment Booking</div></div>
        </div>
        <p className="small" style={{ textAlign: 'center' }}>
          Fill the details and our pickup team will update you soon.
        </p>
        <BookingForm />
      </div>
    </div>
  );
}
