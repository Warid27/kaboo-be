import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../index';
import type { GameState, GameAction, GameSettings } from './_shared/types';
import { initializeGame, processMove, sanitizeState, forfeitTurn } from './_shared/game-rules';
import { markEnded, touchRoom } from '../db/registry';

interface WSMessage {
  t: string;
  [key: string]: unknown;
}

const DEFAULT_TURN_TIMER_SECONDS = 30;
/** Time everyone gets to peek at their 2 cards before play starts anyway. */
const MIN_INITIAL_LOOK_MS = 60_000;
/** Registry last_active_at is refreshed at most this often per room. */
const TOUCH_INTERVAL_MS = 60_000;
/** Storage key: the current turn already got its one effect-resolution extension. */
const EFFECT_GRACE_KEY = 'effectGrace';

function intField(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function turnTimerMs(state: GameState | null): number {
  const parsed = parseInt(state?.settings?.turnTimer ?? '', 10);
  const seconds = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TURN_TIMER_SECONDS;
  return seconds * 1000;
}

export class GameRoom extends DurableObject<Env> {
  private state: GameState | null = null;
  private lastTouchAt = 0;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      return this.handleWebSocketUpgrade(request);
    }

    if (url.pathname === '/state' && request.method === 'GET') {
      const userId = url.searchParams.get('userId');
      if (!userId) return new Response('Missing userId', { status: 400 });
      if (!this.state) await this.loadState();
      // Privacy: non-players get forbidden, never a sanitized view.
      if (this.state && !this.state.players[userId]) {
        return Response.json({ error: 'NOT_IN_ROOM', message: 'Not in this room' }, { status: 403 });
      }
      const safe = this.state ? sanitizeState(this.state, userId) : null;
      return Response.json({ state: safe });
    }

    // Internal lifecycle API — only reachable via the Worker (service bindings
    // are not publicly routable), and the Worker authenticates every caller.
    if (url.pathname === '/initialize' && request.method === 'POST') {
      const body = await request.json<{ playerIds?: unknown; roomCode?: unknown; settings?: unknown }>();
      if (
        !Array.isArray(body.playerIds) ||
        body.playerIds.length < 2 ||
        body.playerIds.some((p) => typeof p !== 'string') ||
        typeof body.roomCode !== 'string'
      ) {
        return Response.json({ error: 'VALIDATION' }, { status: 400 });
      }
      await this.initializeGame(body.playerIds as string[], body.roomCode, body.settings as GameSettings);
      return Response.json({ ok: true });
    }

    if (url.pathname === '/kick' && request.method === 'POST') {
      const body = await request.json<{ targetId?: unknown; closeCode?: unknown }>();
      if (typeof body.targetId !== 'string') {
        return Response.json({ error: 'VALIDATION' }, { status: 400 });
      }
      const closeCode = body.closeCode === 4000 ? 4000 : 4001;
      const reason = closeCode === 4001 ? 'Kicked' : 'Left';
      // Explicit protocol-level notice first — some runtimes defer or drop
      // server-initiated close frames, so clients must not rely on them.
      for (const ws of this.ctx.getWebSockets(body.targetId)) {
        try {
          ws.send(JSON.stringify({ t: 'kicked', reason }));
        } catch {}
        try {
          ws.close(closeCode, reason);
        } catch {}
      }
      if (this.state) {
        await this.kickPlayer(body.targetId, closeCode);
      }
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const userId = url.searchParams.get('userId');
    if (!userId) {
      return new Response('Missing userId', { status: 400 });
    }

    // Privacy: WS upgrades for non-players are refused. Lobby sockets
    // (game not yet initialized) are allowed — presence has no game data.
    if (!this.state) await this.loadState();
    if (this.state && !this.state.players[userId]) {
      return new Response('Not in room', { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    this.ctx.acceptWebSocket(server, [userId]);

    // Re-establish presence + push current state so reconnecting clients
    // re-sync without waiting for the next action. Only the reconnecting
    // socket gets the snapshot; the broadcastState() below updates others
    // about presence (and re-sending state to everyone is harmless).
    if (this.state && this.state.players[userId]) {
      this.state.players[userId].isConnected = true;
      await this.saveState();
      // The turn timer pauses while nobody is connected (see alarm()).
      // Resume it when a player comes back.
      if (this.state.phase === 'playing' && (await this.ctx.storage.getAlarm()) === null) {
        await this.resetTurnTimer();
      }
      try {
        server.send(JSON.stringify({ t: 'state', state: sanitizeState(this.state, userId) }));
      } catch {}
      this.broadcastState();
    }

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

    // Heartbeat — respond with pong so clients can detect liveness without
    // tripping action validation.
    if (msg.t === 'ping') {
      ws.send(JSON.stringify({ t: 'pong' }));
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
    const tags = this.ctx.getTags(ws);
    const userId = tags[0];
    if (!userId) return;

    // Only mark disconnected when no other socket for this user remains
    // (handles reconnect races / multiple tabs).
    const remaining = this.ctx.getWebSockets(userId).filter((s) => s !== ws);
    if (remaining.length > 0) return;

    if (!this.state) await this.loadState();
    if (this.state?.players[userId]?.isConnected) {
      this.state.players[userId].isConnected = false;
      await this.saveState();
      this.broadcastState();
    }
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

    const prevPhase = this.state.phase;
    const prevTurn = this.state.currentTurnUserId;

    // Process the move
    const result = processMove(this.state, action, userId);
    this.state = result.state;

    // Persist + broadcast
    await this.saveState();
    this.broadcastState();

    // Peek effects reveal a card to the acting player only. The card stays
    // masked in the broadcast state, so send it privately to that player.
    if (result.result && (action.type === 'PEEK_OWN' || action.type === 'SPY_OPPONENT')) {
      this.sendTo(userId, {
        t: 'peek-result',
        playerId: action.type === 'PEEK_OWN' ? userId : action.targetPlayerId,
        cardIndex: action.cardIndex,
        card: { ...(result.result as object), faceUp: true },
      });
    }

    // Turn timer: a new turn (or the start of play) gets a full timer; a
    // move inside the same turn never extends the deadline.
    if (this.state.phase === 'playing' && this.state.currentTurnUserId) {
      if (prevPhase !== 'playing' || prevTurn !== this.state.currentTurnUserId) {
        await this.resetTurnTimer();
      } else {
        await this.scheduleTurnTimer();
      }
    }

    await this.touchRegistry();

    // Handle scoring phase — update registry
    if (this.state.phase === 'scoring') {
      await this.handleScoring();
    }
  }

  private parseAction(msg: WSMessage): GameAction | null {
    switch (msg.t) {
      case 'initial-peek': {
        const cardIndex = intField(msg.cardIndex);
        return cardIndex === undefined ? null : { type: 'INITIAL_PEEK', cardIndex };
      }
      case 'ready':
        return { type: 'READY_TO_PLAY' };
      case 'draw-deck':
        return { type: 'DRAW_FROM_DECK' };
      case 'draw-discard':
        return { type: 'DRAW_FROM_DISCARD' };
      case 'discard':
        return { type: 'DISCARD_DRAWN' };
      case 'swap': {
        const cardIndex = intField(msg.cardIndex ?? msg.ownCardIndex);
        return cardIndex === undefined ? null : { type: 'SWAP_WITH_OWN', cardIndex };
      }
      case 'call-kaboo':
        return { type: 'CALL_KABOO' };
      case 'snap': {
        const cardIndex = intField(msg.cardIndex);
        return cardIndex === undefined ? null : { type: 'SNAP', cardIndex };
      }
      case 'peek-own': {
        const cardIndex = intField(msg.cardIndex);
        return cardIndex === undefined ? null : { type: 'PEEK_OWN', cardIndex };
      }
      case 'spy-opponent': {
        const cardIndex = intField(msg.cardIndex);
        if (cardIndex === undefined || typeof msg.targetPlayerId !== 'string') return null;
        return { type: 'SPY_OPPONENT', targetPlayerId: msg.targetPlayerId, cardIndex };
      }
      case 'swap-any': {
        const c1 = msg.card1 as { playerId?: unknown; cardIndex?: unknown } | undefined;
        const c2 = msg.card2 as { playerId?: unknown; cardIndex?: unknown } | undefined;
        if (!c1 || !c2) return null;
        const i1 = intField(c1.cardIndex);
        const i2 = intField(c2.cardIndex);
        if (i1 === undefined || i2 === undefined || typeof c1.playerId !== 'string' || typeof c2.playerId !== 'string') {
          return null;
        }
        return { type: 'SWAP_ANY', card1: { playerId: c1.playerId, cardIndex: i1 }, card2: { playerId: c2.playerId, cardIndex: i2 } };
      }
      default:
        return null;
    }
  }

  // --- Lifecycle API (called from Worker routes via internal fetch) ---

  async initializeGame(playerIds: string[], roomCode: string, settings: GameSettings): Promise<void> {
    this.state = initializeGame(playerIds, roomCode, settings);
    // Fresh game — clear any stale alarm/grace from a previous round, then
    // give everyone a deadline for the initial look so one idle player
    // cannot hold the whole table in initial_look forever.
    await this.ctx.storage.deleteAlarm().catch(() => {});
    await this.ctx.storage.delete(EFFECT_GRACE_KEY).catch(() => false);
    await this.saveState();
    await this.ctx.storage.setAlarm(Date.now() + Math.max(MIN_INITIAL_LOOK_MS, 2 * turnTimerMs(this.state)));
  }

  async kickPlayer(targetId: string, closeCode: 4000 | 4001 = 4001): Promise<void> {
    if (!this.state) return;

    const wasActive = this.state.currentTurnUserId === targetId;
    const activeIdx = wasActive ? this.state.playerOrder.indexOf(targetId) : -1;

    // A player who leaves mid-turn must not hand their held card or a
    // pending effect to the next player. Put the card on the discard pile.
    if (wasActive && this.state.phase === 'playing') {
      if (this.state.drawnCard) {
        const card = this.state.drawnCard;
        card.faceUp = true;
        delete card.source;
        this.state.discardPile.push(card);
        this.state.drawnCard = null;
      }
      this.state.pendingEffect = null;
      this.state.turnPhase = 'draw';
    }

    // Remove from playerOrder
    this.state.playerOrder = this.state.playerOrder.filter((id) => id !== targetId);
    delete this.state.players[targetId];

    // If it was their turn, advance to the next *remaining* player
    if (wasActive && this.state.playerOrder.length > 0) {
      const nextIdx = activeIdx >= 0 ? activeIdx % this.state.playerOrder.length : 0;
      this.state.currentTurnUserId = this.state.playerOrder[nextIdx];
    } else if (this.state.playerOrder.length === 0) {
      this.state.currentTurnUserId = null;
    }

    // If everyone still in the game is ready, the initial look is over.
    if (
      this.state.phase === 'initial_look' &&
      this.state.playerOrder.length > 0 &&
      this.state.playerOrder.every((pid) => this.state!.players[pid]?.isReady)
    ) {
      this.state.phase = 'playing';
      this.state.turnPhase = 'draw';
      this.state.lastAction = 'All players ready! Game started.';
    }

    await this.saveState();
    this.broadcastState();

    if (this.state.phase === 'playing' && this.state.currentTurnUserId && (wasActive || !(await this.ctx.storage.getAlarm()))) {
      await this.resetTurnTimer();
    }

    // Notify + disconnect the removed player's WebSocket(s)
    const reason = closeCode === 4001 ? 'Kicked' : 'Left';
    for (const ws of this.ctx.getWebSockets(targetId)) {
      try {
        ws.send(JSON.stringify({ t: 'kicked', reason }));
      } catch {}
      try {
        ws.close(closeCode, reason);
      } catch {}
    }
  }

  async cleanup(): Promise<void> {
    this.state = null;
    await this.ctx.storage.deleteAlarm().catch(() => {});
    await this.ctx.storage.deleteAll().catch(() => {});
    this.ctx.abort();
  }

  // --- Internal ---

  private sendTo(userId: string, message: Record<string, unknown>): void {
    const payload = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets(userId)) {
      try {
        ws.send(payload);
      } catch {}
    }
  }

  /** Keep the registry row fresh so live games are never swept as stale. */
  private async touchRegistry(): Promise<void> {
    if (!this.state) return;
    const now = Date.now();
    if (now - this.lastTouchAt < TOUCH_INTERVAL_MS) return;
    this.lastTouchAt = now;
    try {
      await touchRoom(this.env.KABOO_DB, this.state.roomCode);
    } catch {
      // Best-effort.
    }
  }

  private broadcastState(): void {
    if (!this.state) return;
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const tags = this.ctx.getTags(ws);
      const userId = tags[0];
      if (!userId) continue;
      try {
        const safe = sanitizeState(this.state, userId);
        ws.send(JSON.stringify({ t: 'state', state: safe }));
      } catch {
        // Dead socket — skip so one bad connection cannot desync the rest.
      }
    }
  }

  /**
   * Schedule (or pull earlier) the turn deadline. Guards against double-alarm:
   * never pushes an existing, earlier alarm further out.
   */
  private async scheduleTurnTimer(): Promise<void> {
    const target = Date.now() + turnTimerMs(this.state);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  /** Start a fresh, full turn deadline (new turn or start of play). */
  private async resetTurnTimer(): Promise<void> {
    await this.ctx.storage.delete(EFFECT_GRACE_KEY);
    await this.ctx.storage.setAlarm(Date.now() + turnTimerMs(this.state));
  }

  async alarm(): Promise<void> {
    if (!this.state) {
      await this.loadState();
    }
    if (!this.state) return;

    // Nobody connected: pause instead of auto-playing an empty table
    // forever. The timer resumes when a player reconnects.
    if (this.ctx.getWebSockets().length === 0) return;

    const currentId = this.state.currentTurnUserId;

    if (this.state.phase === 'initial_look') {
      // Initial-look deadline: start play with whoever has not pressed ready.
      for (const pid of this.state.playerOrder) {
        if (this.state.players[pid]) this.state.players[pid].isReady = true;
      }
      this.state.phase = 'playing';
      this.state.turnPhase = 'draw';
      this.state.lastAction = 'All players ready! Game started.';
    } else if (this.state.phase === 'playing' && currentId) {
      if (this.state.pendingEffect || this.state.turnPhase === 'effect') {
        // A card effect is awaiting resolution. Give the player one extra
        // turn-length to resolve it, then skip the effect so the game
        // cannot stall forever on an idle or disconnected player.
        const graced = await this.ctx.storage.get<boolean>(EFFECT_GRACE_KEY);
        if (!graced) {
          await this.ctx.storage.put(EFFECT_GRACE_KEY, true);
          await this.ctx.storage.setAlarm(Date.now() + turnTimerMs(this.state));
          return;
        }
        forfeitTurn(this.state);
      } else if (this.state.turnPhase === 'draw') {
        // Auto-pass: draw from the deck and discard it without its effect.
        // An empty deck ends the round inside drawFromDeck.
        try {
          processMove(this.state, { type: 'DRAW_FROM_DECK' }, currentId);
          if (this.state.drawnCard) forfeitTurn(this.state);
        } catch {
          forfeitTurn(this.state);
        }
      } else {
        // Holding a drawn card: discard it (no effect) and end the turn.
        forfeitTurn(this.state);
      }
    } else {
      // Terminal/other phase — stale alarm is a no-op.
      return;
    }

    await this.saveState();
    this.broadcastState();

    // New turn (or start of play) gets a full timer.
    if (this.state.phase === 'playing') {
      await this.resetTurnTimer();
    }

    await this.touchRegistry();

    // Handle scoring
    if ((this.state.phase as GameState['phase']) === 'scoring') {
      await this.handleScoring();
    }
  }

  private async handleScoring(): Promise<void> {
    if (!this.state || this.state.phase !== 'scoring') return;
    const code = this.state.roomCode;
    try {
      await markEnded(this.env.KABOO_DB, code);
    } catch {
      // Best-effort registry sync; DO state remains source of truth for play.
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
