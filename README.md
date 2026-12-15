# Kaboo API

Backend for [Kaboo](https://kaboo.warid.web.id), a card game of memory and strategy. It handles accounts, the online lobby and real-time game rooms. The frontend lives in [Warid27/kaboo-fe](https://github.com/Warid27/kaboo-fe).

- **Play:** https://kaboo.warid.web.id
- **API:** https://kaboo-api.warid.web.id (try [`/health`](https://kaboo-api.warid.web.id/health))

![Kaboo table with face-down cards around the player and three bots](docs/img/kaboo.webp)

## What it does

- **Accounts:** register and sign in with email and password. Passwords are hashed with PBKDF2 through Web Crypto, and sessions use an HttpOnly cookie. Signing in again ends the older session.
- **Profiles:** username, avatar and basic stats.
- **Lobby:** create, list, join and leave rooms, toggle ready, and let the host start the game or kick a player. Up to 3 rooms run at the same time.
- **Game rooms:** each room is a Durable Object that holds the game state and talks to players over a WebSocket. Every player gets a copy of the state with the deck and other players' hidden cards masked.

The full endpoint list is in [docs/API.md](docs/API.md).

## Tech stack

| Part | Tool |
|---|---|
| Runtime | Cloudflare Workers |
| Framework | [Hono](https://hono.dev) |
| Game rooms | Durable Objects (SQLite-backed) + WebSocket |
| Database | Cloudflare D1 (users, sessions, profiles, room registry) |
| Language | TypeScript |
| Tests | Vitest with `@cloudflare/vitest-pool-workers`, plus wire tests against `wrangler dev` |
| Package manager | Bun |

## Run it locally

You need [Bun](https://bun.sh) and a Cloudflare account for Wrangler.

```bash
git clone https://github.com/Warid27/kaboo-be.git
cd kaboo-be
bun install
bunx wrangler d1 migrations apply kaboo-db --local
bun run dev
```

The API runs on http://localhost:8787. Point the frontend at it with `NEXT_PUBLIC_API_URL=http://localhost:8787`.

## Scripts

| Command | What it does |
|---|---|
| `bun run dev` | Start the Worker locally with `wrangler dev`. |
| `bun run test` | Run unit and integration tests inside the Workers runtime. |
| `bun run test:wire` | Run end-to-end tests over real HTTP and WebSocket against a local Worker. |
| `bun run typecheck` | Type-check with `tsc --noEmit`. |
| `bun run deploy` | Deploy with `wrangler deploy`. |

## Project layout

```
src/
  index.ts          Hono app, CORS, routing to game rooms
  routes/           auth and lobby endpoints
  auth/             password hashing, sessions, security email stub (log only)
  middleware/       session cookie and CORS/origin checks
  game/GameRoom.ts  Durable Object for one game room
  game/_shared/     game rules shared with the frontend
  db/registry.ts    room registry in D1
migrations/         D1 schema
test/wire/          end-to-end tests
docs/               API reference, deployment guide, smoke test checklist
```

## Deployment

Every push to `main` runs the tests in GitHub Actions, applies D1 migrations and deploys the Worker to `kaboo-api.warid.web.id`. The workflow needs the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for first-time setup and [docs/SMOKE-TEST.md](docs/SMOKE-TEST.md) for the checks to run after a deploy.
