import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startWrangler, type WranglerHandle } from './wrangler-helper';

let wr: WranglerHandle;

beforeAll(async () => {
  wr = await startWrangler(8787);
}, 45_000);

afterAll(async () => {
  await wr?.stop();
});

async function register(email: string, password: string): Promise<string> {
  const res = await fetch(`${wr.baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, username: email.split('@')[0] }),
  });
  expect(res.ok).toBe(true);
  const cookie = res.headers.get('set-cookie');
  expect(cookie).toBeTruthy();
  return cookie!;
}

function cookieHeader(raw: string): string {
  return raw.split(';')[0];
}

async function createRoom(cookie: string): Promise<string> {
  const res = await fetch(`${wr.baseUrl}/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(cookie) },
    body: JSON.stringify({}),
  });
  expect(res.ok).toBe(true);
  const body = await res.json() as { room: { code: string } };
  return body.room.code;
}

async function joinRoom(cookie: string, code: string): Promise<void> {
  const res = await fetch(`${wr.baseUrl}/rooms/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(cookie) },
    body: JSON.stringify({ code }),
  });
  expect(res.ok).toBe(true);
}

async function getMe(cookie: string): Promise<{ id: string; email: string }> {
  const res = await fetch(`${wr.baseUrl}/auth/me`, {
    headers: { Cookie: cookieHeader(cookie) },
  });
  expect(res.ok).toBe(true);
  const body = await res.json() as { user: { id: string; email: string } };
  return body.user;
}

function waitForWsMessage(ws: WebSocket, timeoutMs = 5000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
    ws.onmessage = (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(event.data)));
    };
  });
}

function waitForWsClose(ws: WebSocket, timeoutMs = 5000): Promise<{ code: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ code: event.code });
    };
  });
}

describe('Health check', () => {
  it('GET /health returns ok', async () => {
    const res = await fetch(`${wr.baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});

describe('Room lifecycle', () => {
  it('create → list → join', async () => {
    const cookie1 = await register(`host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(cookie1);

    const listRes = await fetch(`${wr.baseUrl}/rooms`, {
      headers: { Cookie: cookieHeader(cookie1) },
    });
    expect(listRes.ok).toBe(true);
    const listBody = await listRes.json() as { rooms: Array<{ code: string }> };
    expect(listBody.rooms.some((r) => r.code === code)).toBe(true);

    const cookie2 = await register(`guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(cookie2, code);
  });
});

describe('WebSocket', () => {
  it('clients connect and receive error for invalid action', async () => {
    const cookie1 = await register(`ws-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(cookie1);
    const user1 = await getMe(cookie1);

    const cookie2 = await register(`ws-guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(cookie2, code);
    const user2 = await getMe(cookie2);

    const ws1 = new WebSocket(`ws://localhost:${wr.port}/${code}/ws?userId=${user1.id}`);
    const ws2 = new WebSocket(`ws://localhost:${wr.port}/${code}/ws?userId=${user2.id}`);

    await new Promise<void>((resolve, reject) => {
      let open = 0;
      const check = () => { if (++open === 2) resolve(); };
      ws1.onopen = check;
      ws2.onopen = check;
      setTimeout(() => reject(new Error('WS open timeout')), 5000);
    });

    const p1 = waitForWsMessage(ws1);
    ws1.send(JSON.stringify({ t: 'ready' }));

    const msg = await p1 as { t: string; message?: string };
    expect(msg.t).toBe('error');
    expect(msg.message).toBe('Game not initialized');

    ws1.close();
    ws2.close();
  }, 15_000);

  it.skip('kick via REST closes guest WebSocket with 4001', async () => {
    const cookieHost = await register(`kick-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(cookieHost);
    const host = await getMe(cookieHost);

    const cookieGuest = await register(`kick-guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(cookieGuest, code);
    const guest = await getMe(cookieGuest);

    const wsGuest = new WebSocket(`ws://localhost:${wr.port}/${code}/ws?userId=${guest.id}`);
    await new Promise<void>((resolve, reject) => {
      wsGuest.onopen = () => resolve();
      setTimeout(() => reject(new Error('WS open timeout')), 5000);
    });

    const closePromise = waitForWsClose(wsGuest);

    const kickRes = await fetch(`${wr.baseUrl}/rooms/${code}/kick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(cookieHost) },
      body: JSON.stringify({ targetId: guest.id }),
    });
    expect(kickRes.ok).toBe(true);

    const { code: closeCode } = await closePromise;
    expect(closeCode).toBe(4001);
  }, 15_000);
});
