import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createRoom, listRooms, getRoom, deleteRoom, joinRoom, removePlayerFromRoom, toggleReady } from './registry';

async function seedUser(id: string) {
  await env.KABOO_DB.prepare('INSERT INTO users (id, email, pw_hash, pw_salt, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, `${id}@test.com`, 'hash', 'salt', Date.now())
    .run();
}

describe('room registry', () => {
  beforeEach(async () => {
    // Clean slate
    await env.KABOO_DB.batch([
      env.KABOO_DB.prepare('DELETE FROM room_registry'),
      env.KABOO_DB.prepare('DELETE FROM users'),
    ]);
    await seedUser('host1');
    await seedUser('host2');
  });

  it('createRoom returns room with code', async () => {
    const result = await createRoom(env.KABOO_DB, 'host1');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.room.code).toMatch(/^[A-Z2-9]{6}$/);
      expect(result.room.host_id).toBe('host1');
      expect(result.room.status).toBe('lobby');
    }
  });

  it('4th concurrent create returns CAP_REACHED', async () => {
    await createRoom(env.KABOO_DB, 'host1');
    await createRoom(env.KABOO_DB, 'host1');
    await createRoom(env.KABOO_DB, 'host1');
    const fourth = await createRoom(env.KABOO_DB, 'host1');
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) {
      expect(fourth.error).toBe('CAP_REACHED');
    }
  });

  it('listRooms returns only lobby/playing', async () => {
    await createRoom(env.KABOO_DB, 'host1');
    await createRoom(env.KABOO_DB, 'host2');
    const list = await listRooms(env.KABOO_DB);
    expect(list.length).toBe(2);
  });

  it('getRoom returns room by code', async () => {
    const created = await createRoom(env.KABOO_DB, 'host1');
    expect(created.ok).toBe(true);
    if (created.ok) {
      const found = await getRoom(env.KABOO_DB, created.room.code);
      expect(found?.host_id).toBe('host1');
    }
  });

  it('deleteRoom removes room', async () => {
    const created = await createRoom(env.KABOO_DB, 'host1');
    expect(created.ok).toBe(true);
    if (created.ok) {
      await deleteRoom(env.KABOO_DB, created.room.code);
      const found = await getRoom(env.KABOO_DB, created.room.code);
      expect(found).toBeNull();
    }
  });

  it('room created after delete fits under cap', async () => {
    await createRoom(env.KABOO_DB, 'host1');
    await createRoom(env.KABOO_DB, 'host1');
    const third = await createRoom(env.KABOO_DB, 'host1');
    expect(third.ok).toBe(true);

    // Delete one
    if (third.ok) {
      await deleteRoom(env.KABOO_DB, third.room.code);
    }

    // Now room 3 should succeed
    const fourth = await createRoom(env.KABOO_DB, 'host2');
    expect(fourth.ok).toBe(true);
  });

  it('ready flags survive another player leaving (except the leaver)', async () => {
    const created = await createRoom(env.KABOO_DB, 'host1');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const code = created.room.code;
    const j = await joinRoom(env.KABOO_DB, code, 'host2');
    expect(j.ok).toBe(true);
    // host2 ready, host1 ready
    expect((await toggleReady(env.KABOO_DB, code, 'host2')).ok).toBe(true);
    expect((await toggleReady(env.KABOO_DB, code, 'host1')).ok).toBe(true);
    // host1 leaves
    const rem = await removePlayerFromRoom(env.KABOO_DB, code, 'host1');
    expect(rem.ok).toBe(true);
    const room = await getRoom(env.KABOO_DB, code);
    const ready = JSON.parse(room!.ready_json ?? '[]') as string[];
    expect(ready).toContain('host2');
    expect(ready).not.toContain('host1');
    expect(room!.host_id).toBe('host2');
  });
});
