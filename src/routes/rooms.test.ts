import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../index';

const COOKIE = 'kaboo';

async function register(email: string, password: string): Promise<string> {
  const res = await app.request('/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, username: email.split('@')[0] }),
  }, env);
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  const match = setCookie.match(new RegExp(`${COOKIE}=([^;]+)`));
  return match?.[1] ?? '';
}

describe('Room endpoints', () => {
  let cookie1: string;
  let cookie2: string;

  beforeEach(async () => {
    await env.KABOO_DB.batch([
      env.KABOO_DB.prepare('DELETE FROM room_registry'),
      env.KABOO_DB.prepare('DELETE FROM sessions'),
      env.KABOO_DB.prepare('DELETE FROM profiles'),
      env.KABOO_DB.prepare('DELETE FROM users'),
    ]);
    cookie1 = await register('host@test.com', 'password123');
    cookie2 = await register('player@test.com', 'password123');
  });

  it('POST /rooms creates room (201)', async () => {
    const res = await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
      body: JSON.stringify({}),
    }, env);
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.room.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(body.room.host).toBeDefined();
    expect(body.room.status).toBe('lobby');
  });

  it('GET /rooms returns room list', async () => {
    await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
      body: JSON.stringify({}),
    }, env);
    const res = await app.request('/rooms', {
      headers: { Cookie: `${COOKIE}=${cookie1}` },
    }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.rooms.length).toBe(1);
  });

  it('POST /rooms/join with valid code works', async () => {
    const createRes = await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
      body: JSON.stringify({}),
    }, env);
    const { room } = (await createRes.json()) as { room: { code: string } };

    const joinRes = await app.request('/rooms/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie2}` },
      body: JSON.stringify({ code: room.code }),
    }, env);
    expect(joinRes.status).toBe(200);
    const body = (await joinRes.json()) as any;
    expect(body.room.players.length).toBe(2);
  });

  it('POST /rooms/join with wrong code returns 404', async () => {
    const res = await app.request('/rooms/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie2}` },
      body: JSON.stringify({ code: 'ZZZZZZ' }),
    }, env);
    expect(res.status).toBe(404);
  });

  it('POST /rooms/:code/leave removes player', async () => {
    const createRes = await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
      body: JSON.stringify({}),
    }, env);
    const { room } = (await createRes.json()) as { room: { code: string } };

    await app.request('/rooms/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie2}` },
      body: JSON.stringify({ code: room.code }),
    }, env);

    const leaveRes = await app.request(`/rooms/${room.code}/leave`, {
      method: 'POST',
      headers: { Cookie: `${COOKIE}=${cookie2}` },
    }, env);
    expect(leaveRes.status).toBe(204);
  });

  it('POST /rooms/:code/start by non-host returns 403', async () => {
    const createRes = await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
      body: JSON.stringify({}),
    }, env);
    const { room } = (await createRes.json()) as { room: { code: string } };

    const startRes = await app.request(`/rooms/${room.code}/start`, {
      method: 'POST',
      headers: { Cookie: `${COOKIE}=${cookie2}` },
    }, env);
    expect(startRes.status).toBe(403);
  });

  it('4th room creation returns 409 CAP_REACHED', async () => {
    for (let i = 0; i < 3; i++) {
      await app.request('/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie1}` },
        body: JSON.stringify({}),
      }, env);
    }
    const fourth = await app.request('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${COOKIE}=${cookie2}` },
      body: JSON.stringify({}),
    }, env);
    expect(fourth.status).toBe(409);
    const body = (await fourth.json()) as any;
    expect(body.error).toBe('CAP_REACHED');
  });

  it('GET /rooms without auth returns 401', async () => {
    const res = await app.request('/rooms');
    expect(res.status).toBe(401);
  });
});
