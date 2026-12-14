const MAX_ROOMS = 3;
const MAX_COLLISION_RETRIES = 5;
const LOBBY_TTL_MS = 6 * 60 * 60 * 1000; // idle lobby expires after 6h
const ENDED_TTL_MS = 60 * 60 * 1000; // ended rooms are swept after 1h
// A 'playing' room with no game activity for this long is abandoned. Live
// games refresh last_active_at from the Durable Object (see touchRoom).
const PLAYING_TTL_MS = 2 * 60 * 60 * 1000;

function randomCodeChar(chars: string): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return chars[buf[0] % chars.length];
}

export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += randomCodeChar(chars);
  }
  return code;
}

export interface RoomRow {
  code: string;
  host_id: string;
  status: 'lobby' | 'playing' | 'ended';
  players_json: string;
  ready_json: string;
  settings_json: string;
  created_at: number;
  last_active_at: number;
}

export interface PublicRoom {
  code: string;
  host: string;
  players: string[];
  ready: string[];
  status: RoomRow['status'];
  settings: Record<string, unknown>;
}

export function toPublicRoom(row: RoomRow): PublicRoom {
  return {
    code: row.code,
    host: row.host_id,
    players: JSON.parse(row.players_json),
    ready: JSON.parse(row.ready_json ?? '[]'),
    status: row.status,
    settings: JSON.parse(row.settings_json),
  };
}

export interface CreateRoomResult {
  ok: true;
  room: RoomRow;
}

export interface CreateRoomError {
  ok: false;
  error: 'CAP_REACHED' | 'CODE_COLLISION';
  message: string;
}

/** Lazy TTL sweep — keeps abandoned lobbies/games/ended rows from leaking the room cap. */
export async function sweepStaleRooms(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.batch([
    // Abandoned games are marked ended (not deleted) so members see ENDED,
    // then they are removed by the ended-room rule on a later sweep.
    db.prepare("UPDATE room_registry SET status = 'ended', last_active_at = ? WHERE status = 'playing' AND last_active_at < ?").bind(now, now - PLAYING_TTL_MS),
    db.prepare("DELETE FROM room_registry WHERE status = 'lobby' AND last_active_at < ?").bind(now - LOBBY_TTL_MS),
    db.prepare("DELETE FROM room_registry WHERE status = 'ended' AND last_active_at < ?").bind(now - ENDED_TTL_MS),
  ]);
}

/**
 * Create a room with the 3-room cap enforced atomically: the count check and
 * insert happen in a single statement, so concurrent creates cannot exceed it.
 */
export async function createRoom(
  db: D1Database,
  hostId: string,
  settings: Record<string, unknown> = {}
): Promise<CreateRoomResult | CreateRoomError> {
  // Best-effort cleanup of expired rooms first (also frees cap slots).
  await sweepStaleRooms(db).catch(() => {});

  for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt++) {
    const code = generateRoomCode();
    const now = Date.now();
    try {
      const result = await db
        .prepare(
          `INSERT INTO room_registry (code, host_id, status, players_json, ready_json, settings_json, created_at, last_active_at)
           SELECT ?, ?, 'lobby', ?, '[]', ?, ?, ?
           WHERE (SELECT COUNT(*) FROM room_registry WHERE status IN ('lobby','playing')) < ${MAX_ROOMS}`
        )
        .bind(code, hostId, JSON.stringify([hostId]), JSON.stringify(settings), now, now)
        .run();
      if ((result.meta?.changes ?? 0) === 0) {
        return { ok: false, error: 'CAP_REACHED', message: `Room limit reached (${MAX_ROOMS} concurrent)` };
      }
      const room = await db.prepare('SELECT * FROM room_registry WHERE code = ?').bind(code).first<RoomRow>();
      return { ok: true, room: room! };
    } catch (e: unknown) {
      if (e instanceof Error && e.message?.includes('UNIQUE constraint failed')) {
        continue;
      }
      throw e;
    }
  }

  return { ok: false, error: 'CODE_COLLISION', message: 'Could not generate unique room code' };
}

export async function getRoom(db: D1Database, code: string): Promise<RoomRow | null> {
  return db.prepare('SELECT * FROM room_registry WHERE code = ?').bind(code).first<RoomRow>();
}

export async function listRooms(db: D1Database): Promise<RoomRow[]> {
  const result = await db
    .prepare("SELECT * FROM room_registry WHERE status IN ('lobby','playing') ORDER BY created_at DESC")
    .all<RoomRow>();
  return result.results ?? [];
}

export async function updateRoomStatus(
  db: D1Database,
  code: string,
  status: 'lobby' | 'playing' | 'ended',
  playersJson?: string,
  readyJson?: string
): Promise<void> {
  const sets = ['status = ?', 'last_active_at = ?'];
  const binds: (string | number)[] = [status, Date.now()];
  if (playersJson !== undefined) {
    sets.push('players_json = ?');
    binds.push(playersJson);
  }
  if (readyJson !== undefined) {
    sets.push('ready_json = ?');
    binds.push(readyJson);
  }
  binds.push(code);
  await db.prepare(`UPDATE room_registry SET ${sets.join(', ')} WHERE code = ?`).bind(...binds).run();
}

export type JoinRoomResult =
  | { ok: true; room: RoomRow }
  | { ok: false; error: 'NOT_FOUND' | 'FULL' | 'ENDED' | 'IN_PROGRESS' };

const DEFAULT_MAX_PLAYERS = 4;

/**
 * Join a room with a player-capacity check and compare-and-set membership
 * update, so concurrent joins cannot lose a player.
 */
export async function joinRoom(db: D1Database, rawCode: string, userId: string): Promise<JoinRoomResult> {
  let code = rawCode.toUpperCase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const room = await getRoom(db, code);
    if (!room) return { ok: false, error: 'NOT_FOUND' };
    if (room.status === 'ended') return { ok: false, error: 'ENDED' };
    if (room.status === 'playing') return { ok: false, error: 'IN_PROGRESS' };

    const players = JSON.parse(room.players_json) as string[];
    if (players.includes(userId)) {
      return { ok: true, room };
    }

    const settings = JSON.parse(room.settings_json || '{}') as { numPlayers?: number };
    const maxPlayers = Math.max(2, Number(settings.numPlayers) || DEFAULT_MAX_PLAYERS);
    if (players.length >= maxPlayers) {
      return { ok: false, error: 'FULL' };
    }

    const updated = [...players, userId];
    const result = await db
      .prepare('UPDATE room_registry SET players_json = ?, last_active_at = ? WHERE code = ? AND players_json = ?')
      .bind(JSON.stringify(updated), Date.now(), code, room.players_json)
      .run();

    if ((result.meta?.changes ?? 0) > 0) {
      return { ok: true, room: { ...room, players_json: JSON.stringify(updated) } };
    }
    // Lost the race (concurrent membership change) — retry with fresh read.
  }
  return { ok: false, error: 'NOT_FOUND' };
}

export type RemovePlayerResult =
  | { ok: true; remaining: string[]; newHost: string | null; deleted: boolean }
  | { ok: false; error: 'NOT_IN_ROOM' };

/**
 * Remove a player from a room using compare-and-set so concurrent membership
 * changes cannot be clobbered. Deletes the room when the last player leaves.
 */
export async function removePlayerFromRoom(
  db: D1Database,
  code: string,
  targetId: string
): Promise<RemovePlayerResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const room = await getRoom(db, code);
    if (!room) return { ok: false, error: 'NOT_IN_ROOM' };

    const players = JSON.parse(room.players_json) as string[];
    if (!players.includes(targetId)) {
      return { ok: false, error: 'NOT_IN_ROOM' };
    }

    const updated = players.filter((p) => p !== targetId);

    if (updated.length === 0) {
      await db.prepare('DELETE FROM room_registry WHERE code = ? AND players_json = ?')
        .bind(code, room.players_json)
        .run();
      return { ok: true, remaining: [], newHost: null, deleted: true };
    }

    const newHost = room.host_id === targetId ? updated[0] : room.host_id;
    // Keep remaining players' ready flags; only drop the removed player.
    // (Wiping all flags here forced every lobby to re-ready after any leave.)
    const prevReady = JSON.parse(room.ready_json ?? '[]') as string[];
    const nextReady = prevReady.filter((r) => updated.includes(r));
    const result = await db
      .prepare('UPDATE room_registry SET host_id = ?, players_json = ?, ready_json = ?, last_active_at = ? WHERE code = ? AND players_json = ?')
      .bind(newHost, JSON.stringify(updated), JSON.stringify(nextReady), Date.now(), code, room.players_json)
      .run();

    if ((result.meta?.changes ?? 0) > 0) {
      return { ok: true, remaining: updated, newHost, deleted: false };
    }
  }
  return { ok: false, error: 'NOT_IN_ROOM' };
}

/** Toggle the caller's ready flag in the lobby. */
export async function toggleReady(
  db: D1Database,
  code: string,
  userId: string
): Promise<{ ok: true; isReady: boolean; ready: string[] } | { ok: false; error: 'NOT_IN_ROOM' }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const room = await getRoom(db, code);
    if (!room) return { ok: false, error: 'NOT_IN_ROOM' };

    const players = JSON.parse(room.players_json) as string[];
    if (!players.includes(userId)) {
      return { ok: false, error: 'NOT_IN_ROOM' };
    }

    const ready = JSON.parse(room.ready_json ?? '[]') as string[];
    const next = ready.includes(userId) ? ready.filter((r) => r !== userId) : [...ready, userId];
    const result = await db
      .prepare('UPDATE room_registry SET ready_json = ?, last_active_at = ? WHERE code = ? AND ready_json = ?')
      .bind(JSON.stringify(next), Date.now(), code, room.ready_json)
      .run();

    if ((result.meta?.changes ?? 0) > 0) {
      return { ok: true, isReady: next.includes(userId), ready: next };
    }
  }
  return { ok: false, error: 'NOT_IN_ROOM' };
}

export async function markEnded(db: D1Database, code: string): Promise<void> {
  await db.prepare("UPDATE room_registry SET status = 'ended', last_active_at = ? WHERE code = ?")
    .bind(Date.now(), code)
    .run();
}

/** Refresh a live game's activity time so the TTL sweep leaves it alone. */
export async function touchRoom(db: D1Database, code: string): Promise<void> {
  await db.prepare("UPDATE room_registry SET last_active_at = ? WHERE code = ? AND status = 'playing'")
    .bind(Date.now(), code)
    .run();
}

export async function deleteRoom(db: D1Database, code: string): Promise<void> {
  await db.prepare('DELETE FROM room_registry WHERE code = ?').bind(code).run();
}
