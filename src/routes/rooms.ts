import { Hono } from 'hono';
import { sessionMiddleware } from '../middleware/session';
import { createRoom, listRooms, getRoom, updateRoomStatus, deleteRoom } from '../db/registry';
import type { Env } from '../index';

export const roomRouter = new Hono<{ Bindings: Env; Variables: { userId: string; email: string } }>();

// List rooms
roomRouter.get('/rooms', sessionMiddleware, async (c) => {
  const rooms = await listRooms(c.env.KABOO_DB);
  const sanitized = rooms.map((r) => ({
    code: r.code,
    host: r.host_id,
    players: JSON.parse(r.players_json),
    status: r.status,
    settings: JSON.parse(r.settings_json),
  }));
  return c.json({ rooms: sanitized });
});

// Create room
roomRouter.post('/rooms', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const settings = await c.req.json<{ settings?: Record<string, unknown> }>().catch(() => ({}));

  const result = await createRoom(c.env.KABOO_DB, userId, settings.settings ?? {});
  if (!result.ok) {
    return c.json({ error: result.error, message: result.message }, 409);
  }

  return c.json({
    room: {
      code: result.room.code,
      host: result.room.host_id,
      players: JSON.parse(result.room.players_json),
      status: result.room.status,
      settings: JSON.parse(result.room.settings_json),
    },
  }, 201);
});

// Join room
roomRouter.post('/rooms/join', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const { code } = await c.req.json<{ code: string }>();

  if (!code || code.length !== 6) {
    return c.json({ error: 'VALIDATION', message: '6-character room code required' }, 400);
  }

  const room = await getRoom(c.env.KABOO_DB, code.toUpperCase());
  if (!room) {
    return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  }
  if (room.status === 'ended') {
    return c.json({ error: 'ENDED', message: 'Room has ended' }, 403);
  }
  if (room.status === 'playing') {
    return c.json({ error: 'IN_PROGRESS', message: 'Game already in progress' }, 403);
  }

  const players = JSON.parse(room.players_json) as string[];
  if (players.includes(userId)) {
    return c.json({ room: { code: room.code, host: room.host_id, players, status: room.status } });
  }

  players.push(userId);
  await updateRoomStatus(c.env.KABOO_DB, room.code, 'lobby', JSON.stringify(players));

  return c.json({
    room: { code: room.code, host: room.host_id, players, status: room.status },
  });
});

// Leave room
roomRouter.post('/rooms/:code/leave', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code').toUpperCase();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);

  const players = JSON.parse(room.players_json) as string[];
  if (!players.includes(userId)) {
    return c.json({ error: 'NOT_IN_ROOM', message: 'Not in this room' }, 403);
  }

  const updated = players.filter((p) => p !== userId);

  if (updated.length === 0) {
    await deleteRoom(c.env.KABOO_DB, code);
  } else {
    const newHost = room.host_id === userId ? updated[0] : room.host_id;
    await c.env.KABOO_DB
      .prepare('UPDATE room_registry SET host_id = ?, players_json = ?, last_active_at = ? WHERE code = ?')
      .bind(newHost, JSON.stringify(updated), Date.now(), code)
      .run();
  }

  return c.body(null, 204);
});

// Mark ready (placeholder — will connect to DO in M3)
roomRouter.post('/rooms/:code/ready', sessionMiddleware, async (c) => {
  return c.json({ ok: true, message: 'Ready state updated (DO integration pending)' });
});

// Start game (host only, placeholder)
roomRouter.post('/rooms/:code/start', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code').toUpperCase();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  if (room.host_id !== userId) {
    return c.json({ error: 'NOT_HOST', message: 'Only host can start' }, 403);
  }

  await updateRoomStatus(c.env.KABOO_DB, code, 'playing');
  return c.json({ ok: true });
});

// Kick player (host only)
roomRouter.post('/rooms/:code/kick', sessionMiddleware, async (c) => {
  const userId = c.get('userId');
  const code = c.req.param('code').toUpperCase();
  const { targetId } = await c.req.json<{ targetId: string }>();

  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  if (room.host_id !== userId) {
    return c.json({ error: 'NOT_HOST', message: 'Only host can kick' }, 403);
  }

  const players = JSON.parse(room.players_json) as string[];
  if (!players.includes(targetId)) {
    return c.json({ error: 'NOT_IN_ROOM', message: 'Player not in room' }, 403);
  }

  const updated = players.filter((p) => p !== targetId);
  await updateRoomStatus(c.env.KABOO_DB, code, 'lobby', JSON.stringify(updated));

  const id = c.env.GAME_ROOM.idFromName(code);
  const stub = c.env.GAME_ROOM.get(id);
  await stub.fetch(new Request('https://internal/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetId }),
  })).catch(() => {});

  return c.json({ ok: true, players: updated });
});
