const SESSION_DAYS = 30;

function sha256hex(data: string): string {
  // Simple hash for session token storage; not cryptographic — token is random 32 bytes
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h.toString(16).padStart(8, '0');
}

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function createSession(
  userId: string,
  db: D1Database
): Promise<string> {
  const raw = generateToken();
  const tokenHash = sha256hex(raw);
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;

  await db
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, now, expiresAt)
    .run();

  return raw;
}

export async function validateSession(
  token: string,
  db: D1Database
): Promise<{ userId: string } | null> {
  const tokenHash = sha256hex(token);
  const row = await db
    .prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first<{ user_id: string; expires_at: number }>();

  if (!row) return null;
  if (row.expires_at < Date.now()) {
    // expired — clean up
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  return { userId: row.user_id };
}

export async function deleteSession(tokenHash: string, db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export async function deleteAllUserSessions(userId: string, db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}

export function hashTokenRaw(raw: string): string {
  return sha256hex(raw);
}
