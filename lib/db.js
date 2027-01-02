import fs from 'fs';
import path from 'path';

// MongoDB when MONGODB_URI is set; otherwise local JSON file store so
// demo/local testing works without any database. Storage mode is labelled
// in API responses and logs.
export const STORAGE_MODE = process.env.MONGODB_URI ? 'mongodb' : 'file-fallback';
const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/fru-ops-data' : path.join(process.cwd(), 'data'));
const DATA_FILE = path.join(DATA_DIR, 'db.json');
const COLLECTIONS = ['users','tickets','settings','audit','debug','awb_master','awb_uploads','skipped_mails','mail_runs','whatsapp_days','whatsapp_conversations','ai_usage','bluedart_bulk_jobs'];

let mongoClientPromise = null;
async function mongoDb() {
  const { MongoClient } = await import('mongodb');
  if (!mongoClientPromise) {
    mongoClientPromise = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 }).connect();
  }
  const client = await mongoClientPromise;
  return client.db(process.env.MONGODB_DB || 'fru_ops');
}
function readFile() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return Object.fromEntries(COLLECTIONS.map(c => [c, []])); }
}
function writeFile(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}
const strip = (doc) => { if (!doc) return null; const { _id, ...rest } = doc; return { id: _id, ...rest }; };

export async function list(coll) {
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    return (await db.collection(coll).find({}).toArray()).map(strip);
  }
  return readFile()[coll] || [];
}
export async function get(coll, id) {
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    return strip(await db.collection(coll).findOne({ _id: id }));
  }
  return (readFile()[coll] || []).find(d => d.id === id) || null;
}
export async function insert(coll, doc) {
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    const { id, ...rest } = doc;
    await db.collection(coll).insertOne({ _id: id, ...rest });
    return doc;
  }
  const db = readFile(); db[coll] = db[coll] || []; db[coll].unshift(doc); writeFile(db);
  return doc;
}
export async function update(coll, id, patch) {
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    const { id: _ignore, ...rest } = patch;
    await db.collection(coll).updateOne({ _id: id }, { $set: rest });
    return get(coll, id);
  }
  const db = readFile();
  const doc = (db[coll] || []).find(d => d.id === id);
  if (!doc) return null;
  Object.assign(doc, patch); writeFile(db);
  return doc;
}
export async function removeMany(coll, ids) {
  const listIds = [...new Set(ids || [])].filter(Boolean);
  if (!listIds.length) return 0;
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    const result = await db.collection(coll).deleteMany({ _id: { $in: listIds } });
    return result.deletedCount || 0;
  }
  const db = readFile();
  const before = (db[coll] || []).length;
  db[coll] = (db[coll] || []).filter(d => !listIds.includes(d.id));
  writeFile(db);
  return before - db[coll].length;
}
export async function addAudit(actor, action, ticketId = '', details = '') {
  const entry = { id: 'aud-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    at: new Date().toISOString(), actor: actor?.email || actor || 'system', action, ticketId, details };
  try { await insert('audit', entry); } catch {}
  return entry;
}

export async function pruneCollection(coll, max, sortField = 'at') {
  if (!Number.isFinite(max) || max < 0) return 0;
  if (STORAGE_MODE === 'mongodb') {
    const db = await mongoDb();
    const old = await db.collection(coll).find({}, { projection: { _id: 1 } })
      .sort({ [sortField]: -1 }).skip(max).toArray();
    if (!old.length) return 0;
    const result = await db.collection(coll).deleteMany({ _id: { $in: old.map(d => d._id) } });
    return result.deletedCount || 0;
  }
  const db = readFile();
  const rows = [...(db[coll] || [])].sort((a, b) => String(b[sortField] || '').localeCompare(String(a[sortField] || '')));
  const removed = Math.max(0, rows.length - max);
  if (removed) { db[coll] = rows.slice(0, max); writeFile(db); }
  return removed;
}

export async function ensureIndex(coll, keys, options = {}) {
  if (STORAGE_MODE !== 'mongodb') return false;
  const db = await mongoDb();
  await db.collection(coll).createIndex(keys, options);
  return true;
}
