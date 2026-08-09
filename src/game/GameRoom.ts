import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../index';
import type { GameState, GameAction, GameSettings } from './_shared/types';
import { initializeGame, processMove, sanitizeState } from './_shared/game-rules';
import { getRoom, updateRoomStatus, markEnded } from '../db/registry';

interface ConnectionData {
  userId: string;
}

interface WSMessage {
  t: string;
  [key: string]: unknown;
}

const TURN_TIMER_SECONDS = 30;

export class GameRoom extends DurableObject<Env> {
  private state: GameState | null = null;
  private turnAlarmScheduled = false;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      return this.handleWebSocketUpgrade(request);
    }

    if (url.pathname === '/state' && request.method === 'GET') {
      const userId = url.searchParams.get('userId');
      if (!userId) return new Response('Missing userId', { status: 400 });
      if (!this.state) await this.loadState();
      const safe = this.state ? sanitizeState(this.state, userId) : null;
      return Response.json({ state: safe });
    }

    if (url.pathname === '/kick' && request.method === 'POST') {
      const { targetId } = await request.json<{ targetId: string }>();
      if (this.state) {
        await this.kickPlayer(targetId);
      } else {
        const sockets = this.ctx.getWebSockets();
        for (const ws of sockets) {
          const tags = this.ctx.getTags(ws);
          if (tags[0] === targetId) {
            ws.close(4001, 'Kicked');
          }
        }
      }
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }

  private handleWebSocketUpgrade(request: Request): Response {
    const url = new URL(request.url);
    const userId = url.searchParams.get('userId');
    if (!userId) {
      return new Response('Missing userId', { status: 400 });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    this.ctx.acceptWebSocket(server, [userId]);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const data = this.ctx.getTags(ws);
    const userId = data[0];
    if (!userId) {
      ws.close(4001, 'No identity');
      return;
    }

    let msg: WSMessage;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      ws.send(JSON.stringify({ t: 'error', message: 'Invalid JSON' }));
      return;
    }

    try {
      await this.handleAction(userId, msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      ws.send(JSON.stringify({ t: 'error', message }));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    // Connection closed — no cleanup needed for game state
  }

  private async handleAction(userId: string, msg: WSMessage): Promise<void> {
    // Ensure state loaded from storage
    if (!this.state) {
      await this.loadState();
    }

    if (!this.state) {
      throw new Error('Game not initialized');
    }

    const action = this.parseAction(msg);
    if (!action) {
      throw new Error('Invalid action');
    }

    // Process the move
    const result = processMove(this.state, action, userId);
    this.state = result.state;

    // Persist + broadcast
    await this.saveState();
    this.broadcastState();

    // Schedule turn timer if in playing phase
    if (this.state.phase === 'playing' && this.state.currentTurnUserId) {
      this.scheduleTurnTimer();
    }

    // Handle scoring phase — update registry
    if (this.state.phase === 'scoring') {
      await this.handleScoring();
    }
  }

  private parseAction(msg: WSMessage): GameAction | null {
    switch (msg.t) {
      case 'initial-peek':
        return { type: 'INITIAL_PEEK', cardIndex: msg.cardIndex as number };
      case 'ready':
        return { type: 'READY_TO_PLAY' };
      case 'draw-deck':
        return { type: 'DRAW_FROM_DECK' };
      case 'draw-discard':
        return { type: 'DRAW_FROM_DISCARD' };
      case 'discard':
        return { type: 'DISCARD_DRAWN' };
      case 'swap':
        return { type: 'SWAP_WITH_OWN', cardIndex: msg.cardIndex as number };
      case 'call-kaboo':
        return { type: 'CALL_KABOO' };
      case 'snap':
        return { type: 'SNAP', cardIndex: msg.cardIndex as number };
      case 'peek-own':
        return { type: 'PEEK_OWN', cardIndex: msg.cardIndex as number };
      case 'spy-opponent':
        return {
          type: 'SPY_OPPONENT',
          targetPlayerId: msg.targetPlayerId as string,
          cardIndex: msg.cardIndex as number,
        };
      case 'swap-any':
        return {
          type: 'SWAP_ANY',
          card1: msg.card1 as { playerId: string; cardIndex: number },
          card2: msg.card2 as { playerId: string; cardIndex: number },
        };
      default:
        return null;
    }
  }

  // --- Lifecycle API (called from Worker routes) ---

  async initializeGame(playerIds: string[], roomCode: string, settings: GameSettings): Promise<void> {
    this.state = initializeGame(playerIds, roomCode, settings);
    await this.saveState();
  }

  async kickPlayer(targetId: string): Promise<void> {
    if (!this.state) return;

    // Remove from playerOrder
    this.state.playerOrder = this.state.playerOrder.filter((id) => id !== targetId);
    delete this.state.players[targetId];

    // If it was their turn, advance
    if (this.state.currentTurnUserId === targetId) {
      const idx = this.state.playerOrder.indexOf(targetId);
      if (idx >= 0) {
        this.state.currentTurnUserId = this.state.playerOrder[(idx + 1) % this.state.playerOrder.length];
      }
    }

    await this.saveState();
    this.broadcastState();

    // Disconnect the kicked player's WebSocket
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const tags = this.ctx.getTags(ws);
      if (tags[0] === targetId) {
        ws.close(4001, 'Kicked');
      }
    }
  }

  async cleanup(): Promise<void> {
    this.state = null;
    this.ctx.abort();
  }

  // --- Internal ---

  private broadcastState(): void {
    if (!this.state) return;
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const tags = this.ctx.getTags(ws);
      const userId = tags[0];
      if (!userId) continue;
      const safe = sanitizeState(this.state, userId);
      ws.send(JSON.stringify({ t: 'state', state: safe }));
    }
  }

  private scheduleTurnTimer(): void {
    this.ctx.storage.setAlarm(Date.now() + TURN_TIMER_SECONDS * 1000);
  }

  async alarm(): Promise<void> {
    if (!this.state) {
      await this.loadState();
    }
    if (!this.state) return;

    const currentId = this.state.currentTurnUserId;

    if (this.state.phase === 'initial_look' && currentId) {
      const idx = this.state.playerOrder.indexOf(currentId);
      this.state.currentTurnUserId = this.state.playerOrder[(idx + 1) % this.state.playerOrder.length];
    } else if (this.state.phase === 'playing' && currentId) {
      // Auto-random pass: apply a legal pass action for the current player
      try {
        processMove(this.state, { type: 'DRAW_FROM_DECK' }, currentId);
        if (this.state.drawnCard) {
          processMove(this.state, { type: 'DISCARD_DRAWN' }, currentId);
        }
      } catch {
        try {
          processMove(this.state, { type: 'DRAW_FROM_DISCARD' }, currentId);
          if (this.state.drawnCard) {
            processMove(this.state, { type: 'DISCARD_DRAWN' }, currentId);
          }
        } catch {
          this.state.turnPhase = 'draw';
          const idx = this.state.playerOrder.indexOf(currentId);
          this.state.currentTurnUserId = this.state.playerOrder[(idx + 1) % this.state.playerOrder.length];
        }
      }
    }

    await this.saveState();
    this.broadcastState();

    // Schedule next turn timer if still playing
    if (this.state.phase === 'playing') {
      this.scheduleTurnTimer();
    }

    // Handle scoring
    if (this.state.phase === 'scoring') {
      await this.handleScoring();
    }
  }

  private async handleScoring(): Promise<void> {
    if (!this.state) return;
    const code = this.state.roomCode;
    await markEnded(this.ctx.blockConcurrencyWith(async () => {}), code).catch(() => {});
    // Registry update via external call
    try {
      const env = this.env;
      await markEnded(env.KABOO_DB, code);
    } catch {
      // Best-effort
    }
  }

  private async saveState(): Promise<void> {
    if (!this.state) return;
    await this.ctx.storage.put('gameState', JSON.stringify(this.state));
  }

  private async loadState(): Promise<void> {
    const raw = await this.ctx.storage.get<string>('gameState');
    if (raw) {
      this.state = JSON.parse(raw);
    }
  }
}
