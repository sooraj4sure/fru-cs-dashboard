// Feature flags (env-driven, reversible).
//
// WHATSAPP_ENABLED — mail-only mode switch.
//   Unset / "false" (default): WhatsApp is paused. The Chatomatic webhook
//   acknowledges with 200 but creates no tickets, existing WhatsApp tickets
//   are hidden (not deleted) from lists, KPIs, graphs, reports and the
//   evening summary, and the UI presents Email + Booking Form only.
//   "true": previous WhatsApp behaviour returns in full.
export function whatsappEnabled() {
  return String(process.env.WHATSAPP_ENABLED || '').trim().toLowerCase() === 'true';
}

// True when a ticket should be visible/counted under the current mode.
export function ticketVisible(t) {
  return whatsappEnabled() || t?.channel !== 'WhatsApp';
}
