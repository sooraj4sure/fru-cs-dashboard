// Courier adapter. Delhivery first; other partners return labelled demo
// status until their API adapters are added.
//
// Delhivery One can hold separate client accounts (for FR U: a Domestic
// C2C client, B2B Surface, Domestic/B2C). Each client account has its own
// API token, so tracking picks the token matching the ticket serviceType:
//   C2C -> DELHIVERY_API_TOKEN_C2C
//   B2B -> DELHIVERY_API_TOKEN_B2B
//   B2C -> DELHIVERY_API_TOKEN_B2C
// DELHIVERY_API_TOKEN remains the fallback/default for any service.
export const SERVICE_TYPES = ['C2C', 'B2B', 'B2C'];
export const DEFAULT_SERVICE_TYPE = 'C2C';
export const DELHIVERY_TOKEN_ENV = {
  C2C: 'DELHIVERY_API_TOKEN_C2C',
  B2B: 'DELHIVERY_API_TOKEN_B2B',
  B2C: 'DELHIVERY_API_TOKEN_B2C',
};

export function normalizeServiceType(value) {
  const v = String(value || '').trim().toUpperCase();
  return SERVICE_TYPES.includes(v) ? v : DEFAULT_SERVICE_TYPE;
}

// Returns { token, envName, serviceType, source } where source is
// 'service' (matched client token), 'fallback' (DELHIVERY_API_TOKEN) or
// 'missing' (no token at all; envName names the var to set).
export function selectDelhiveryToken(serviceType, env = process.env) {
  const service = normalizeServiceType(serviceType);
  const envName = DELHIVERY_TOKEN_ENV[service];
  const serviceToken = String(env?.[envName] || '').trim();
  if (serviceToken) return { token: serviceToken, envName, serviceType: service, source: 'service' };
  const fallbackToken = String(env?.DELHIVERY_API_TOKEN || '').trim();
  if (fallbackToken) return { token: fallbackToken, envName: 'DELHIVERY_API_TOKEN', serviceType: service, source: 'fallback' };
  return { token: '', envName, serviceType: service, source: 'missing' };
}

function demoStatus(awb, partner, serviceType, note) {
  const statuses = [
    { status: 'In Transit', location: 'Jaipur Hub', instruction: 'Shipment is moving towards destination' },
    { status: 'Out for Delivery', location: 'Destination city', instruction: 'Delivery attempt expected today' },
    { status: 'NDR - Customer Not Available', location: 'Destination hub', instruction: 'Reattempt will be scheduled' },
  ];
  const n = String(awb).split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const s = statuses[n % statuses.length];
  return { partner, serviceType, awb, ...s, scanTime: new Date(Date.now() - 5 * 3600000).toISOString(),
    expectedDate: '', demo: true,
    note: note || 'Demo status - connect courier API token for live data' };
}
function parseDelhivery(data, awb, serviceType, tokenEnvName) {
  const shipment = data?.ShipmentData?.[0]?.Shipment || data?.shipment || data || {};
  const statusObj = shipment.Status || shipment.status || {};
  const scans = shipment.Scans || shipment.scans || [];
  const lastScan = scans[scans.length - 1]?.ScanDetail || scans[scans.length - 1] || {};
  return {
    partner: 'Delhivery', serviceType, awb,
    status: statusObj.Status || statusObj.status || shipment.status || 'Status received',
    location: lastScan.ScannedLocation || lastScan.location || statusObj.StatusLocation || '',
    instruction: statusObj.Instructions || lastScan.Instructions || '',
    scanTime: statusObj.StatusDateTime || lastScan.ScanDateTime || lastScan.date || '',
    expectedDate: shipment.ExpectedDeliveryDate || shipment.expected_delivery_date || '',
    demo: false, tokenEnv: tokenEnvName,
    note: `Live from Delhivery API (${serviceType} client, ${tokenEnvName})`,
  };
}
export async function trackShipment(awb, partner = 'Delhivery', serviceType = DEFAULT_SERVICE_TYPE) {
  if (!awb || awb === 'AWB pending') return { error: 'AWB not given yet' };
  const service = normalizeServiceType(serviceType);
  if (partner !== 'Delhivery') {
    return demoStatus(awb, partner, service,
      `Demo status - ${partner} API adapter is not connected yet (service type ${service})`);
  }
  const picked = selectDelhiveryToken(service);
  if (!picked.token) {
    return demoStatus(awb, partner, service,
      `Demo status - set ${picked.envName} (or fallback DELHIVERY_API_TOKEN) for live Delhivery ${service} tracking`);
  }
  try {
    const url = 'https://track.delhivery.com/api/v1/packages/json/?waybill=' + encodeURIComponent(awb);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { Authorization: 'Token ' + picked.token, Accept: 'application/json' } });
    clearTimeout(timer);
    if (!res.ok) throw new Error('Delhivery API ' + res.status);
    return parseDelhivery(await res.json(), awb, service, picked.envName);
  } catch (e) {
    return { ...demoStatus(awb, partner, service),
      note: `Delhivery ${service} API failed (${e.message}) using ${picked.envName} - showing demo status` };
  }
}
