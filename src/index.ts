import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRouter } from './routes/auth';
import { roomRouter } from './routes/rooms';
import { sessionMiddleware } from './middleware/session';
import { originCheckFor, parseAllowedOrigins } from './middleware/security';
import { getRoom } from './db/registry';

export { GameRoom } from './game/GameRoom';

export type Env = {
  KABOO_DB: D1Database;
  GAME_ROOM: DurableObjectNamespace;
  /** Comma-separated allow-list, e.g. "https://kaboo.warid.web.id,http://localhost:3000". Non-secret. */
  ALLOWED_ORIGINS?: string;
};

const app = new Hono<{ Bindings: Env }>();

app.use('/*', async (c, next) => {
  const allowed = parseAllowedOrigins(c.env?.ALLOWED_ORIGINS);
  const corsFn = cors({ origin: allowed, credentials: true });
  return corsFn(c, next);
});

app.use('/*', async (c, next) => {
  const allowed = new Set(parseAllowedOrigins(c.env?.ALLOWED_ORIGINS));
  const isUpgrade = c.req.header('Upgrade')?.toLowerCase() === 'websocket';
  const denied = originCheckFor(c.req.method, c.req.header('Origin'), allowed, isUpgrade);
  if (denied) return denied;
  await next();
});

// Malformed JSON bodies are a client error (400), not a server crash (500).
app.onError((err, c) => {
  if (err instanceof SyntaxError) {
    return c.json({ error: 'VALIDATION', message: 'Invalid JSON body' }, 400);
  }
  console.error('Unhandled error:', err);
  return c.json({ error: 'INTERNAL', message: 'Internal server error' }, 500);
});

app.get('/health', (c) => c.json({ ok: true }));

app.route('/', authRouter);
app.route('/', roomRouter);

// Durable Object proxy — authenticated + room-member only.
// Only `ws` and `state` actions are exposed here; every other game
// operation goes through /rooms/* which enforces host/membership rules.
// Identity always comes from the session cookie; any client-supplied
// userId is stripped so it cannot be spoofed.
app.all('/:code/:action', sessionMiddleware, async (c) => {
  const { code: rawCode, action } = c.req.param();
  const code = (rawCode ?? '').toUpperCase();
  if (action !== 'ws' && action !== 'state') {
    return c.json({ error: 'NOT_FOUND', message: 'Unknown action' }, 404);
  }
  if (!/^[A-Z2-9]{6}$/.test(code)) {
    return c.json({ error: 'VALIDATION', message: 'Invalid room code' }, 400);
  }

  const userId = c.get('userId');
  // Membership gate: only room members may open WS or read state.
  // (Registry is the source of lobby membership; the DO independently
  // re-checks in-game membership before serving state/actions.)
  const room = await getRoom(c.env.KABOO_DB, code);
  if (!room) {
    return c.json({ error: 'NOT_FOUND', message: 'Room not found' }, 404);
  }
  const players = JSON.parse(room.players_json ?? '[]') as string[];
  if (!players.includes(userId)) {
    return c.json({ error: 'NOT_IN_ROOM', message: 'Not in this room' }, 403);
  }
  if (room.status === 'ended') {
    return c.json({ error: 'ENDED', message: 'Room has ended' }, 403);
  }
  const id = c.env.GAME_ROOM.idFromName(code);
  const stub = c.env.GAME_ROOM.get(id);
  const url = new URL(c.req.url);
  url.pathname = `/${action}`;
  url.searchParams.delete('userId');
  url.searchParams.set('userId', userId);
  return stub.fetch(new Request(url.toString(), c.req.raw));
});

export default app;
