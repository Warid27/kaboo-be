export type Suit = 'hearts' | 'diamonds' | 'clubs' | 'spades' | 'joker';
export type Rank = 'A' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'joker';

export interface Card {
  id: string;
  suit: Suit;
  rank: Rank;
  value: number;
  faceUp: boolean;
  source?: 'deck' | 'discard';
}

export interface PlayerState {
  id: string;
  name: string;
  isHost?: boolean;
  isConnected: boolean;
  isReady?: boolean;
  cards: Card[];
  score: number;
  kabooCalled: boolean;
  /** Private to each player (effects/memory). Never broadcast to others. */
  private?: Record<string, unknown>;
}

export interface GameSettings {
  turnTimer: string;
  mattsPairsRule: boolean;
  useEffectCards: boolean;
  numPlayers: number;
  botDifficulty: string;
  targetScore: string;
}

export interface GameState {
  roomCode: string;
  phase: 'lobby' | 'dealing' | 'initial_look' | 'playing' | 'scoring' | 'finished';
  settings: GameSettings;
  players: Record<string, PlayerState>;
  playerOrder: string[];
  initialPeeked?: Record<string, number[]>;
  deck: Card[];
  discardPile: Card[];
  currentTurnUserId: string | null;
  turnPhase: 'draw' | 'action' | 'discard' | 'effect';
  drawnCard: Card | null;
  pendingEffect: {
    type: 'PEEK_OWN' | 'PEEK_OTHER' | 'SWAP_EITHER' | 'LOOK_AND_SWAP' | 'FULL_VISION_SWAP';
    sourceCardRank?: Rank;
  } | null;
  kabooCallerId: string | null;
  turnsLeftAfterKaboo: number | null;
  lastAction: string | null;
}

export type GameAction =
  | { type: 'START_GAME' }
  | { type: 'INITIAL_PEEK'; cardIndex: number }
  | { type: 'READY_TO_PLAY' }
  | { type: 'DRAW_FROM_DECK' }
  | { type: 'DRAW_FROM_DISCARD' }
  | { type: 'SWAP_WITH_OWN'; cardIndex: number }
  | { type: 'DISCARD_DRAWN' }
  | { type: 'CALL_KABOO' }
  | { type: 'PEEK_OWN'; cardIndex: number }
  | { type: 'SPY_OPPONENT'; targetPlayerId: string; cardIndex: number }
  | {
      type: 'SWAP_ANY';
      targetPlayerId?: string;
      cardIndex?: number;
      ownCardIndex?: number;
      card1?: { playerId: string; cardIndex: number };
      card2?: { playerId: string; cardIndex: number };
    }
  | { type: 'SNAP'; cardIndex: number };

export interface GameResult {
  winnerId: string;
  scores: Record<string, number>;
}
