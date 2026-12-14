import { Hono } from 'hono';
import { sessionMiddleware } from '../middleware/session';
import { checkRate, clientIp } from '../middleware/security';
import {
  createRoom,
  listRooms,
  getRoom,
  updateRoomStatus,
  deleteRoom,
  joinRoom,
  removePlayerFromRoom,
  toggleReady,
  toPublicRoom,
  sweepStaleRooms,
} from '../db/registry';
import type { Env } from '../index';
import type { GameSettings } from '../game/_shared/types';

export const roomRouter = new Hono<{ Bindings: Env; Variables: { userId: string; email: string } }>();

function normalizeSettings(raw: Record<string, unknown>): GameSettings {
  const num = (v: unknown, def: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : def;
  };
  return {
    turnTimer: String(raw.turnTimer ?? '30'),
    mattsPairsRule: Boolean(raw.mattsPairsRule ?? false),
    useEffectCards: Boolean(raw.useEffectCards ?? true),
    numPlayers: Math.min(8, Math.max(2, num(raw.numPlayers, 4))),
    botDifficulty: typeof raw.botDifficulty === 'string' ? raw.botDifficulty : 'medium',
    targetScore: String(raw.targetScore ?? '100'),
  };
}

function roomStub(c: { env: Env }, code: string): DurableObjectStub {
  return c.env.GAME_ROOM.get(c.env.GAME_ROOM.idFromName(code));
}

// List rooms
roomRouter.get('/rooms', sessionMiddleware, async (c) => {
  await sweepStaleRooms(c.env.KABOO_DB).catch(() => {});
  const rooms = await listRooms(c.env.KABOO_DB);
  return c.json({ rooms: rooms.map(toPublicRoom) });
});

// Create room
roomRouter.post('/rooms', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ settings?: Record<string, unknown> }>().catch(() => ({}) as { settings?: Record<string, unknown> });

  const result = await createRoom(c.env.KABOO_DB, userId, body?.settings ?? {});
  if (!result.ok) {
    return c.json({ error: result.error, message: result.message }, 409);
  }

  return c.json({ room: toPublicRoom(result.room) }, 201);
});

// Join room
roomRouter.post('/rooms/join', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const { code } = (await c.req.json<{ code?: unknown } | null>()) ?? {};

  if (typeof code !== 'string' || code.length !== 6) {
    return c.json({ error: 'VALIDATION', message: '6-character room code required' }, 400);
  }

  // Throttle room-code guessing
  const limited = checkRate(`join ${clientIp(c)}`, { windowMs: 60_000, max: 30 });
  if (limited) return limited;

  const result = await joinRoom(c.env.KABOO_DB, code, userId);
  if (!result.ok) {
    const status = result.error === 'NOT_FOUND' ? 404
      : result.error === 'FULL' ? 409
      : result.error === 'ENDED' ? 403
      : 409;
    const message = {
      NOT_FOUND: 'Room not found',
      FULL: 'Room is full',
      ENDED: 'Room has ended',
      IN_PROGRESS: 'Game already in progress',
    }[result.error];
    return c.json({ error: result.error, message }, status);
  }

  return c.json({ room: toPublicRoom(result.room) });
});

// Leave room — updates registry and notifies the DO so the game stays consistent
roomRouter.post('/rooms/:code/leave', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code')!.toUpperCase();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);

  const result = await removePlayerFromRoom(c.env.KABOO_DB, code, userId);
  if (!result.ok) return c.json({ error: 'NOT_IN_ROOM', message: 'Not in this room' }, 403);

  // Tell the DO to drop the player (turn advance etc.). If the game had not
  // started, the DO has no state and this is a harmless no-op.
  if (!result.deleted && room.status !== 'ended') {
    await roomStub(c, code)
      .fetch('https://internal/kick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: userId, closeCode: 4000 }),
      })
      .catch(() => {});

    // A live game left with fewer than 2 players cannot continue.
    if (room.status === 'playing' && result.remaining.length < 2) {
      await updateRoomStatus(c.env.KABOO_DB, code, 'ended');
    }
  }

  return c.body(null, 204);
});

// Mark ready (lobby only)
roomRouter.post('/rooms/:code/ready', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code')!.toUpperCase();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  if (room.status !== 'lobby') {
    return c.json({ error: 'NOT_LOBBY', message: 'Ready toggling only allowed in lobby' }, 409);
  }

  const result = await toggleReady(c.env.KABOO_DB, code, userId);
  if (!result.ok) return c.json({ error: 'NOT_IN_ROOM', message: 'Not in this room' }, 403);

  return c.json({ ok: true, isReady: result.isReady, ready: result.ready });
});

// Start game (host only) — initializes the Durable Object game state
roomRouter.post('/rooms/:code/start', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code')!.toUpperCase();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  if (room.status !== 'lobby') {
    return c.json({ error: 'ALREADY_STARTED', message: 'Game already started or ended' }, 409);
  }
  if (room.host_id !== userId) {
    return c.json({ error: 'NOT_HOST', message: 'Only host can start' }, 403);
  }

  const players = JSON.parse(room.players_json) as string[];
  const ready = JSON.parse(room.ready_json ?? '[]') as string[];
  if (players.length < 2) {
    return c.json({ error: 'NOT_ENOUGH_PLAYERS', message: 'Need at least 2 players' }, 409);
  }
  const notReady = players.filter((p) => p !== room.host_id && !ready.includes(p));
  if (notReady.length > 0) {
    return c.json({ error: 'PLAYERS_NOT_READY', message: 'All non-host players must be ready' }, 409);
  }

  const settings = normalizeSettings(JSON.parse(room.settings_json || '{}'));

  await roomStub(c, code).fetch('https://internal/initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerIds: players, roomCode: code, settings }),
  });

  await updateRoomStatus(c.env.KABOO_DB, code, 'playing', JSON.stringify(players), JSON.stringify([]));
  return c.json({ ok: true });
});

// Kick player (host only)
roomRouter.post('/rooms/:code/kick', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code')!.toUpperCase();
  const body = await c.req.json<{ targetId?: unknown }>().catch(() => null);
  const targetId = typeof body?.targetId === 'string' ? body.targetId : undefined;
  if (!targetId) {
    return c.json({ error: 'VALIDATION', message: 'targetId required' }, 400);
  }

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  if (room.host_id !== userId) {
    return c.json({ error: 'NOT_HOST', message: 'Only host can kick' }, 403);
  }
  if (targetId === userId) {
    return c.json({ error: 'VALIDATION', message: 'Cannot kick yourself — leave instead' }, 400);
  }

  const result = await removePlayerFromRoom(c.env.KABOO_DB, code, targetId);
  if (!result.ok) return c.json({ error: 'NOT_IN_ROOM', message: 'Player not in room' }, 403);

  // Keep registry status in sync with reality: only an unstarted lobby goes
  // back to (or stays) 'lobby'. Mid-game kicks keep 'playing'; a live game
  // down to one player ends.
  let status = room.status;
  if (room.status === 'playing') {
    if (result.remaining.length < 2) {
      status = 'ended';
      await updateRoomStatus(c.env.KABOO_DB, code, 'ended');
    } else {
      await updateRoomStatus(c.env.KABOO_DB, code, 'playing', JSON.stringify(result.remaining));
    }
  }

  if (!result.deleted && room.status !== 'ended' && status !== 'ended') {
    await roomStub(c, code)
      .fetch('https://internal/kick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId }),
      })
      .catch(() => {});
  }

  return c.json({ ok: true, players: result.remaining, status });
});
