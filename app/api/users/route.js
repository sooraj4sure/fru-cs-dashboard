import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { currentUser, safeUser, hashPassword, findUserByEmail } from '@/lib/auth';
import { list, get, insert, update, addAudit } from '@/lib/db';
import { CATEGORIES, ROLES } from '@/lib/constants';
export async function GET(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Login required' }, { status: 401 });
  const includeDeleted = new URL(req.url).searchParams.get('includeDeleted') === '1' && user.role === 'admin';
  const users = (await list('users')).filter(u => includeDeleted || (u.active !== false && !u.deletedAt));
  return NextResponse.json({ ok: true, users: users.map(safeUser) });
}
export async function POST(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
  const b = await req.json().catch(() => ({}));
  if (!b.name || !b.email || !b.password) return NextResponse.json({ ok: false, error: 'Name, email, password required' }, { status: 400 });
  const existing = await findUserByEmail(b.email);
  if (existing && existing.active !== false && !existing.deletedAt) return NextResponse.json({ ok: false, error: 'Email already exists' }, { status: 409 });
  const doc = { id: 'usr-' + Date.now().toString(36), name: b.name, email: String(b.email).toLowerCase(),
    passwordHash: hashPassword(String(b.password)), role: ROLES.includes(b.role) ? b.role : 'agent',
    categories: Array.isArray(b.categories) ? b.categories.filter(c => CATEGORIES.includes(c)) : [],
    onLeave: false, backupUserId: b.backupUserId || '', active: true, createdAt: new Date().toISOString() };
  await insert('users', doc);
  await addAudit(user, 'user-created', '', doc.email);
  return NextResponse.json({ ok: true, user: safeUser(doc) });
}
export async function PATCH(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
  const b = await req.json().catch(() => ({}));
  if (!b.id) return NextResponse.json({ ok: false, error: 'id required' }, { status: 400 });
  const patch = {};
  if (b.role && ROLES.includes(b.role)) patch.role = b.role;
  if (Array.isArray(b.categories)) patch.categories = b.categories.filter(c => CATEGORIES.includes(c));
  if (b.onLeave !== undefined) patch.onLeave = Boolean(b.onLeave);
  if (b.backupUserId !== undefined) patch.backupUserId = b.backupUserId;
  if (b.active !== undefined) patch.active = Boolean(b.active);
  if (b.name) patch.name = b.name;
  if (b.password) patch.passwordHash = hashPassword(String(b.password));
  const updated = await update('users', b.id, patch);
  await addAudit(user, 'user-updated', '', b.id + ' ' + Object.keys(patch).join(','));
  return NextResponse.json({ ok: true, user: safeUser(updated) });
}

// Soft-delete user (admin only). History preserved; user cannot login and
// is excluded from assignment/report active lists. Open tickets move to
// transferToId, or Unassigned when not chosen.
export async function DELETE(req) {
  await ensureSeed();
  const user = await currentUser(req);
  if (!user || user.role !== 'admin') return NextResponse.json({ ok: false, error: 'Admin only' }, { status: 403 });
  const b = await req.json().catch(() => ({}));
  if (!b.id) return NextResponse.json({ ok: false, error: 'id required' }, { status: 400 });
  if (b.id === user.id) return NextResponse.json({ ok: false, error: 'You cannot delete yourself' }, { status: 400 });
  const target = await get('users', b.id);
  if (!target || target.deletedAt) return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 });
  const users = await list('users');
  const activeAdmins = users.filter(u => u.role === 'admin' && u.active !== false && !u.deletedAt);
  if (target.role === 'admin' && activeAdmins.length <= 1) {
    return NextResponse.json({ ok: false, error: 'Cannot delete the last active admin' }, { status: 400 });
  }
  let transferToId = b.transferToId || '';
  if (transferToId) {
    const dest = await get('users', transferToId);
    if (!dest || dest.active === false || dest.deletedAt || transferToId === b.id) {
      return NextResponse.json({ ok: false, error: 'Transfer target is not an active user' }, { status: 400 });
    }
  }
  const now = new Date().toISOString();
  const tickets = await list('tickets');
  const open = tickets.filter(t => t.assigneeId === b.id && !t.deletedAt && !['Closed','Sent'].includes(t.status));
  for (const t of open) {
    await update('tickets', t.id, { assigneeId: transferToId, updatedAt: now,
      history: [...(t.history || []), { at: now, actor: user.email, action: 'assignee-deleted-transfer',
        details: `${target.email} deleted -> ${transferToId || 'unassigned'}` }] });
  }
  // Clear category-owner and backup references to the deleted user.
  const settings = await get('settings', 'main');
  if (settings?.categoryOwners) {
    const owners = { ...settings.categoryOwners };
    for (const c of Object.keys(owners)) if (owners[c] === b.id) owners[c] = transferToId || '';
    await update('settings', 'main', { categoryOwners: owners });
  }
  for (const u of users) {
    if (u.backupUserId === b.id && !u.deletedAt) await update('users', u.id, { backupUserId: '' });
  }
  const deleted = await update('users', b.id, { active: false, deletedAt: now, deletedBy: user.email, onLeave: false });
  await addAudit(user, 'user-deleted', '', `${target.email} soft-deleted; ${open.length} open tickets -> ${transferToId || 'unassigned'}`);
  return NextResponse.json({ ok: true, user: safeUser(deleted), transferred: open.length, transferToId: transferToId || '' });
}
