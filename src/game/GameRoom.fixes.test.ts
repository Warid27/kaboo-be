import { describe, it, expect } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { GameRoom } from './GameRoom';
import type { Card, GameState } from './_shared/types';

const settings = {
  turnTimer: '30',
  mattsPairsRule: false,
  useEffectCards: true,
  numPlayers: 2,
  botDifficulty: 'medium',
  targetScore: '100',
};

function stubFor(code: string) {
  return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
}

function card(rank: Card['rank'], value: number): Card {
  return { id: `${rank}-${Math.random()}`, rank, suit: 'clubs', value, faceUp: false };
}

type Frame = { t: string; [k: string]: unknown };

/** Open a real hibernatable WebSocket to the DO and collect frames. */
async function connect(stub: DurableObjectStub, userId: string) {
  const res = await stub.fetch(`https://do.test/ws?userId=${userId}`, { headers: { Upgrade: 'websocket' } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: Frame[] = [];
  ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data as string)));
  ws.accept();
  return {
    ws,
    frames,
    send: (msg: Frame) => ws.send(JSON.stringify(msg)),
    async waitFor(pred: (f: Frame) => boolean, ms = 2000): Promise<Frame> {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = frames.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out; got ${JSON.stringify(frames.map((f) => f.t))}`);
    },
  };
}

/** Initialize a 2-player game already in the playing phase, p1 to move. */
async function startPlaying(code: string, mutate?: (s: GameState) => void) {
  const stub = stubFor(code);
  await runInDurableObject(stub, async (instance: GameRoom) => {
    await instance.initializeGame(['p1', 'p2'], code, settings);
    const s = (instance as unknown as { state: GameState }).state;
    s.playerOrder = ['p1', 'p2'];
    s.currentTurnUserId = 'p1';
    s.phase = 'playing';
    s.turnPhase = 'draw';
    mutate?.(s);
    await instance['ctx'].storage.put('gameState', JSON.stringify(s));
  });
  return stub;
}

function readState(stub: DurableObjectStub<GameRoom>): Promise<GameState> {
  return runInDurableObject(stub, async (instance: GameRoom) => {
    const raw = await instance['ctx'].storage.get<string>('gameState');
    return JSON.parse(raw!) as GameState;
  });
}

describe('GameRoom fixes', () => {
  it('sends a peeked card privately to the player who peeked', async () => {
    const stub = await startPlaying('PEEK01', (s) => {
      s.turnPhase = 'effect';
      s.pendingEffect = { type: 'PEEK_OWN', sourceCardRank: '7' };
    });
    const p1 = await connect(stub, 'p1');
    const p2 = await connect(stub, 'p2');
    const own = (await readState(stub)).players.p1.cards[0];

    p1.send({ t: 'peek-own', cardIndex: 0 });
    const result = await p1.waitFor((f) => f.t === 'peek-result');
    expect(result).toMatchObject({ playerId: 'p1', cardIndex: 0 });
    expect((result.card as Card).id).toBe(own.id);
    expect((result.card as Card).rank).toBe(own.rank);

    // The other player gets the new state but never the peeked card.
    await p2.waitFor((f) => f.t === 'state' && (f.state as GameState).currentTurnUserId === 'p2');
    expect(p2.frames.some((f) => f.t === 'peek-result')).toBe(false);
  });

  it('spy-opponent reveals the target card only to the spy', async () => {
    const stub = await startPlaying('SPY001', (s) => {
      s.turnPhase = 'effect';
      s.pendingEffect = { type: 'PEEK_OTHER', sourceCardRank: '9' };
    });
    const p1 = await connect(stub, 'p1');
    const target = (await readState(stub)).players.p2.cards[1];

    p1.send({ t: 'spy-opponent', targetPlayerId: 'p2', cardIndex: 1 });
    const result = await p1.waitFor((f) => f.t === 'peek-result');
    expect(result).toMatchObject({ playerId: 'p2', cardIndex: 1 });
    expect((result.card as Card).id).toBe(target.id);
  });

  it('gives the next player a full turn timer instead of the leftover', async () => {
    const stub = await startPlaying('TIMER1', (s) => {
      s.deck.unshift(card('3', 3));
    });
    // Leftover deadline from the previous turn: 1 second away.
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance['ctx'].storage.setAlarm(Date.now() + 1000);
    });
    const p1 = await connect(stub, 'p1');
    p1.send({ t: 'draw-deck' });
    await p1.waitFor((f) => f.t === 'state' && (f.state as GameState).turnPhase === 'action');
    p1.send({ t: 'discard' });
    await p1.waitFor((f) => f.t === 'state' && (f.state as GameState).currentTurnUserId === 'p2');

    const alarm = await runInDurableObject(stub, (instance: GameRoom) => instance['ctx'].storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm! - Date.now()).toBeGreaterThan(25_000);
  });

  it('auto-pass never leaves the game stuck on a card effect', async () => {
    const stub = await startPlaying('AUTO01', (s) => {
      s.deck.unshift(card('K', 13)); // would trigger a swap effect if discarded normally
    });
    await connect(stub, 'p1');
    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    const s = await readState(stub);
    expect(s.currentTurnUserId).toBe('p2');
    expect(s.turnPhase).toBe('draw');
    expect(s.pendingEffect).toBeNull();
    expect(s.drawnCard).toBeNull();
  });

  it('gives an unresolved effect one extension, then skips it', async () => {
    const stub = await startPlaying('EFFECT', (s) => {
      s.turnPhase = 'effect';
      s.pendingEffect = { type: 'SWAP_EITHER', sourceCardRank: 'J' };
    });
    await connect(stub, 'p1');

    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    let s = await readState(stub);
    expect(s.currentTurnUserId).toBe('p1');
    expect(s.pendingEffect).not.toBeNull();

    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    s = await readState(stub);
    expect(s.currentTurnUserId).toBe('p2');
    expect(s.pendingEffect).toBeNull();
    expect(s.turnPhase).toBe('draw');
  });

  it('puts a held card back when the timer runs out mid-turn', async () => {
    const stub = await startPlaying('HELD01', (s) => {
      const c = s.deck.shift()!;
      c.faceUp = true;
      c.source = 'deck';
      s.drawnCard = c;
      s.turnPhase = 'action';
    });
    const before = await readState(stub);
    await connect(stub, 'p1');
    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    const s = await readState(stub);
    expect(s.drawnCard).toBeNull();
    expect(s.currentTurnUserId).toBe('p2');
    expect(s.discardPile[s.discardPile.length - 1].id).toBe(before.drawnCard!.id);
  });

  it('pauses the turn timer while nobody is connected', async () => {
    const stub = await startPlaying('PAUSE1');
    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    const s = await readState(stub);
    expect(s.currentTurnUserId).toBe('p1');
    expect(s.turnPhase).toBe('draw');
  });

  it('starts play when the initial-look deadline passes', async () => {
    const stub = stubFor('LOOK01');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2'], 'LOOK01', settings);
      const alarm = await instance['ctx'].storage.getAlarm();
      expect(alarm).not.toBeNull();
    });
    await connect(stub, 'p1');
    await runInDurableObject(stub, (instance: GameRoom) => instance.alarm());
    const s = await readState(stub);
    expect(s.phase).toBe('playing');
    expect(s.players.p1.isReady && s.players.p2.isReady).toBe(true);
  });

  it('does not hand a leaving player’s held card or effect to the next player', async () => {
    const stub = await startPlaying('KICK01', (s) => {
      s.playerOrder = ['p1', 'p2'];
      const c = s.deck.shift()!;
      c.faceUp = true;
      c.source = 'deck';
      s.drawnCard = c;
      s.turnPhase = 'effect';
      s.pendingEffect = { type: 'FULL_VISION_SWAP', sourceCardRank: 'K' };
    });
    await runInDurableObject(stub, (instance: GameRoom) => instance.kickPlayer('p1'));
    const s = await readState(stub);
    expect(s.currentTurnUserId).toBe('p2');
    expect(s.drawnCard).toBeNull();
    expect(s.pendingEffect).toBeNull();
    expect(s.turnPhase).toBe('draw');
  });

  it('starts play when the only player not ready leaves during the initial look', async () => {
    const stub = stubFor('KICK02');
    await runInDurableObject(stub, async (instance: GameRoom) => {
      await instance.initializeGame(['p1', 'p2', 'p3'], 'KICK02', { ...settings, numPlayers: 3 });
      const s = (instance as unknown as { state: GameState }).state;
      s.players.p1.isReady = true;
      s.players.p2.isReady = true;
      await instance.kickPlayer('p3');
    });
    const s = await readState(stub);
    expect(s.phase).toBe('playing');
  });
});
