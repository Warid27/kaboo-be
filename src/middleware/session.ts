import { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { validateSession } from '../auth/session';
import type { Env } from '../index';

const COOKIE_NAME = 'kaboo';

export async function sessionMiddleware(c: Context<{ Bindings: Env; Variables: { userId: string; email: string } }>, next: Next) {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) {
    return c.json({ error: 'NOT_AUTHED', message: 'Please sign in' }, 401);
  }

  const session = await validateSession(token, c.env.KABOO_DB);
  if (!session) {
    return c.json({ error: 'SESSION_EXPIRED', message: 'Session expired' }, 401);
  }

  const user = await c.env.KABOO_DB
    .prepare('SELECT id, email FROM users WHERE id = ?')
    .bind(session.userId)
    .first<{ id: string; email: string }>();

  if (!user) {
    return c.json({ error: 'USER_NOT_FOUND', message: 'User not found' }, 401);
  }

  c.set('userId', user.id);
  c.set('email', user.email);
  await next();
}
