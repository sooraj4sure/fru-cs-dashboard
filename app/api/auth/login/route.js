import { NextResponse } from 'next/server';
import { ensureSeed } from '@/lib/seed';
import { findUserByEmail, verifyPassword, makeSession, sessionCookie, safeUser } from '@/lib/auth';
export async function POST(req) {
  await ensureSeed();
  const { email, password } = await req.json().catch(() => ({}));
  const user = await findUserByEmail(email);
  if (!user || user.active === false || !verifyPassword(String(password || ''), user.passwordHash)) {
    return NextResponse.json({ ok: false, error: 'Wrong email or password' }, { status: 401 });
  }
  const res = NextResponse.json({ ok: true, user: safeUser(user) });
  res.headers.set('Set-Cookie', sessionCookie(makeSession(user), req));
  return res;
}
