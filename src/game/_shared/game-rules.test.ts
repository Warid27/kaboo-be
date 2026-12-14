import { describe, it, expect } from 'vitest';
import {
  createDeck,
  initializeGame,
  drawFromDeck,
  discardDrawnCard,
  swapWithOwn,
  callKaboo,
  getCardValue,
  resolveEffect,
  snapCard,
  sanitizeState,
  drawFromDiscard,
  handleReadyToPlay,
  processMove,
} from './game-rules';

const mockSettings = {
  turnTimer: '30',
  mattsPairsRule: false,
  useEffectCards: true,
  numPlayers: 2,
  botDifficulty: 'medium',
  targetScore: '100',
};

describe('Deck Creation', () => {
  it('creates 54 cards (52 + 2 jokers)', () => {
    const deck = createDeck();
    expect(deck.length).toBe(54);
  });
});

describe('Game Initialization', () => {
  it('deals 4 cards per player, 1 discard, rest in deck', () => {
    const players = ['p1', 'p2'];
    const game = initializeGame(players, 'TEST', mockSettings);
    expect(game.deck.length).toBe(54 - 8 - 1);
    expect(game.discardPile.length).toBe(1);
    expect(game.players['p1'].cards.length).toBe(4);
  });
});

describe('Turn Flow - Draw and Discard', () => {
  it('draws from deck then discards, advances turn', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';

    game = drawFromDeck(game, 'p1');
    expect(game.turnPhase).toBe('action');

    game.drawnCard!.rank = '3';
    game = discardDrawnCard(game, 'p1');
    expect(game.turnPhase).toBe('draw');
    expect(game.currentTurnUserId).toBe('p2');
  });
});

describe('Turn Flow - Swap', () => {
  it('swap replaces hand card and discards old', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.turnPhase = 'draw';

    game = drawFromDeck(game, 'p1');
    const drawnCard = game.drawnCard!;
    const oldHandCard = game.players['p1'].cards[0];
    game.players['p1'].cards[0].rank = '3';

    game.turnPhase = 'action';
    game = swapWithOwn(game, 'p1', 0);

    expect(game.players['p1'].cards[0].id).toBe(drawnCard.id);
    expect(game.discardPile[game.discardPile.length - 1].id).toBe(oldHandCard.id);
    expect(game.currentTurnUserId).toBe('p2');
  });
});

describe('Kaboo Logic', () => {
  it('callKaboo sets caller, counts down, enters scoring', () => {
    const players = ['p1', 'p2', 'p3'];
    let game = initializeGame(players, 'KABOO', { ...mockSettings, numPlayers: 3 });
    game.currentTurnUserId = 'p1';
    game.playerOrder = ['p1', 'p2', 'p3'];

    game = callKaboo(game, 'p1');
    expect(game.kabooCallerId).toBe('p1');
    expect(game.turnsLeftAfterKaboo).toBe(2);
    expect(game.currentTurnUserId).toBe('p2');

    game = drawFromDeck(game, 'p2');
    game.drawnCard!.rank = '3';
    game = discardDrawnCard(game, 'p2');
    expect(game.turnsLeftAfterKaboo).toBe(1);
    expect(game.currentTurnUserId).toBe('p3');

    game = drawFromDeck(game, 'p3');
    game.drawnCard!.rank = '3';
    game = discardDrawnCard(game, 'p3');
    expect(game.turnsLeftAfterKaboo).toBe(0);
    expect(game.phase).toBe('scoring');
  });
});

describe('Card Values', () => {
  it('red kings = 0, black kings = 13, red J/Q = 0', () => {
    expect(getCardValue('K', 'hearts')).toBe(0);
    expect(getCardValue('K', 'diamonds')).toBe(0);
    expect(getCardValue('K', 'spades')).toBe(13);
    expect(getCardValue('K', 'clubs')).toBe(13);
    expect(getCardValue('Q', 'hearts')).toBe(0);
    expect(getCardValue('J', 'diamonds')).toBe(0);
    expect(getCardValue('Q', 'spades')).toBe(12);
    expect(getCardValue('J', 'clubs')).toBe(11);
  });
});

describe('Card Effect - Peek Own (7)', () => {
  it('discarding 7 triggers PEEK_OWN effect', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';

    game = drawFromDeck(game, 'p1');
    game.drawnCard!.rank = '7';
    game = discardDrawnCard(game, 'p1');

    expect(game.turnPhase).toBe('effect');
    expect(game.pendingEffect?.type).toBe('PEEK_OWN');

    const result = resolveEffect(game, 'p1', { targetPlayerId: 'p1', cardIndex: 0 });
    game = result.state;

    expect(game.turnPhase).toBe('draw');
    expect(game.currentTurnUserId).toBe('p2');
  });
});

describe('Card Effect - Trigger on Swap', () => {
  it('swapping out a 7 triggers effect', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';

    game = drawFromDeck(game, 'p1');
    game.drawnCard!.rank = '3';
    game.players['p1'].cards[0] = { id: 'c7', rank: '7', suit: 'spades', value: 7, faceUp: false };

    game = swapWithOwn(game, 'p1', 0);

    expect(game.turnPhase).toBe('effect');
    expect(game.pendingEffect?.type).toBe('PEEK_OWN');
    expect(game.discardPile[game.discardPile.length - 1].rank).toBe('7');
  });
});

describe('Snap Logic', () => {
  it('matching rank snap removes card from hand', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.phase = 'playing'; // snapping is only allowed during play
    game.discardPile = [{ id: 'd1', rank: '5', suit: 'hearts', value: 5, faceUp: true }];
    game.players['p1'].cards[0] = { id: 'c1', rank: '5', suit: 'spades', value: 5, faceUp: false };
    const initialHandSize = game.players['p1'].cards.length;

    game = snapCard(game, 'p1', 0);

    expect(game.players['p1'].cards.length).toBe(initialHandSize - 1);
    expect(game.discardPile.length).toBe(2);
    expect(game.discardPile[game.discardPile.length - 1].rank).toBe('5');
  });
});

describe('State Sanitization', () => {
  it('masks drawn card for non-active player', () => {
    const players = ['p1', 'p2'];
    const game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.drawnCard = { id: 'd1', rank: '7', suit: 'spades', value: 7, faceUp: true, source: 'deck' } as any;

    const p1State = sanitizeState(game, 'p1');
    expect(p1State.drawnCard?.rank).toBe('7');
    expect(p1State.drawnCard?.faceUp).toBe(true);

    const p2State = sanitizeState(game, 'p2');
    expect(p2State.drawnCard?.rank).toBe('A');
    expect(p2State.drawnCard?.suit).toBe('hearts');
    expect(p2State.drawnCard?.faceUp).toBe(false);
  });

  it('strips other players initialPeeked and private data', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 0 }, 'p1').state;
    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 1 }, 'p2').state;
    game.players['p1'].private = { memory: 'secret' };
    game.players['p2'].private = { memory: 'secret2' };

    const p1View = sanitizeState(game, 'p1');
    expect(p1View.initialPeeked).toEqual({ p1: [0] });
    expect(p1View.initialPeeked?.p2).toBeUndefined();
    expect(p1View.players['p2'].private).toBeUndefined();
    expect(p1View.players['p1'].private).toEqual({ memory: 'secret' });
  });
});

describe('INITIAL_PEEK', () => {
  it('allows peeking 2 cards during initial_look', () => {
    const players = ['p1'];
    let game = initializeGame(players, 'TEST', mockSettings);
    const userId = 'p1';

    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 0 }, userId).state;
    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 2 }, userId).state;

    const view = sanitizeState(game, userId);
    expect(view.players[userId].cards[0].id).toBe(game.players[userId].cards[0].id);
    expect(view.players[userId].cards[2].id).toBe(game.players[userId].cards[2].id);
    expect(view.players[userId].cards[1].rank).toBe('A');
  });

  it('rejects invalid index and >2 peeks', () => {
    const players = ['p1'];
    let game = initializeGame(players, 'TEST', mockSettings);
    const userId = 'p1';

    expect(() => processMove(game, { type: 'INITIAL_PEEK', cardIndex: -1 }, userId)).toThrow('Invalid card index');
    expect(() => processMove(game, { type: 'INITIAL_PEEK', cardIndex: 4 }, userId)).toThrow('Invalid card index');

    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 0 }, userId).state;
    game = processMove(game, { type: 'INITIAL_PEEK', cardIndex: 1 }, userId).state;
    expect(() => processMove(game, { type: 'INITIAL_PEEK', cardIndex: 2 }, userId)).toThrow('Already peeked maximum cards');

    game.phase = 'playing';
    expect(() => processMove(game, { type: 'INITIAL_PEEK', cardIndex: 0 }, userId)).toThrow('Not in initial_look phase');
  });
});

describe('READY_TO_PLAY', () => {
  it('transitions to playing when all ready', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);

    game = handleReadyToPlay(game, 'p1');
    expect(game.phase).toBe('initial_look');

    game = handleReadyToPlay(game, 'p2');
    expect(game.phase).toBe('playing');
    expect(game.turnPhase).toBe('draw');
  });

  it('rejects wrong phase and unknown player', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.phase = 'playing';
    expect(() => handleReadyToPlay(game, 'p1')).toThrow('Not in initial_look phase');

    game = initializeGame(players, 'TEST', mockSettings);
    expect(() => handleReadyToPlay(game, 'unknown')).toThrow('Player not found');
  });
});

describe('DRAW_FROM_DECK', () => {
  it('rejects wrong phase and wrong turn', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.turnPhase = 'action';
    expect(() => drawFromDeck(game, 'p1')).toThrow('Cannot draw in this phase');

    game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    expect(() => drawFromDeck(game, 'p2')).toThrow('Not your turn');
  });

  it('empty deck triggers auto Kaboo and scoring', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.deck = [];

    game = drawFromDeck(game, 'p1');
    expect(game.kabooCallerId).toBe('SYSTEM');
    expect(game.phase).toBe('scoring');
  });
});

describe('DRAW_FROM_DISCARD', () => {
  it('happy path and empty pile', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.discardPile = [];
    expect(() => drawFromDiscard(game, 'p1')).toThrow('Discard pile empty');

    game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    const top = game.discardPile[game.discardPile.length - 1];
    game.turnPhase = 'draw';
    game = drawFromDiscard(game, 'p1');
    expect(game.drawnCard?.id).toBe(top.id);
    expect(game.turnPhase).toBe('action');
  });
});

describe('SWAP_WITH_OWN', () => {
  it('rejects no card drawn and invalid index', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.turnPhase = 'action';
    expect(() => swapWithOwn(game, 'p1', 0)).toThrow('No card drawn');

    game.turnPhase = 'draw';
    game = drawFromDeck(game, 'p1');
    game.turnPhase = 'action';
    expect(() => swapWithOwn(game, 'p1', -1)).toThrow('Invalid card index');
  });
});

describe('DISCARD_DRAWN', () => {
  it('rejects no card drawn and wrong phase', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.turnPhase = 'action';
    expect(() => discardDrawnCard(game, 'p1')).toThrow('No card drawn');

    game.turnPhase = 'draw';
    game = drawFromDeck(game, 'p1');
    game.turnPhase = 'draw';
    expect(() => discardDrawnCard(game, 'p1')).toThrow('Invalid phase');
  });
});

describe('SNAP', () => {
  it('failure penalty draws from deck, empty deck = no penalty', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.phase = 'playing'; // snapping is only allowed during play
    game.discardPile = [{ id: 'd1', rank: '5', suit: 'hearts', value: 5, faceUp: true }];
    game.players['p1'].cards[0] = { id: 'c1', rank: '9', suit: 'spades', value: 9, faceUp: false } as any;

    const deckSize = game.deck.length;
    game = snapCard(game, 'p1', 0);
    expect(game.deck.length).toBe(deckSize - 1);

    game.deck = [];
    game.discardPile = [{ id: 'd2', rank: '3', suit: 'clubs', value: 3, faceUp: true }];
    game.players['p1'].cards[0] = { id: 'c2', rank: '4', suit: 'clubs', value: 4, faceUp: false } as any;
    game = snapCard(game, 'p1', 0);
    expect(game.deck.length).toBe(0);
  });
});

describe('CALL_KABOO', () => {
  it('rejects after drawing, wrong turn, and duplicate', () => {
    const players = ['p1', 'p2'];
    let game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game.turnPhase = 'action';
    expect(() => callKaboo(game, 'p1')).toThrow('Cannot call Kaboo after drawing');

    game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    expect(() => callKaboo(game, 'p2')).toThrow('Not your turn');

    game = initializeGame(players, 'TEST', mockSettings);
    game.currentTurnUserId = 'p1';
    game = callKaboo(game, 'p1');
    game.currentTurnUserId = 'p1';
    expect(() => callKaboo(game, 'p1')).toThrow('Kaboo already called');
  });
});
