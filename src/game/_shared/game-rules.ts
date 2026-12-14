// deno-lint-ignore-file prefer-const no-explicit-any
import { Card, GameState, PlayerState, Suit, Rank, GameAction } from './types';

// --- Card Values & Generation ---

export const getCardValue = (rank: Rank, suit: Suit): number => {
  if (rank === 'joker') return -1;

  // Red Kings (Hearts/Diamonds) = 0
  // Black Kings (Spades/Clubs) = 13
  if (rank === 'K') {
    if (suit === 'hearts' || suit === 'diamonds') return 0;
    return 13;
  }

  // Red Jack/Queen = 0
  if ((rank === 'J' || rank === 'Q') && (suit === 'hearts' || suit === 'diamonds')) {
    return 0;
  }

  if (rank === 'A') return 1;
  if (rank === 'J') return 11;
  if (rank === 'Q') return 12;

  return parseInt(rank, 10);
};

export const createDeck = (): Card[] => {
  const suits: Suit[] = ['hearts', 'diamonds', 'clubs', 'spades'];
  const ranks: Rank[] = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

  let deck: Card[] = [];

  // Standard 52 cards
  for (const suit of suits) {
    for (const rank of ranks) {
      deck.push({
        id: crypto.randomUUID(),
        suit,
        rank,
        value: getCardValue(rank, suit),
        faceUp: false,
      });
    }
  }

  // Add 2 Jokers
  deck.push({ id: crypto.randomUUID(), suit: 'joker', rank: 'joker', value: -1, faceUp: false });
  deck.push({ id: crypto.randomUUID(), suit: 'joker', rank: 'joker', value: -1, faceUp: false });

  return shuffle(deck);
};

export const shuffle = <T>(items: T[]): T[] => {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
};

// --- Game Logic ---

export const initializeGame = (playerIds: string[], roomCode: string, settings: any): GameState => {
  const deck = createDeck();
  const players: Record<string, PlayerState> = {};

  playerIds.forEach((pid) => {
    const hand = deck.splice(0, 4);
    players[pid] = {
      id: pid,
      name: 'Player ' + pid.substring(0, 4),
      isConnected: true,
      isReady: false,
      cards: hand,
      score: 0,
      kabooCalled: false,
    };
  });

  const firstDiscard = deck.shift();
  if (firstDiscard) {
    firstDiscard.faceUp = true;
  }
  const discardPile = firstDiscard ? [firstDiscard] : [];

  const playerOrder = shuffle([...playerIds]);

  return {
    roomCode,
    phase: 'initial_look',
    settings,
    players,
    playerOrder,
    deck,
    discardPile,
    currentTurnUserId: playerOrder[0],
    turnPhase: 'draw',
    drawnCard: null,
    pendingEffect: null,
    kabooCallerId: null,
    turnsLeftAfterKaboo: null,
    lastAction: 'Game Started',
    initialPeeked: {},
  };
};

export const recordInitialPeek = (state: GameState, userId: string, cardIndex: number): GameState => {
  if (state.phase !== 'initial_look') throw new Error('Not in initial_look phase');

  const player = state.players[userId];
  if (!player) throw new Error('Player not found');
  if (cardIndex < 0 || cardIndex >= player.cards.length) throw new Error('Invalid card index');

  if (!state.initialPeeked) {
    state.initialPeeked = {};
  }

  const existing = state.initialPeeked[userId] || [];
  if (existing.includes(cardIndex)) {
    return state;
  }
  if (existing.length >= 2) throw new Error('Already peeked maximum cards');

  state.initialPeeked[userId] = [...existing, cardIndex];
  state.lastAction = `${player.name} peeked a card`;

  return state;
};

export const drawFromDeck = (state: GameState, userId: string): GameState => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'draw') throw new Error('Cannot draw in this phase');

  if (state.deck.length === 0) {
    // Deck exhausted: the round ends now. Keep a real Kaboo caller if there
    // is one, so their penalty/bonus is still scored correctly.
    if (!state.kabooCallerId) state.kabooCallerId = 'SYSTEM';
    state.turnsLeftAfterKaboo = 0;
    return endTurn(state);
  }

  const card = state.deck.shift();
  if (!card) throw new Error('Deck is empty');

  card.faceUp = true;
  card.source = 'deck';

  state.drawnCard = card;
  state.turnPhase = 'action';
  state.lastAction = 'Drew from deck';

  return state;
};

export const drawFromDiscard = (state: GameState, userId: string): GameState => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'draw') throw new Error('Cannot draw in this phase');
  if (state.discardPile.length === 0) throw new Error('Discard pile empty');

  const card = state.discardPile.pop()!;
  card.faceUp = true;
  card.source = 'discard';

  state.drawnCard = card;
  state.turnPhase = 'action';
  state.lastAction = 'Drew from discard';

  return state;
};

export const discardDrawnCard = (state: GameState, userId: string): GameState => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'action') throw new Error('Invalid phase');
  if (!state.drawnCard) throw new Error('No card drawn');
  if (state.drawnCard.source === 'discard') throw new Error('Cannot discard card drawn from discard pile');

  state.drawnCard.faceUp = true;
  state.discardPile.push(state.drawnCard);
  const playedCard = state.drawnCard;
  state.drawnCard = null;

  return triggerCardEffect(state, playedCard);
};

const triggerCardEffect = (state: GameState, playedCard: Card): GameState => {
  const rank = playedCard.rank;
  let effectType: 'PEEK_OWN' | 'PEEK_OTHER' | 'SWAP_EITHER' | 'LOOK_AND_SWAP' | 'FULL_VISION_SWAP' | null = null;

  if (rank === '7' || rank === '8') effectType = 'PEEK_OWN';
  else if (rank === '9' || rank === '10') effectType = 'PEEK_OTHER';
  else if (rank === 'J') effectType = 'SWAP_EITHER';
  else if (rank === 'Q') effectType = 'LOOK_AND_SWAP';
  else if (rank === 'K') effectType = 'FULL_VISION_SWAP';

  if (effectType) {
    state.turnPhase = 'effect';
    state.pendingEffect = { type: effectType, sourceCardRank: rank };
    state.lastAction = `Played ${rank} - Effect Triggered`;
    return state;
  }

  return endTurn(state);
};

export const resolveEffect = (
  state: GameState,
  userId: string,
  action: any
): { state: GameState; result?: any } => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'effect') throw new Error('Not in effect phase');
  if (!state.pendingEffect) throw new Error('No pending effect');

  const effect = state.pendingEffect.type;
  let result = null;

  if (effect === 'PEEK_OWN' || effect === 'PEEK_OTHER') {
    const targetPlayerId = action.targetPlayerId || (effect === 'PEEK_OWN' ? userId : null);
    const targetCardIndex = action.cardIndex;

    if (!targetPlayerId) throw new Error('Target player required');
    if (targetCardIndex === undefined) throw new Error('Card index required');

    const targetPlayer = state.players[targetPlayerId];
    if (!targetPlayer) throw new Error('Target player not found');
    if (!targetPlayer.cards[targetCardIndex]) throw new Error('Target card invalid');

    if (effect === 'PEEK_OWN' && targetPlayerId !== userId) throw new Error('Must peek own card');
    if (effect === 'PEEK_OTHER' && targetPlayerId === userId) throw new Error("Must peek other player's card");

    result = targetPlayer.cards[targetCardIndex];
    state.lastAction = effect === 'PEEK_OWN' ? `Peeked own card` : `Peeked ${targetPlayer.name}'s card`;
  } else if (effect === 'SWAP_EITHER' || effect === 'LOOK_AND_SWAP' || effect === 'FULL_VISION_SWAP') {
    let p1Id, c1Idx, p2Id, c2Idx;

    if (action.card1 && action.card2) {
      p1Id = action.card1.playerId;
      c1Idx = action.card1.cardIndex;
      p2Id = action.card2.playerId;
      c2Idx = action.card2.cardIndex;
    } else {
      p1Id = userId;
      c1Idx = action.ownCardIndex;
      p2Id = action.targetPlayerId;
      c2Idx = action.cardIndex;
    }

    if (p1Id && c1Idx !== undefined && p2Id && c2Idx !== undefined) {
      const p1 = state.players[p1Id];
      const p2 = state.players[p2Id];
      if (!p1 || !p2) throw new Error('Players not found for swap');
      if (!p1.cards[c1Idx] || !p2.cards[c2Idx]) throw new Error('Invalid cards for swap');

      const card1 = p1.cards[c1Idx];
      const card2 = p2.cards[c2Idx];

      p1.cards[c1Idx] = card2;
      p2.cards[c2Idx] = card1;

      state.lastAction = `Swapped cards between ${p1.name} and ${p2.name}`;
    } else if (effect === 'LOOK_AND_SWAP' || effect === 'FULL_VISION_SWAP') {
      const targetPlayerId = action.targetPlayerId;
      const targetCardIndex = action.cardIndex;
      if (!targetPlayerId || targetCardIndex === undefined) throw new Error('Target required for peek');

      const targetPlayer = state.players[targetPlayerId];
      if (!targetPlayer) throw new Error('Target player not found');
      result = targetPlayer.cards[targetCardIndex];
      state.lastAction = `Peeked card during ${effect}`;
    } else {
      throw new Error('Missing parameters for swap');
    }
  }

  state.pendingEffect = null;
  return { state: endTurn(state), result };
};

export const snapCard = (state: GameState, userId: string, cardIndex: number): GameState => {
  // Snapping only makes sense while cards are in play. Allowing it during
  // initial_look or after scoring let players mutate a finished game.
  if (state.phase !== 'playing') throw new Error('Cannot snap now');
  if (state.discardPile.length === 0) throw new Error('No discard pile to snap to');

  const topDiscard = state.discardPile[state.discardPile.length - 1];
  const player = state.players[userId];

  if (!player) throw new Error('Player not found');
  if (!player.cards[cardIndex]) throw new Error('Invalid card');

  const card = player.cards[cardIndex];

  if (card.rank === topDiscard.rank) {
    player.cards.splice(cardIndex, 1);
    card.faceUp = true;
    state.discardPile.push(card);
    state.lastAction = `${player.name} snapped a ${card.rank}!`;
  } else {
    if (state.deck.length > 0) {
      const penaltyCard = state.deck.shift()!;
      penaltyCard.faceUp = false;
      player.cards.push(penaltyCard);
      state.lastAction = `${player.name} failed snap! Penalty card.`;
    } else {
      state.lastAction = `${player.name} failed snap! No deck left.`;
    }
  }

  return state;
};

export const swapWithOwn = (state: GameState, userId: string, cardIndex: number): GameState => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'action') throw new Error('Invalid phase');
  if (!state.drawnCard) throw new Error('No card drawn');

  const player = state.players[userId];
  if (!player) throw new Error('Player not found');
  if (cardIndex < 0 || cardIndex >= player.cards.length) throw new Error('Invalid card index');

  const oldCard = player.cards[cardIndex];
  player.cards[cardIndex] = state.drawnCard;
  player.cards[cardIndex].faceUp = false;

  oldCard.faceUp = true;
  state.discardPile.push(oldCard);
  state.drawnCard = null;

  state.lastAction = `Swapped card`;

  return triggerCardEffect(state, oldCard);
};

export const callKaboo = (state: GameState, userId: string): GameState => {
  if (state.currentTurnUserId !== userId) throw new Error('Not your turn');
  if (state.turnPhase !== 'draw') throw new Error('Cannot call Kaboo after drawing');
  if (state.kabooCallerId) throw new Error('Kaboo already called');

  state.kabooCallerId = userId;
  state.turnsLeftAfterKaboo = state.playerOrder.length;
  state.lastAction = `Called Kaboo!`;

  return endTurn(state);
};

export const calculateScores = (state: GameState): GameState => {
  let minScore = Infinity;
  const scores: Record<string, number> = {};

  for (const pid of state.playerOrder) {
    const player = state.players[pid];
    const sum = player.cards.reduce((acc, card) => acc + card.value, 0);
    scores[pid] = sum;
    if (pid !== state.kabooCallerId) {
      if (sum < minScore) minScore = sum;
    }
  }

  if (state.kabooCallerId === 'SYSTEM') {
    // Deck ran out: nobody called Kaboo, so there is no caller penalty.
    state.lastAction = 'Deck empty - round over';
  } else if (state.kabooCallerId && scores[state.kabooCallerId] !== undefined) {
    const callerScore = scores[state.kabooCallerId];
    if (callerScore > minScore) {
      scores[state.kabooCallerId] += 20;
      state.lastAction = 'Kaboo Failed! +20 Penalty';
    } else if (callerScore === minScore) {
      scores[state.kabooCallerId] += 20;
      state.lastAction = 'Kaboo Tied! +20 Penalty';
    } else {
      state.lastAction = 'Kaboo Success!';
    }
  }

  for (const pid of state.playerOrder) {
    state.players[pid].score += scores[pid];
  }

  return state;
};

/**
 * Give up the current turn (turn timer ran out, or the active player left).
 * A held card goes face-up onto the discard pile WITHOUT triggering its
 * effect, any pending effect is dropped, and the turn advances normally so
 * the Kaboo countdown still ticks.
 */
export const forfeitTurn = (state: GameState): GameState => {
  if (state.drawnCard) {
    const card = state.drawnCard;
    card.faceUp = true;
    delete card.source;
    state.discardPile.push(card);
    state.drawnCard = null;
  }
  state.pendingEffect = null;
  state.lastAction = 'Turn timed out';
  return endTurn(state);
};

const endTurn = (state: GameState): GameState => {
  state.turnPhase = 'draw';

  if (state.turnsLeftAfterKaboo !== null) {
    state.turnsLeftAfterKaboo--;
    if (state.turnsLeftAfterKaboo < 0) {
      state.phase = 'scoring';
      return calculateScores(state);
    }
  }

  const currentIdx = state.playerOrder.indexOf(state.currentTurnUserId!);
  const nextIdx = (currentIdx + 1) % state.playerOrder.length;
  state.currentTurnUserId = state.playerOrder[nextIdx];

  if (state.turnsLeftAfterKaboo === 0 && state.currentTurnUserId === state.kabooCallerId) {
    state.phase = 'scoring';
    return calculateScores(state);
  }

  return state;
};

export const handleReadyToPlay = (state: GameState, userId: string): GameState => {
  if (state.phase !== 'initial_look') throw new Error('Not in initial_look phase');

  const player = state.players[userId];
  if (!player) throw new Error('Player not found');

  player.isReady = true;
  state.lastAction = `${player.name} is ready`;

  const allReady = state.playerOrder.every((pid) => state.players[pid].isReady);

  if (allReady) {
    state.phase = 'playing';
    state.turnPhase = 'draw';
    state.lastAction = 'All players ready! Game started.';
  }

  return state;
};

const IN_PLAY_ACTIONS = new Set<GameAction['type']>([
  'DRAW_FROM_DECK',
  'DRAW_FROM_DISCARD',
  'DISCARD_DRAWN',
  'SWAP_WITH_OWN',
  'CALL_KABOO',
  'PEEK_OWN',
  'SPY_OPPONENT',
  'SWAP_ANY',
]);

export const processMove = (state: GameState, action: GameAction, userId: string): { state: GameState; result?: any } => {
  // Turn actions are only legal while the round is being played. Without
  // this, the first player could draw during initial_look, and the current
  // player could keep playing after scoring (re-scoring the round).
  if (IN_PLAY_ACTIONS.has(action.type) && state.phase !== 'playing') {
    throw new Error('Game is not in play');
  }
  switch (action.type) {
    case 'START_GAME':
      throw new Error('Use start-game function');
    case 'INITIAL_PEEK':
      return { state: recordInitialPeek(state, userId, action.cardIndex) };
    case 'READY_TO_PLAY':
      return { state: handleReadyToPlay(state, userId) };
    case 'DRAW_FROM_DECK':
      return { state: drawFromDeck(state, userId) };
    case 'DRAW_FROM_DISCARD':
      return { state: drawFromDiscard(state, userId) };
    case 'DISCARD_DRAWN':
      return { state: discardDrawnCard(state, userId) };
    case 'SWAP_WITH_OWN':
      return { state: swapWithOwn(state, userId, action.cardIndex) };
    case 'CALL_KABOO':
      return { state: callKaboo(state, userId) };
    case 'SNAP':
      return { state: snapCard(state, userId, action.cardIndex) };

    // Effects
    case 'PEEK_OWN':
    case 'SPY_OPPONENT':
    case 'SWAP_ANY':
      return resolveEffect(state, userId, action);

    default:
      throw new Error('Invalid action type');
  }
};

export const sanitizeState = (state: GameState, viewingPlayerId: string): GameState => {
  if (!state) return state;
  const safeState = JSON.parse(JSON.stringify(state));

  // Mask Deck (keep count)
  if (safeState.deck && Array.isArray(safeState.deck)) {
    safeState.deck = safeState.deck.map((c: Card) => ({ ...c, value: 0, suit: 'hearts', rank: 'A', faceUp: false }));
  }

  // Mask Players Cards
  if (safeState.players) {
    for (const pid in safeState.players) {
      const player = safeState.players[pid];
      if (player && player.cards && Array.isArray(player.cards)) {
        player.cards = player.cards.map((card: Card, index: number) => {
          if (state.phase === 'initial_look' && pid === viewingPlayerId) {
            const peeked = (state.initialPeeked && state.initialPeeked[viewingPlayerId]) || [];
            if (peeked.includes(index)) {
              return card;
            }
          }

          if (card.faceUp) return card;
          return { ...card, value: 0, suit: 'hearts', rank: 'A', faceUp: false };
        });
      }
      // Privacy: strip per-player private data from everyone except owner.
      if (pid !== viewingPlayerId && player?.private !== undefined) {
        delete player.private;
      }
    }
  }

  // Privacy: my own initial-peek history only. Others' peek lists leak
  // information about which cards were seen.
  if (safeState.initialPeeked) {
    safeState.initialPeeked = {
      [viewingPlayerId]: safeState.initialPeeked[viewingPlayerId] ?? [],
    };
  }

  // Mask Drawn Card
  if (safeState.drawnCard) {
    if (safeState.drawnCard.source === 'deck') {
      if (viewingPlayerId !== safeState.currentTurnUserId) {
        safeState.drawnCard = { ...safeState.drawnCard, value: 0, suit: 'hearts', rank: 'A', faceUp: false };
      }
    }
  }

  return safeState;
};
