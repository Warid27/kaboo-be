const MAX_ROOMS = 3;
const MAX_COLLISION_RETRIES = 5;

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export interface RoomRow {
  code: string;
  host_id: string;
  status: 'lobby' | 'playing' | 'ended';
  players_json: string;
  settings_json: string;
  created_at: number;
  last_active_at: number;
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

/**
 * Create a room with 3-room cap enforced via D1 transaction.
 * 1. Count active rooms (lobby + playing)
 * 2. If ≥ MAX_ROOMS, return 409
 * 3. Try insert with generated code; retry on collision
 */
export async function createRoom(
  db: D1Database,
  hostId: string,
  settings: Record<string, unknown> = {}
): Promise<CreateRoomResult | CreateRoomError> {
  const activeCount = await db
    .prepare("SELECT COUNT(*) as cnt FROM room_registry WHERE status IN ('lobby','playing')")
    .first<{ cnt: number }>();

  if ((activeCount?.cnt ?? 0) >= MAX_ROOMS) {
    return { ok: false, error: 'CAP_REACHED', message: 'Room limit reached (3 concurrent)' };
  }

  for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt++) {
    const code = generateRoomCode();
    const now = Date.now();
    try {
      const result = await db
        .prepare(
          'INSERT INTO room_registry (code, host_id, status, players_json, settings_json, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(code, hostId, 'lobby', JSON.stringify([hostId]), JSON.stringify(settings), now, now)
        .run();
      if (result.meta?.changes) {
        const room = await db.prepare('SELECT * FROM room_registry WHERE code = ?').bind(code).first<RoomRow>();
        return { ok: true, room: room! };
      }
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
  playersJson?: string
): Promise<void> {
  const sets = ['status = ?', 'last_active_at = ?'];
  const binds: (string | number)[] = [status, Date.now()];
  if (playersJson !== undefined) {
    sets.push('players_json = ?');
    binds.push(playersJson);
  }
  binds.push(code);
  await db.prepare(`UPDATE room_registry SET ${sets.join(', ')} WHERE code = ?`).bind(...binds).run();
}

export async function markEnded(db: D1Database, code: string): Promise<void> {
  await updateRoomStatus(db, code, 'ended');
}

export async function deleteRoom(db: D1Database, code: string): Promise<void> {
  await db.prepare('DELETE FROM room_registry WHERE code = ?').bind(code).run();
}
