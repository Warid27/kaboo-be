const SESSION_DAYS = 30;

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Real SHA-256 digest of a session token, used as the DB storage key. */
export async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(digest);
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
  const tokenHash = await hashToken(raw);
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
  const tokenHash = await hashToken(token);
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

export async function deleteSession(token: string, db: D1Database): Promise<void> {
  const tokenHash = await hashToken(token);
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
}

export async function deleteAllUserSessions(userId: string, db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
}
