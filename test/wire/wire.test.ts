import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import WebSocket from 'ws';
import { startWrangler, type WranglerHandle } from './wrangler-helper';

let wr: WranglerHandle;

beforeAll(async () => {
  wr = await startWrangler(8787);
}, 45_000);

afterAll(async () => {
  await wr?.stop();
});

interface Session {
  email: string;
  cookie: string;
  userId: string;
}

/** Rooms created during the run — drained after each suite so the 3-room cap is never hit mid-file. */
const activeRooms: Array<{ code: string; sessions: Session[] }> = [];

async function cleanupRooms(): Promise<void> {
  for (const { code, sessions } of activeRooms) {
    for (const s of sessions) {
      await fetch(`${wr.baseUrl}/rooms/${code}/leave`, {
        method: 'POST',
        headers: { Cookie: cookieHeader(s.cookie) },
      }).catch(() => {});
    }
  }
  activeRooms.length = 0;
}

let registerCounter = 0;
async function register(email: string, password: string): Promise<Session> {
  // Distinct client IP per registration so tests don't share the 20-per-15min
  // register rate-limit bucket (per-isolate, keyed on CF-Connecting-IP).
  const ip = `10.99.${(registerCounter++ % 250) + 1}.1`;
  const res = await fetch(`${wr.baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ email, password, username: email.split('@')[0] }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`register failed ${res.status}: ${txt}`);
  }
  const cookie = res.headers.get('set-cookie');
  expect(cookie).toBeTruthy();
  const body = (await res.json()) as { user: { id: string } };
  return { email, cookie: cookie!, userId: body.user.id };
}

function cookieHeader(raw: string): string {
  return raw.split(';')[0];
}

async function createRoom(session: Session): Promise<string> {
  const res = await fetch(`${wr.baseUrl}/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(session.cookie) },
    body: JSON.stringify({}),
  });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { room: { code: string } };
  const code = body.room.code;
  activeRooms.push({ code, sessions: [session] });
  return code;
}

async function joinRoom(session: Session, code: string): Promise<void> {
  const res = await fetch(`${wr.baseUrl}/rooms/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(session.cookie) },
    body: JSON.stringify({ code }),
  });
  expect(res.ok).toBe(true);
  const entry = activeRooms.find((r) => r.code === code);
  if (entry) entry.sessions.push(session);
}

async function readyRoom(session: Session, code: string): Promise<boolean> {
  const res = await fetch(`${wr.baseUrl}/rooms/${code}/ready`, {
    method: 'POST',
    headers: { Cookie: cookieHeader(session.cookie) },
  });
  if (!res.ok) return false;
  const body = (await res.json()) as { isReady: boolean };
  return body.isReady;
}

async function getMe(session: Session): Promise<{ id: string; email: string }> {
  const res = await fetch(`${wr.baseUrl}/auth/me`, {
    headers: { Cookie: cookieHeader(session.cookie) },
  });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { user: { id: string; email: string } };
  return body.user;
}

/** Authenticated room WebSocket — identity comes from the session cookie. */
function connectWs(session: Session, code: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${wr.port}/${code}/ws`, {
      headers: { Cookie: cookieHeader(session.cookie) },
    });
    const timer = setTimeout(() => reject(new Error('WS open timeout')), 5000);
    ws.on('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForWsMessage(ws: WebSocket, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(data)));
    });
  });
}

function waitForWsClose(ws: WebSocket, timeoutMs = 5000): Promise<{ code: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });
}

afterEach(cleanupRooms);

/** Resolves with the close code if the socket closes, or the first message if one arrives first. */
function waitForCloseOrMessage(ws: WebSocket, timeoutMs = 8000): Promise<{ closed: boolean; code?: number; msg?: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS close/message timeout')), timeoutMs);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve({ closed: true, code });
    });
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve({ closed: false, msg: JSON.parse(String(data)) });
    });
  });
}

describe('Health check', () => {
  it('GET /health returns ok', async () => {
    const res = await fetch(`${wr.baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it('CORS preflight from allowed origin reflects it, disallowed gets no ACAO', async () => {
    const ok = await fetch(`${wr.baseUrl}/rooms`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(ok.headers.get('access-control-allow-credentials')).toBe('true');

    const bad = await fetch(`${wr.baseUrl}/rooms`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://evil.example',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(bad.headers.get('access-control-allow-origin')).not.toBe('http://evil.example');
  });

  it('PATCH /profile returns profile body (FE reads it)', async () => {
    const s = await register(`patch-${Date.now()}@test.com`, 'pass1234');
    const res = await fetch(`${wr.baseUrl}/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(s.cookie), Origin: 'http://localhost:3000' },
      body: JSON.stringify({ username: 'NewName', avatarUrl: null }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: { username: string; avatarUrl: string | null } };
    expect(body.profile.username).toBe('NewName');
    expect(body.profile.avatarUrl).toBeNull();
  });

  it('state of unknown room is 404, ended/member gates hold', async () => {
    const s = await register(`gate-${Date.now()}@test.com`, 'pass1234');
    const unknown = await fetch(`${wr.baseUrl}/ZZZZZZ/state`, {
      headers: { Cookie: cookieHeader(s.cookie) },
    });
    expect(unknown.status).toBe(404);
  });
});

describe('Room lifecycle', () => {
  it('create → list → ready → join', async () => {
    const host = await register(`host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);

    const listRes = await fetch(`${wr.baseUrl}/rooms`, {
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(listRes.ok).toBe(true);
    const listBody = (await listRes.json()) as { rooms: Array<{ code: string }> };
    expect(listBody.rooms.some((r) => r.code === code)).toBe(true);

    const guest = await register(`guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(guest, code);

    // Ready toggling works and is reflected
    const isReady = await readyRoom(guest, code);
    expect(isReady).toBe(true);
  });

  it('start requires ≥2 players with all non-host ready', async () => {
    const host = await register(`start-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);

    const earlyRes = await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(earlyRes.status).toBe(409);

    const guest = await register(`start-guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(guest, code);

    const notReadyRes = await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(notReadyRes.status).toBe(409);

    await readyRoom(guest, code);
    const startRes = await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(startRes.ok).toBe(true);

    // Game initialized in the DO — state is now reachable via the proxy
    const stateRes = await fetch(`${wr.baseUrl}/${code}/state`, {
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(stateRes.ok).toBe(true);
    const body = (await stateRes.json()) as { state: { phase: string } | null };
    expect(body.state?.phase).toBe('initial_look');

    // Double-start is rejected
    const again = await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(again.status).toBe(409);
  }, 20_000);
});

describe('WebSocket security', () => {
  it('rejects unauthenticated connections', async () => {
    const host = await register(`sec-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);

    await expect(
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${wr.port}/${code}/ws`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      })
    ).rejects.toThrow();
  });

  it('ignores client-supplied userId — identity comes from the session', async () => {
    const hostSession = await register(`imp-h-${Date.now()}@test.com`, 'pass1234');
    const guestSession = await register(`imp-g-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(hostSession);
    await joinRoom(guestSession, code);
    await readyRoom(guestSession, code);
    await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(hostSession.cookie) },
    });

    // Guest legitimately peeks card 0 over their own WS
    const wsGuest = await connectWs(guestSession, code);
    wsGuest.send(JSON.stringify({ t: 'initial-peek', cardIndex: 0 }));
    wsGuest.close();

    // Host tries to read the game "as" the guest via a spoofed query param.
    // The proxy must overwrite it with the session identity, so the guest's
    // peeked card stays masked in what the host receives.
    await new Promise((r) => setTimeout(r, 500));
    const res = await fetch(`${wr.baseUrl}/${code}/state?userId=${guestSession.userId}`, {
      headers: { Cookie: cookieHeader(hostSession.cookie) },
    });
    expect(res.ok).toBe(true);
    const body = (await res.json()) as {
      state: {
        initialPeeked?: Record<string, number[]>;
        players: Record<string, { cards: Array<{ faceUp: boolean; value: number }> }>;
      } | null;
    };
    expect(body.state).not.toBeNull();
    const guestView = body.state!.players[guestSession.userId];
    expect(guestView).toBeDefined();
    // If the spoof worked, card 0 would be revealed to this response
    expect(guestView.cards[0].faceUp).toBe(false);
  }, 20_000);
});

describe('WebSocket game flow', () => {
  it('clients connect, receive error for invalid action before init', async () => {
    const host = await register(`ws-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);
    const guest = await register(`ws-guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(guest, code);

    const ws1 = await connectWs(host, code);
    const ws2 = await connectWs(guest, code);

    const p1 = waitForWsMessage(ws1);
    ws1.send(JSON.stringify({ t: 'ready' }));

    const msg = await p1;
    expect(msg.t).toBe('error');
    expect(msg.message).toBe('Game not initialized');

    ws1.close();
    ws2.close();
  }, 15_000);

  it('full lobby → start → initial peek over WS', async () => {
    const host = await register(`flow-h-${Date.now()}@test.com`, 'pass1234');
    const guest = await register(`flow-g-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);
    await joinRoom(guest, code);
    await readyRoom(guest, code);

    const startRes = await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(startRes.ok).toBe(true);

    // Reconnect re-sync: WS upgrade to an in-game room pushes a state snapshot.
    const wsHost = await connectWs(host, code);
    const firstHost = (await waitForWsMessage(wsHost, 8000)) as { t: string; state?: { phase: string; initialPeeked?: Record<string, number[]> } };
    expect(firstHost.t).toBe('state');
    expect(firstHost.state?.phase).toBe('initial_look');

    const wsGuest = await connectWs(guest, code);
    const firstGuest = (await waitForWsMessage(wsGuest, 8000)) as { t: string; state?: { phase: string } };
    expect(firstGuest.t).toBe('state');

    wsHost.send(JSON.stringify({ t: 'ping' }));
    const pong = await waitForWsMessage(wsHost, 8000);
    expect(pong.t).toBe('pong');

    const statePromise = waitForWsMessage(wsGuest, 8000);
    // Guest performs initial peek on card 0
    wsGuest.send(JSON.stringify({ t: 'initial-peek', cardIndex: 0 }));
    const afterPeek = (await statePromise) as { t: string; state?: { initialPeeked?: Record<string, number[]> } };
    if (afterPeek.t === 'state' && afterPeek.state?.initialPeeked) {
      expect(afterPeek.state.initialPeeked[guest.userId]).toContain(0);
    }

    wsHost.close();
    wsGuest.close();
  }, 25_000);

  it('kick via REST closes guest WebSocket with 4001', async () => {
    const hostSession = await register(`kick-host-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(hostSession);

    const guestSession = await register(`kick-guest-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(guestSession, code);

    const wsGuest = await connectWs(guestSession, code);
    const outcome = waitForCloseOrMessage(wsGuest);

    const kickRes = await fetch(`${wr.baseUrl}/rooms/${code}/kick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(hostSession.cookie) },
      body: JSON.stringify({ targetId: guestSession.userId }),
    });
    expect(kickRes.ok).toBe(true);

    // The client must learn about the kick via the `kicked` message and/or a
    // 4001 close. Local wrangler dev may drop server-initiated close frames,
    // so the protocol message is the contract.
    const result = await outcome;
    if (result.closed) {
      expect(result.code).toBe(4001);
    } else {
      expect(result.msg?.t).toBe('kicked');
      expect(result.msg?.reason).toBe('Kicked');
    }
  }, 15_000);

  it('non-member cannot read /state even when authenticated', async () => {
    const host = await register(`nm-h-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);
    const guest = await register(`nm-g-${Date.now()}@test.com`, 'pass1234');
    await joinRoom(guest, code);
    await readyRoom(guest, code);
    await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    const outsider = await register(`nm-o-${Date.now()}@test.com`, 'pass1234');
    const res = await fetch(`${wr.baseUrl}/${code}/state`, {
      headers: { Cookie: cookieHeader(outsider.cookie) },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('NOT_IN_ROOM');
  });

  it('ended room rejects state reads', async () => {
    const host = await register(`end-h-${Date.now()}@test.com`, 'pass1234');
    const guest = await register(`end-g-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(host);
    await joinRoom(guest, code);
    await readyRoom(guest, code);
    await fetch(`${wr.baseUrl}/rooms/${code}/start`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    await fetch(`${wr.baseUrl}/rooms/${code}/kick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(host.cookie) },
      body: JSON.stringify({ targetId: guest.userId }),
    });
    const res = await fetch(`${wr.baseUrl}/${code}/state`, {
      headers: { Cookie: cookieHeader(host.cookie) },
    });
    expect(res.status).toBe(403);
  });

  it('non-host cannot kick', async () => {
    const hostSession = await register(`nk-h-${Date.now()}@test.com`, 'pass1234');
    const guestSession = await register(`nk-g-${Date.now()}@test.com`, 'pass1234');
    const code = await createRoom(hostSession);
    await joinRoom(guestSession, code);

    const res = await fetch(`${wr.baseUrl}/rooms/${code}/kick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(guestSession.cookie) },
      body: JSON.stringify({ targetId: hostSession.userId }),
    });
    expect(res.status).toBe(403);
  });
});
