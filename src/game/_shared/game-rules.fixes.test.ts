import { describe, it, expect } from 'vitest';
import { initializeGame, processMove, forfeitTurn, calculateScores } from './game-rules';
import type { Card, GameState } from './types';

const settings = {
  turnTimer: '30',
  mattsPairsRule: false,
  useEffectCards: true,
  numPlayers: 2,
  botDifficulty: 'medium',
  targetScore: '100',
};

function card(rank: Card['rank'], value: number, suit: Card['suit'] = 'clubs'): Card {
  return { id: `${rank}-${Math.random()}`, rank, suit, value, faceUp: false };
}

function playing(players = ['p1', 'p2']): GameState {
  const game = initializeGame(players, 'TEST', settings);
  game.playerOrder = [...players];
  game.currentTurnUserId = players[0];
  game.phase = 'playing';
  game.turnPhase = 'draw';
  return game;
}

describe('phase guard on turn actions', () => {
  it('rejects drawing during initial_look', () => {
    const game = initializeGame(['p1', 'p2'], 'TEST', settings);
    const first = game.currentTurnUserId!;
    expect(() => processMove(game, { type: 'DRAW_FROM_DECK' }, first)).toThrow('Game is not in play');
    expect(game.drawnCard).toBeNull();
  });

  it('rejects any turn action after scoring, so a round is never scored twice', () => {
    const game = playing();
    processMove(game, { type: 'CALL_KABOO' }, 'p1');
    // p2 plays a plain card, round ends.
    game.deck.unshift(card('3', 3));
    processMove(game, { type: 'DRAW_FROM_DECK' }, 'p2');
    processMove(game, { type: 'DISCARD_DRAWN' }, 'p2');
    expect(game.phase).toBe('scoring');

    const scores = Object.fromEntries(game.playerOrder.map((p) => [p, game.players[p].score]));
    const turn = game.currentTurnUserId!;
    expect(() => processMove(game, { type: 'DRAW_FROM_DECK' }, turn)).toThrow('Game is not in play');
    expect(() => processMove(game, { type: 'CALL_KABOO' }, turn)).toThrow('Game is not in play');
    for (const p of game.playerOrder) expect(game.players[p].score).toBe(scores[p]);
  });

  it('rejects snap outside the playing phase', () => {
    const look = initializeGame(['p1', 'p2'], 'TEST', settings);
    expect(() => processMove(look, { type: 'SNAP', cardIndex: 0 }, 'p1')).toThrow('Cannot snap now');

    const done = playing();
    done.phase = 'scoring';
    const before = done.players.p1.cards.length;
    expect(() => processMove(done, { type: 'SNAP', cardIndex: 0 }, 'p1')).toThrow('Cannot snap now');
    expect(done.players.p1.cards.length).toBe(before);
  });
});

describe('forfeitTurn (timer ran out / player left)', () => {
  it('discards a held deck card without triggering its effect and advances the turn', () => {
    const game = playing();
    game.deck.unshift(card('K', 13));
    processMove(game, { type: 'DRAW_FROM_DECK' }, 'p1');
    const held = game.drawnCard!;

    forfeitTurn(game);
    expect(game.drawnCard).toBeNull();
    expect(game.pendingEffect).toBeNull();
    expect(game.turnPhase).toBe('draw');
    expect(game.currentTurnUserId).toBe('p2');
    expect(game.discardPile[game.discardPile.length - 1].id).toBe(held.id);
  });

  it('returns a card taken from the discard pile instead of losing it', () => {
    const game = playing();
    const top = game.discardPile[game.discardPile.length - 1];
    const total = game.deck.length + game.discardPile.length;
    processMove(game, { type: 'DRAW_FROM_DISCARD' }, 'p1');

    forfeitTurn(game);
    expect(game.discardPile[game.discardPile.length - 1].id).toBe(top.id);
    expect(game.deck.length + game.discardPile.length).toBe(total);
  });

  it('clears a pending effect', () => {
    const game = playing();
    game.deck.unshift(card('7', 7));
    processMove(game, { type: 'DRAW_FROM_DECK' }, 'p1');
    processMove(game, { type: 'DISCARD_DRAWN' }, 'p1');
    expect(game.turnPhase).toBe('effect');

    forfeitTurn(game);
    expect(game.pendingEffect).toBeNull();
    expect(game.currentTurnUserId).toBe('p2');
  });

  it('still ticks the Kaboo countdown', () => {
    const game = playing();
    processMove(game, { type: 'CALL_KABOO' }, 'p1');
    expect(game.currentTurnUserId).toBe('p2');
    forfeitTurn(game);
    expect(game.phase).toBe('scoring');
  });
});

describe('scoring when the deck runs out', () => {
  it('reports an empty deck, not a Kaboo result', () => {
    const game = playing();
    game.deck = [];
    processMove(game, { type: 'DRAW_FROM_DECK' }, 'p1');
    expect(game.phase).toBe('scoring');
    expect(game.lastAction).toBe('Deck empty - round over');
  });

  it('keeps a real Kaboo caller so their penalty still applies', () => {
    const game = playing();
    game.players.p1.cards = [card('10', 10)];
    game.players.p2.cards = [card('2', 2)];
    processMove(game, { type: 'CALL_KABOO' }, 'p1');
    game.deck = [];
    processMove(game, { type: 'DRAW_FROM_DECK' }, 'p2');

    expect(game.kabooCallerId).toBe('p1');
    expect(game.phase).toBe('scoring');
    expect(game.players.p1.score).toBe(30); // 10 + 20 failed-Kaboo penalty
    expect(game.players.p2.score).toBe(2);
  });

  it('does not crash or claim success when the caller has left', () => {
    const game = playing();
    game.kabooCallerId = 'gone';
    calculateScores(game);
    expect(game.lastAction).not.toBe('Kaboo Success!');
  });
});
