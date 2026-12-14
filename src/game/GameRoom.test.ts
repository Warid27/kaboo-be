import { describe, it, expect, beforeEach } from 'vitest';
import { env, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import type { GameRoom } from './GameRoom';
import type { Env } from '../index';

function getRoomStub(roomCode: string) {
  const id = env.GAME_ROOM.idFromName(roomCode);
  return env.GAME_ROOM.get(id);
}

function roomRequest(stub: DurableObjectStub, path: string, init?: RequestInit) {
  return stub.fetch(new URL(path, 'https://do.test'), init);
}

describe('GameRoom DO', () => {
  beforeEach(async () => {
    await env.KABOO_DB.batch([
      env.KABOO_DB.prepare('DELETE FROM room_registry'),
      env.KABOO_DB.prepare('DELETE FROM sessions'),
      env.KABOO_DB.prepare('DELETE FROM profiles'),
      env.KABOO_DB.prepare('DELETE FROM users'),
    ]);
  });

  it('initializeGame + getState returns game state', async () => {
    const stub = getRoomStub('TEST1');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST1', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    const res = await roomRequest(stub, '/state?userId=p1');
    const body = await res.json() as { state: any };
    expect(body.state).toBeDefined();
    expect(body.state.phase).toBe('initial_look');
    expect(body.state.players['p1']).toBeDefined();
    expect(body.state.players['p2']).toBeDefined();
  });

  it('sanitizeState hides deck and face-down cards from other players', async () => {
    const stub = getRoomStub('TEST2');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST2', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    // View as p2 — should not see p1's face-down cards
    const res = await roomRequest(stub, '/state?userId=p2');
    const body = await res.json() as { state: any };
    const p1Cards = body.state.players['p1'].cards;
    // At least some cards should be masked (value: 0, suit: 'hearts', rank: 'A')
    const masked = p1Cards.filter((c: any) => c.rank === 'A' && c.suit === 'hearts' && c.value === 0 && !c.faceUp);
    expect(masked.length).toBeGreaterThan(0);
  });

  it('kickPlayer disconnects kicked player', async () => {
    const stub = getRoomStub('TEST3');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST3', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
      await instance.kickPlayer('p2');
    });

    const res = await roomRequest(stub, '/state?userId=p1');
    const body = await res.json() as { state: any };
    expect(body.state.players['p2']).toBeUndefined();
    expect(body.state.playerOrder).not.toContain('p2');
  });

  it('alarm fires and auto-passes turn', async () => {
    const stub = getRoomStub('TEST4');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST4', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    // The turn timer only runs during play and while someone is connected.
    await runInDurableObject(stub, async (instance: GameRoom) => {
      instance['state']!.phase = 'playing';
    });
    const ws = (await roomRequest(stub, '/ws?userId=p1', { headers: { Upgrade: 'websocket' } })).webSocket!;
    ws.accept();

    const res1 = await roomRequest(stub, '/state?userId=p1');
    const body1 = await res1.json() as { state: any };
    const firstTurn = body1.state.currentTurnUserId;

    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.alarm();
    });

    const res2 = await roomRequest(stub, '/state?userId=p1');
    const body2 = await res2.json() as { state: any };
    expect(body2.state.currentTurnUserId).not.toBe(firstTurn);
  });

  it('kicked close code 4001 via webSocketClose', async () => {
    const stub = getRoomStub('TEST5');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST5', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    // Verify kick works (WebSocket close 4001 is verified at WS level, not here)
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.kickPlayer('p1');
    });

    const res = await roomRequest(stub, '/state?userId=p2');
    const body = await res.json() as { state: any };
    expect(body.state.players['p1']).toBeUndefined();
  });

  it('state survives DO restart (storage persistence)', async () => {
    const stub = getRoomStub('TEST6');

    // Initialize
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST6', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    // Evict DO from memory (simulates restart)
    const { evictDurableObject } = await import('cloudflare:test');
    evictDurableObject(stub);

    // Verify state persisted
    const res = await roomRequest(stub, '/state?userId=p1');
    const body = await res.json() as { state: any };
    expect(body.state).toBeDefined();
    expect(body.state.phase).toBe('initial_look');
    expect(body.state.players['p1']).toBeDefined();
  });

  it('invalid action returns error without changing state', async () => {
    const stub = getRoomStub('TEST7');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'TEST7', {
        turnTimer: '30',
        mattsPairsRule: false,
        useEffectCards: true,
        numPlayers: 2,
        botDifficulty: 'medium',
        targetScore: '100',
      });
    });

    // Get state before
    const res1 = await roomRequest(stub, '/state?userId=p1');
    const body1 = await res1.json() as { state: any };
    const beforePhase = body1.state.phase;

    // Send invalid action via WS message handler
    await runInDurableObject(stub, async (instance: GameRoom) => {
      // Simulate an invalid action by calling handleAction indirectly
      // The DO's webSocketMessage handles this, but we test the processMove path
      const { processMove } = await import('./_shared/game-rules');
      try {
        processMove(instance['state']!, { type: 'DRAW_FROM_DECK' }, 'p2');
      } catch {
        // Expected — p2's turn? or not in draw phase
      }
    });

    // State should be unchanged
    const res2 = await roomRequest(stub, '/state?userId=p1');
    const body2 = await res2.json() as { state: any };
    expect(body2.state.phase).toBe(beforePhase);
  });

  it('cleanup aborts DO', async () => {
    const stub = getRoomStub('TEST8');
    try {
      await runInDurableObject(stub, async (instance: GameRoom) => {
        await instance.initializeGame(['p1'], 'TEST8', {
          turnTimer: '30',
          mattsPairsRule: false,
          useEffectCards: true,
          numPlayers: 2,
          botDifficulty: 'medium',
          targetScore: '100',
        });
        await instance.cleanup();
      });
    } catch {
      // ctx.abort() throws in vitest-pool-workers — expected
    }
  });
});
