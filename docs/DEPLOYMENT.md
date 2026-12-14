# Deployment Guide

## Prerequisites

- Cloudflare account with Workers, D1, Durable Objects, and Pages enabled
- GitHub repository secrets:
  - `CLOUDFLARE_API_TOKEN` — API token with Workers/D1/Pages permissions
  - `CLOUDFLARE_ACCOUNT_ID` — Cloudflare account ID

## DNS Configuration

### Backend (kaboo-api.warid.web.id)

1. In Cloudflare dashboard, go to DNS for `warid.web.id`
2. Add CNAME record:
   - Name: `kaboo-api`
   - Target: `kaboo-api.<your-subdomain>.workers.dev`
   - Proxy status: Proxied
3. In Workers & Pages, add custom domain `kaboo-api.warid.web.id` to the `kaboo-api` worker

### Frontend (kaboo.warid.web.id)

1. In Cloudflare dashboard, go to DNS for `warid.web.id`
2. Add CNAME record:
   - Name: `kaboo`
   - Target: `<project-name>.pages.dev`
   - Proxy status: Proxied
3. In Pages, add custom domain `kaboo.warid.web.id` to the project

## First-Time Setup

### D1 provisioning — EXACT steps (do NOT invent an ID)

`wrangler.toml` now holds the real `database_id` of the production `kaboo-db`.
Only repeat these steps when provisioning a new environment.

```bash
# 1. Create the database (authenticated: `wrangler login` first)
wrangler d1 create kaboo-db
# → output contains: database_id = "<uuid>"

# 2. Paste that UUID into wrangler.toml ([[d1_databases]] database_id)

# 3. Apply migrations remotely (ONE TIME, or via deploy workflow)
wrangler d1 migrations apply kaboo-db --remote
# Local-only check instead: wrangler d1 migrations apply kaboo-db --local

# 4. Verify
wrangler d1 list
wrangler d1 info kaboo-db   # shows database_id
```

Local dev needs no provisioning: `wrangler dev` creates local D1 + applies
`migrations/*.sql` automatically. Wire tests wipe + recreate local D1 per run.

### Create Durable Object Migration

The `wrangler.toml` already includes the DO migration tag `v1` with `GameRoom` class.

## Deployment

All deployments happen via GitHub Actions on push to `main`:

- **Backend** (`kaboo-be/.github/workflows/deploy.yml`): `verify` (typecheck + unit + wire, `--frozen-lockfile`) → `deploy` (re-runs verify) → D1 migrate → wrangler deploy
- **Frontend** (`kaboo-fe/.github/workflows/deploy.yml`): test → next build → pages deploy

Deploy is gated: neither the `verify` job nor the `deploy` job runs migrations
before all checks pass. No remote migration is run from local work.

## Environment Variables

### Frontend (.env)

```
NEXT_PUBLIC_API_URL=https://kaboo-api.warid.web.id
NEXT_PUBLIC_IS_ONLINE=true
```

Local:
```
NEXT_PUBLIC_API_URL=http://localhost:8787
NEXT_PUBLIC_IS_ONLINE=true
```

**FE socket fix required (kaboo-fe src/services/kabooSocket.ts):** `NEXT_PUBLIC_API_URL`
is `http://`, but `new WebSocket(url)` requires `ws:`/`wss:`. FE must rewrite
`http→ws`, `https→wss` before constructing the socket. Backend now sends a
state snapshot on WS upgrade; FE should treat it as the reconnect re-sync
(no separate `GET /:code/state` fetch needed, though it is available).

### Backend (wrangler.toml [vars])

```
// Non-secret; comma-separated; no wildcard. Override per env in dashboard.
ALLOWED_ORIGINS = "https://kaboo.warid.web.id,http://localhost:3000,http://localhost:8787"
ENVIRONMENT = "production"
```

No secrets live in `wrangler.toml`. Cookie `Secure` flag: browsers treat
`localhost` as a secure context, so `Secure` cookies work in local dev over
`http://localhost`. Production must be HTTPS (custom domain above).

## Rollback

To rollback a Worker deploy, use the Cloudflare dashboard version history or:

```bash
wrangler rollback <version-id>
```

For Pages, use the deploy history in the dashboard to promote a previous deployment.

## Remaining scope (not implemented — do not claim done)

1. **Email:** `src/auth/email.ts` is a log-only stub. No provider (Resend/Postmark/etc.) is
   integrated; signup/login security emails are NOT delivered. To ship: pick a
   provider, add its key as a Worker secret, call its API best-effort, keep the
   never-blocks-auth contract.
2. **Profile stats/history:** `GET/PATCH /profile` returns `history: []` and
   `lastPlayedAt: null`; `games_played/wins/best_score` are never updated by game
   code (scoring only touches in-memory DO state + `markEnded`). To ship: add a
   `game_history` table + update `profiles` from `handleScoring()`.
3. **Remotion-style bloat — N/A:** no Remotion in this repo; nothing to remove.
   **Online effect UI (FE):** the FE must handle `peek-result` frames and send
   `swap-any` for J/Q/K; the K "full vision" two-step (look, then decide) is not
   in the protocol yet — K currently swaps like J.
4. **FE dead calls:** `kaboo-fe/src/store/slices/lobbyActions.ts` calls
   `gameApi.updateSettings/endGame/getGameState/toggleReady/startGame`, which do
   not exist in `gameApi.ts` (that file was deleted in the uncommitted working
   tree). Only `onlineStore.ts` is wired. FE must delete or rewrite that slice.
5. **FE register double-login:** `gameApi.register()` calls `POST /auth/session`
   again after register already set a cookie. Harmless (single-session rule
   kicks the first) but wasteful; FE should drop the second call.
6. **Rate limiter:** in-memory per-isolate (`Map` in `security.ts`); limits are
   not global across isolates. Move to a DO/WAF for strict enforcement.
7. **D1 placeholder:** resolved — `wrangler.toml` holds the real `database_id`.
8. **Host-from-order:** broadcasts/DO state do not carry authoritative host;
   FE derives `isHost` from `playerOrder[0]` (shuffled) — display-only mismatch
   with registry `host_id`. Fix: include host id in sanitized state or trust
   `GET /rooms` host field.
