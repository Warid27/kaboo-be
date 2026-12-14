import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { hashPassword, verifyPassword } from '../auth/password';
import {
  createSession,
  deleteSession,
  deleteAllUserSessions,
} from '../auth/session';
import { sendSecurityEmail } from '../auth/email';
import { sessionMiddleware } from '../middleware/session';
import { checkRate, clientIp } from '../middleware/security';
import type { Env } from '../index';

const COOKIE_NAME = 'kaboo';
const SESSION_DAYS = 30;

export const authRouter = new Hono<{ Bindings: Env; Variables: { userId: string; email: string } }>();

function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
}

// Register
authRouter.post('/auth/register', async (c) => {
  const { email, password, username } = (await c.req.json<{ email?: unknown; password?: unknown; username?: unknown } | null>()) ?? {};

  if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 6) {
    return c.json({ error: 'VALIDATION', message: 'Email and password (min 6) required' }, 400);
  }
  if (username !== undefined && username !== null && typeof username !== 'string') {
    return c.json({ error: 'VALIDATION', message: 'username must be a string' }, 400);
  }
  const displayName = (typeof username === 'string' ? username.trim().slice(0, 32) : '') || email.split('@')[0];

  // Registration spam ceiling per IP
  const limited = checkRate(`register ${clientIp(c)}`, { windowMs: 15 * 60_000, max: 20 });
  if (limited) return limited;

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
    c.env.KABOO_DB.prepare('INSERT INTO profiles (id, display_name, games_played, wins, best_score) VALUES (?, ?, 0, 0, NULL)').bind(id, displayName),
  ]);

  const token = await createSession(id, c.env.KABOO_DB);

  // Best-effort email (fire-and-forget)
  sendSecurityEmail('signup', email).catch(() => {});

  c.header('Set-Cookie', sessionCookie(token));
  return c.json({ user: { id, email: email.toLowerCase() } }, 201);
});

// Login
authRouter.post('/auth/session', async (c) => {
  const { email, password } = (await c.req.json<{ email?: unknown; password?: unknown } | null>()) ?? {};

  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return c.json({ error: 'VALIDATION', message: 'Email and password required' }, 400);
  }

  // Targeted brute-force protection: per account+IP, plus a wide IP ceiling.
  const limited =
    checkRate(`login-acct ${clientIp(c)} ${email.toLowerCase()}`, { windowMs: 15 * 60_000, max: 10 }) ??
    checkRate(`login-ip ${clientIp(c)}`, { windowMs: 15 * 60_000, max: 100 });
  if (limited) return limited;

  const user = await c.env.KABOO_DB
    .prepare('SELECT id, email, pw_hash, pw_salt FROM users WHERE email = ?')
    .bind(email.toLowerCase())
    .first<{ id: string; email: string; pw_hash: string; pw_salt: string }>();

  // Run PBKDF2 even for unknown emails so timing does not enumerate accounts
  const fakeHash = user ? user.pw_hash : '0'.repeat(64);
  const fakeSalt = user ? user.pw_salt : '0'.repeat(32);
  const ok = await verifyPassword(password, fakeHash, fakeSalt);

  if (!user || !ok) {
    return c.json({ error: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401);
  }

  // Kick old session (single active session per account)
  await deleteAllUserSessions(user.id, c.env.KABOO_DB);

  const token = await createSession(user.id, c.env.KABOO_DB);

  // Best-effort security email
  sendSecurityEmail('login', user.email).catch(() => {});

  c.header('Set-Cookie', sessionCookie(token));
  return c.json({ user: { id: user.id, email: user.email } });
});

// Logout
authRouter.delete('/auth/session', sessionMiddleware, async (c) => {
  const token = getCookie(c, COOKIE_NAME);
  if (token) {
    await deleteSession(token, c.env.KABOO_DB);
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

// Profile — read
authRouter.get('/profile', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const row = await c.env.KABOO_DB
    .prepare(
      `SELECT u.id, u.created_at, p.display_name, p.avatar_url, p.games_played, p.wins, p.best_score
       FROM users u LEFT JOIN profiles p ON p.id = u.id WHERE u.id = ?`
    )
    .bind(userId)
    .first<{
      id: string;
      created_at: number;
      display_name: string | null;
      avatar_url: string | null;
      games_played: number;
      wins: number;
      best_score: number | null;
    }>();

  if (!row) return c.json({ error: 'NOT_FOUND', message: 'User not found' }, 404);

  return c.json({
    profile: {
      id: row.id,
      username: row.display_name ?? c.get('email').split('@')[0],
      avatarUrl: row.avatar_url,
      createdAt: new Date(row.created_at).toISOString(),
    },
    stats: {
      gamesPlayed: row.games_played ?? 0,
      totalScore: row.best_score ?? 0,
      lastPlayedAt: null as string | null,
    },
    history: [] as Array<{ gameId: string; status: string | null; finalScore: number | null; playedAt: string | null }>,
  });
});

// Profile — update (display name / avatar only)
authRouter.patch('/profile', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ username?: unknown; displayName?: unknown; avatarUrl?: unknown }>().catch(() => null);
  if (!body) return c.json({ error: 'VALIDATION', message: 'Invalid JSON body' }, 400);

  const sets: string[] = [];
  const binds: (string | null)[] = [];

  const name = body.username ?? body.displayName;
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length < 1 || name.length > 32) {
      return c.json({ error: 'VALIDATION', message: 'username must be 1-32 characters' }, 400);
    }
    sets.push('display_name = ?');
    binds.push(name.trim());
  }

  if (body.avatarUrl !== undefined) {
    if (body.avatarUrl !== null && (typeof body.avatarUrl !== 'string' || !/^https?:\/\//i.test(body.avatarUrl) || body.avatarUrl.length > 512)) {
      return c.json({ error: 'VALIDATION', message: 'avatarUrl must be an http(s) URL or null' }, 400);
    }
    sets.push('avatar_url = ?');
    binds.push(body.avatarUrl);
  }

  if (sets.length === 0) {
    return c.json({ error: 'VALIDATION', message: 'Nothing to update' }, 400);
  }
  // Only whitelisted columns are ever interpolated (see sets above).
  await c.env.KABOO_DB
    .prepare(`UPDATE profiles SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds, userId)
    .run();

  // FE expects the updated profile in the response body (not 204 empty).
  const row = await c.env.KABOO_DB
    .prepare(
      `SELECT u.id, u.created_at, p.display_name, p.avatar_url, p.games_played, p.wins, p.best_score
       FROM users u LEFT JOIN profiles p ON p.id = u.id WHERE u.id = ?`
    )
    .bind(userId)
    .first<{
      id: string;
      created_at: number;
      display_name: string | null;
      avatar_url: string | null;
      games_played: number;
      wins: number;
      best_score: number | null;
    }>();

  if (!row) return c.json({ error: 'NOT_FOUND', message: 'User not found' }, 404);

  return c.json({
    profile: {
      id: row.id,
      username: row.display_name ?? c.get('email').split('@')[0],
      avatarUrl: row.avatar_url,
      createdAt: new Date(row.created_at).toISOString(),
    },
    stats: {
      gamesPlayed: row.games_played ?? 0,
      totalScore: row.best_score ?? 0,
      lastPlayedAt: null as string | null,
    },
    history: [] as Array<{ gameId: string; status: string | null; finalScore: number | null; playedAt: string | null }>,
  });
});
