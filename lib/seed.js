import { list, insert, get } from './db.js';
import { hashPassword } from './auth.js';
import { CATEGORIES } from './constants.js';

const DEMO_USERS = [
  { id:'usr-admin', name:'Admin (Demo)', email:'admin@fru.local', password:'Admin@123', role:'admin', categories:CATEGORIES },
  { id:'usr-pickup', name:'Pickup User (Demo)', email:'pickup@fru.local', password:'Pickup@123', role:'agent', categories:['Pickup','Booking / New Shipment'] },
  { id:'usr-ndr', name:'NDR User (Demo)', email:'ndr@fru.local', password:'Ndr@123', role:'agent', categories:['NDR / Address','Delay / Stuck','Not Delivered'] },
  { id:'usr-accounts', name:'Accounts User (Demo)', email:'accounts@fru.local', password:'Accounts@123', role:'accounts', categories:['COD / Payment','Invoice / Billing'] },
  { id:'usr-support', name:'Support User (Demo)', email:'support@fru.local', password:'Support@123', role:'agent', categories:['Tracking / Status','General Support','RTO / Return','Damage / Lost','Address Change / Cancellation'] },
];
export const DEFAULT_OWNERS = {
  'Pickup':'usr-pickup','Booking / New Shipment':'usr-pickup',
  'NDR / Address':'usr-ndr','Delay / Stuck':'usr-ndr','Not Delivered':'usr-ndr',
  'COD / Payment':'usr-accounts','Invoice / Billing':'usr-accounts',
  'Tracking / Status':'usr-support','General Support':'usr-support','RTO / Return':'usr-support',
  'Damage / Lost':'usr-support','Address Change / Cancellation':'usr-support',
};
let seeded = null;
export async function ensureSeed() {
  if (seeded) return seeded;
  seeded = (async () => {
    const users = await list('users');
    if (!users.length) {
      for (const u of DEMO_USERS) {
        const { password, ...rest } = u;
        await insert('users', { ...rest, passwordHash: hashPassword(password), onLeave:false, backupUserId:'', active:true, createdAt:new Date().toISOString() });
      }
    }
    if (!(await get('settings', 'main'))) {
      await insert('settings', { id:'main', categoryOwners: DEFAULT_OWNERS });
    }
    const tickets = await list('tickets');
    if (!tickets.length) {
      const now = Date.now();
      const demo = [
        { id:'TKT-DEMO1', channel:'WhatsApp', client:'Demo Customer', phone:'919800000001', email:'', awb:'1234567890123', partner:'Delhivery', serviceType:'C2C',
          category:'Not Delivered', confidence:92, tags:['delhivery'], priority:'Normal', status:'Waiting', assigneeId:'usr-ndr',
          message:'My Delhivery parcel is not delivered, AWB 1234567890123 please check.',
          summary:'Customer says Delhivery parcel is not delivered and wants a delivery update.',
          source:'Demo seed', createdAt:new Date(now-5*3600000).toISOString() },
        { id:'TKT-DEMO2', channel:'Email', client:'Demo Client', phone:'', email:'demo@example.com', awb:'9876543210987', partner:'Delhivery', serviceType:'B2C',
          category:'COD / Payment', confidence:90, tags:['cod'], priority:'Normal', status:'Waiting', assigneeId:'usr-accounts',
          subject:'COD remittance pending', message:'COD remittance kab milega? AWB 9876543210987',
          summary:'Client asks when COD remittance for the AWB will be paid.',
          source:'Demo seed', createdAt:new Date(now-26*3600000).toISOString() },
        { id:'TKT-DEMO3', channel:'WhatsApp', client:'Demo Customer 2', phone:'919800000002', email:'', awb:'AWB pending', partner:'Delhivery', serviceType:'C2C',
          category:'Delay / Stuck', confidence:85, tags:[], priority:'Normal', status:'Waiting for AWB', assigneeId:'usr-ndr',
          message:'Mera parcel delay ho gaya hai, kab milega?',
          summary:'Customer asks when the delayed parcel will be delivered (AWB not given yet).',
          source:'Demo seed', createdAt:new Date(now-2*3600000).toISOString() },
      ];
      for (const t of demo) {
        await insert('tickets', { ...t, messages:[{from:'customer',text:t.message,at:t.createdAt,messageId:''}],
          notes:[], history:[{at:t.createdAt,actor:'system',action:'created',details:'Demo seed'}],
          shipment:null, sentMessage:'', deletedAt:'', ignoredAt:'', ignoredBy:'', ignoreReason:'', closedAt:'', completedBy:'',
          updatedAt:t.createdAt, replyWindowExpiresAt:new Date(now+19*3600000).toISOString() });
      }
    }
  })();
  return seeded;
}
