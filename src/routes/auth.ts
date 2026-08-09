import { Hono } from 'hono';
import { hashPassword, verifyPassword } from '../auth/password';
import {
  createSession,
  deleteAllUserSessions,
  hashTokenRaw,
  validateSession,
} from '../auth/session';
import { sendSecurityEmail } from '../auth/email';
import { sessionMiddleware } from '../middleware/session';
import type { Env } from '../index';

const COOKIE_NAME = 'kaboo';
const SESSION_DAYS = 30;

export const authRouter = new Hono<{ Bindings: Env; Variables: { userId: string; email: string } }>();

// Register
authRouter.post('/auth/register', async (c) => {
  const { email, password, username } = await c.req.json<{ email: string; password: string; username?: string }>();

  if (!email || !password || password.length < 6) {
    return c.json({ error: 'VALIDATION', message: 'Email and password (min 6) required' }, 400);
  }

  // Check duplicate
  const existing = await c.env.KABOO_DB
    .prepare('SELECT id FROM users WHERE email = ?')
    .bind(email.toLowerCase())
    .first();
  if (existing) {
    return c.json({ error: 'EMAIL_TAKEN', message: 'Email already registered' }, 409);
  }

  const { hash, salt } = await hashPassword(password);
  const id = crypto.randomUUID();
  const now = Date.now();

  await c.env.KABOO_DB.batch([
    c.env.KABOO_DB.prepare('INSERT INTO users (id, email, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, email.toLowerCase(), hash, salt, now),
    c.env.KABOO_DB.prepare('INSERT INTO profiles (id, games_played, wins, best_score) VALUES (?, 0, 0, NULL)').bind(id),
  ]);

  const token = await createSession(id, c.env.KABOO_DB);

  // Best-effort email (fire-and-forget)
  sendSecurityEmail('signup', email).catch(() => {});

  c.header('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
  return c.json({ user: { id, email } }, 201);
});

// Login
authRouter.post('/auth/session', async (c) => {
  const { email, password } = await c.req.json<{ email: string; password: string }>();

  if (!email || !password) {
    return c.json({ error: 'VALIDATION', message: 'Email and password required' }, 400);
  }

  const user = await c.env.KABOO_DB
    .prepare('SELECT id, email, pw_hash, pw_salt FROM users WHERE email = ?')
    .bind(email.toLowerCase())
    .first<{ id: string; email: string; pw_hash: string; pw_salt: string }>();

  if (!user) {
    return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
  }

  const ok = await verifyPassword(password, user.pw_hash, user.pw_salt);
  if (!ok) {
    return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
  }

  // Kick old session (single active session per account)
  await deleteAllUserSessions(user.id, c.env.KABOO_DB);

  const token = await createSession(user.id, c.env.KABOO_DB);

  // Best-effort security email
  sendSecurityEmail('login', user.email).catch(() => {});

  c.header('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
  return c.json({ user: { id: user.id, email: user.email } });
});

// Logout
authRouter.delete('/auth/session', sessionMiddleware, async (c) => {
  const token = getCookie(c, COOKIE_NAME);
  if (token) {
    const tokenHash = hashTokenRaw(token);
    await c.env.KABOO_DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  c.header('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  return c.body(null, 204);
});

// Get current user
authRouter.get('/auth/me', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const profile = await c.env.KABOO_DB
    .prepare('SELECT games_played, wins, best_score FROM profiles WHERE id = ?')
    .bind(userId)
    .first<{ games_played: number; wins: number; best_score: number | null }>();

  return c.json({
    user: { id: userId, email: c.get('email') },
    profile: profile ?? { games_played: 0, wins: 0, best_score: null },
  });
});
