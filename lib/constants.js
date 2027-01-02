export const CATEGORIES = [
  'Pickup','NDR / Address','Delay / Stuck','Not Delivered','RTO / Return',
  'COD / Payment','Damage / Lost','Tracking / Status','Booking / New Shipment',
  'Address Change / Cancellation','Invoice / Billing','General Support',
];
export const ROLES = ['admin','manager','agent','accounts'];
export const STATUSES = ['Waiting','Waiting for AWB','In Progress','Sent','Closed'];
export const PARTNERS = ['Delhivery','Xpressbees','DTDC','Blue Dart','In-house','Other'];
export const SERVICE_TYPES = ['C2C','B2B','B2C'];
export const DEFAULT_SERVICE_TYPE = 'C2C';
// AWB Master sample file: exact headers only, no example/fake rows, so
// uploading the untouched sample imports nothing.
export const AWB_MASTER_SAMPLE_FILENAME = 'fru-awb-master-sample.csv';
export const AWB_MASTER_SAMPLE_CSV = 'AWB_NO,CLIENT_NAME,ORDER_NO\n';
