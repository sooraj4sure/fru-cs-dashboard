import crypto from 'crypto';
import { list, get } from './db.js';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
const secret = () => process.env.SESSION_SECRET || 'dev-only-change-me-session-secret';
export function makeSession(user) {
  const payload = Buffer.from(JSON.stringify({ uid: user.id, email: user.email, role: user.role, exp: Date.now() + 7 * 86400000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
export function parseSession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}
export function sessionCookie(token, req) {
  const host = req?.headers.get('host') || '';
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const secure = process.env.NODE_ENV === 'production' && !isLocal;
  return `fru_session=${token}; HttpOnly; Path=/; Max-Age=${7 * 86400}; SameSite=Lax${secure ? '; Secure' : ''}`;
}
export async function currentUser(req) {
  const cookie = req.headers.get('cookie') || '';
  const token = cookie.split(';').map(s => s.trim()).find(s => s.startsWith('fru_session='))?.slice('fru_session='.length);
  const session = parseSession(token ? decodeURIComponent(token) : '');
  if (!session) return null;
  const user = await get('users', session.uid);
  return user && user.active !== false && !user.deletedAt ? safeUser(user) : null;
}
export function safeUser(u) {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return rest;
}
export async function findUserByEmail(email) {
  const users = await list('users');
  const matches = users.filter(u => u.email.toLowerCase() === String(email || '').toLowerCase());
  return matches.find(u => u.active !== false && !u.deletedAt) || matches[0] || null;
}
