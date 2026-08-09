import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import { createSession, validateSession, deleteSession, deleteAllUserSessions } from './session';

async function seedUser(db: D1Database, id: string) {
  await db.prepare('INSERT INTO users (id, email, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, `${id}@test.com`, 'hash', 'salt', Date.now())
    .run();
}

describe('session', () => {
  beforeAll(async () => {
    await seedUser(env.KABOO_DB, 'u1');
    await seedUser(env.KABOO_DB, 'u2');
  });

  afterAll(async () => {
    await env.KABOO_DB.batch([
      env.KABOO_DB.prepare('DELETE FROM sessions'),
      env.KABOO_DB.prepare('DELETE FROM users'),
    ]);
  });

  it('create + validate round-trip', async () => {
    const raw = await createSession('u1', env.KABOO_DB);
    expect(raw.length).toBe(64); // 32 bytes hex
    const result = await validateSession(raw, env.KABOO_DB);
    expect(result?.userId).toBe('u1');
  });

  it('validate returns null for garbage token', async () => {
    const result = await validateSession('garbage', env.KABOO_DB);
    expect(result).toBeNull();
  });

  it('delete invalidates session', async () => {
    const raw = await createSession('u2', env.KABOO_DB);
    const result = await validateSession(raw, env.KABOO_DB);
    expect(result?.userId).toBe('u2');

    // Delete all user sessions
    await deleteAllUserSessions('u2', env.KABOO_DB);
    const result2 = await validateSession(raw, env.KABOO_DB);
    expect(result2).toBeNull();
  });
});
