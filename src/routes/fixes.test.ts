import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../index';
import { createRoom, getRoom, sweepStaleRooms, touchRoom, updateRoomStatus } from '../db/registry';

async function register(email: string): Promise<string> {
  const res = await app.request('/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.1.${Math.floor(Math.random() * 250)}.1` },
    body: JSON.stringify({ email, password: 'password123' }),
  }, env);
  const match = (res.headers.get('Set-Cookie') ?? '').match(/kaboo=([^;]+)/);
  return match?.[1] ?? '';
}

describe('request validation', () => {
  beforeEach(async () => {
    await env.KABOO_DB.batch([
      env.KABOO_DB.prepare('DELETE FROM room_registry'),
      env.KABOO_DB.prepare('DELETE FROM sessions'),
      env.KABOO_DB.prepare('DELETE FROM profiles'),
      env.KABOO_DB.prepare('DELETE FROM users'),
    ]);
  });

  it('malformed JSON is a 400, not a 500', async () => {
    for (const path of ['/auth/register', '/auth/session']) {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      }, env);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'VALIDATION' });
    }
  });

  it('a JSON null body is a 400', async () => {
    const res = await app.request('/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    }, env);
    expect(res.status).toBe(400);
  });

  it('register rejects a non-string username and defaults a blank one', async () => {
    const bad = await app.request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.1' },
      body: JSON.stringify({ email: 'a@test.com', password: 'password123', username: 42 }),
    }, env);
    expect(bad.status).toBe(400);

    const ok = await app.request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.2.0.2' },
      body: JSON.stringify({ email: 'blank@test.com', password: 'password123', username: '   ' }),
    }, env);
    expect(ok.status).toBe(201);
    const cookie = (ok.headers.get('Set-Cookie') ?? '').match(/kaboo=([^;]+)/)![1];
    const profile = await app.request('/profile', { headers: { Cookie: `kaboo=${cookie}` } }, env);
    expect(((await profile.json()) as { profile: { username: string } }).profile.username).toBe('blank');
  });

  it('join rejects a non-string code with 400', async () => {
    const cookie = await register('joiner@test.com');
    const res = await app.request('/rooms/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `kaboo=${cookie}` },
      body: JSON.stringify({ code: ['A', 'B', 'C', 'D', 'E', 'F'] }),
    }, env);
    expect(res.status).toBe(400);
  });

  it('refuses a WebSocket upgrade from a site that is not allow-listed', async () => {
    const cookie = await register('ws@test.com');
    const res = await app.request('/ABCDEF/ws', {
      headers: { Upgrade: 'websocket', Origin: 'https://evil.example', Cookie: `kaboo=${cookie}` },
    }, env);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'BAD_ORIGIN' });
  });

  it('still allows plain GETs from any origin (CORS handles reads)', async () => {
    const res = await app.request('/health', { headers: { Origin: 'https://evil.example' } }, env);
    expect(res.status).toBe(200);
  });
});

describe('abandoned games do not hold the room cap', () => {
  beforeEach(async () => {
    await env.KABOO_DB.prepare('DELETE FROM room_registry').run();
  });

  it('sweeps a playing room idle for over 2 hours', async () => {
    const created = await createRoom(env.KABOO_DB, 'h1');
    if (!created.ok) throw new Error('create failed');
    const code = created.room.code;
    await updateRoomStatus(env.KABOO_DB, code, 'playing');
    await env.KABOO_DB.prepare('UPDATE room_registry SET last_active_at = ? WHERE code = ?')
      .bind(Date.now() - 3 * 60 * 60 * 1000, code)
      .run();

    await sweepStaleRooms(env.KABOO_DB);
    expect((await getRoom(env.KABOO_DB, code))?.status).toBe('ended');
  });

  it('keeps a live game whose activity was refreshed', async () => {
    const created = await createRoom(env.KABOO_DB, 'h2');
    if (!created.ok) throw new Error('create failed');
    const code = created.room.code;
    await updateRoomStatus(env.KABOO_DB, code, 'playing');
    await env.KABOO_DB.prepare('UPDATE room_registry SET last_active_at = ? WHERE code = ?')
      .bind(Date.now() - 3 * 60 * 60 * 1000, code)
      .run();
    await touchRoom(env.KABOO_DB, code);

    await sweepStaleRooms(env.KABOO_DB);
    expect((await getRoom(env.KABOO_DB, code))?.status).toBe('playing');
  });

  it('frees a cap slot once three games are abandoned', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await createRoom(env.KABOO_DB, `host${i}`);
      if (!r.ok) throw new Error('create failed');
      await updateRoomStatus(env.KABOO_DB, r.room.code, 'playing');
    }
    expect((await createRoom(env.KABOO_DB, 'x')).ok).toBe(false);
    await env.KABOO_DB.prepare('UPDATE room_registry SET last_active_at = ?')
      .bind(Date.now() - 3 * 60 * 60 * 1000)
      .run();
    expect((await createRoom(env.KABOO_DB, 'x')).ok).toBe(true);
  });
});
