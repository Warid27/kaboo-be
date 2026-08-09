import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRouter } from './routes/auth';
import { roomRouter } from './routes/rooms';

export { GameRoom } from './game/GameRoom';

export type Env = {
  KABOO_DB: D1Database;
  GAME_ROOM: DurableObjectNamespace;
};

const app = new Hono<{ Bindings: Env }>();

app.use('/*', cors({
  origin: ['https://kaboo.warid.web.id', 'http://localhost:3000', 'http://localhost:8787'],
  credentials: true,
}));

app.get('/health', (c) => c.json({ ok: true }));

app.route('/', authRouter);
app.route('/', roomRouter);

app.all('/:code/:action', async (c) => {
  const code = c.req.param('code');
  const action = c.req.param('action');
  const id = c.env.GAME_ROOM.idFromName(code);
  const stub = c.env.GAME_ROOM.get(id);
  const url = new URL(c.req.url);
  url.pathname = `/${action}`;
  return stub.fetch(new Request(url.toString(), c.req.raw));
});

export default app;
