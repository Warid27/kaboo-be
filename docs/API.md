# Kaboo API Reference

Base URL: `https://kaboo-api.warid.web.id` (prod) — local: `http://localhost:8787`.
All JSON. Session cookie: `kaboo=...` (HttpOnly, Secure, SameSite=Lax, 30d).

## Authentication

All endpoints except `/health`, `POST /auth/register`, `POST /auth/session` require the session cookie.

### POST /auth/register

**Request:** `{ email, password, username? }`
**Response 201:** `{ user: { id, email } }` + `Set-Cookie`. Password rule: min 6 chars (client may require longer).

### POST /auth/session

**Request:** `{ email, password }`
**Response 200:** `{ user: { id, email } }` + `Set-Cookie`. Not 204 — FE `request()` reads the JSON body; 204 has no body.
**Side effect:** deletes previous sessions for the user (single active session).

### DELETE /auth/session

**Response:** 204 No Content (clears cookie).

### GET /auth/me

**Response:** `{ user: { id, email }, profile: { games_played, wins, best_score } }` or 401.

### GET /profile

**Response:** `{ profile: { id, username, avatarUrl, createdAt }, stats: { gamesPlayed, totalScore, lastPlayedAt }, history: [] }`.
`history` and `lastPlayedAt` are stubs (`[]` / `null`) — no game-history table exists. See DEPLOYMENT.md.

### PATCH /profile

**Request:** `{ username? / displayName?, avatarUrl? (http(s) URL or null) }`
**Response 200:** same shape as GET /profile (updated profile object, not 204 — FE reads the body).

---

## Lobby

### POST /rooms

**Request:** `{ settings? }`
**Response 201:** `{ room: { code, host, players, ready, status, settings } }`. 409 `CAP_REACHED` at 3 concurrent rooms.

### GET /rooms

**Response:** `{ rooms: [{ code, host, players, ready, status, settings }] }` (lobby + playing only).

### POST /rooms/join

**Request:** `{ code }`
**Response:** `{ room: { code, host, players, ready, status, settings } }`

### POST /rooms/:code/leave → 204

### POST /rooms/:code/ready → `{ ok, isReady, ready }`

### POST /rooms/:code/start → `{ ok: true }` (host only, all non-host ready, ≥2 players)

### POST /rooms/:code/kick (host only)

**Request:** `{ targetId }` (not `targetUserId`)
**Response:** `{ ok: true, players, status }`

---

## Game (via DO forwarding)

Only two actions pass the Worker proxy: `ws` and `state`. Both require auth + room membership.

### WebSocket: `/:CODE/ws`

Identity from session cookie only — **never** `?userId=` (ignored/stripped if present).
Close `4001` = kicked, `4000` = left. Server messages: `{ t: 'state', state }`, `{ t: 'error', message }`, `{ t: 'pong' }`, `{ t: 'kicked', reason }`, `{ t: 'peek-result', playerId, cardIndex, card }`.

`peek-result` is sent **only to the player who resolved a peek effect** (`peek-own` for 7/8, `spy-opponent` for 9/10). `card` is the real card (`faceUp: true`); the broadcast `state` keeps that card masked. `playerId` + `cardIndex` say whose card it is. Clients should show it briefly; it is not repeated on reconnect.
Unknown `t` values may be added later — clients should ignore them.
On upgrade (reconnect) the server immediately sends a current `{ t: 'state', state }` snapshot — clients must handle it.

Turn actions (`draw-*`, `discard`, `swap`, `call-kaboo`, effects) are rejected with an `error` frame outside the `playing` phase; `snap` too.

Timers (turn length = `settings.turnTimer` seconds, default 30):
- Initial look ends after `max(60s, 2 × turnTimer)`; anyone not ready is marked ready and play starts.
- Each new turn gets a full timer. When it runs out the server auto-passes: draws from the deck and discards it **without** its effect (or discards a held card / returns a card taken from the discard pile).
- A pending card effect gets one extra turn-length to resolve, then it is skipped and the turn ends.
- Timers pause while no player has a socket open, and resume when someone reconnects.

Game actions via WS only (not REST): `initial-peek {cardIndex}`, `ready`, `draw-deck`, `draw-discard`, `discard`, `swap {cardIndex}`, `call-kaboo`, `snap {cardIndex}`, `peek-own {cardIndex}`, `spy-opponent {targetPlayerId, cardIndex}`, `swap-any {card1, card2}`, `ping` → `pong`.

### GET `/:CODE/state`

**Response:** `{ state: GameState | null }` — sanitized per viewer (deck masked, face-down cards masked, others' `initialPeeked`/`private` stripped).
403 `NOT_IN_ROOM` for non-members. 404 if room unknown.

## CORS / Origins

`ALLOWED_ORIGINS` Worker var (comma-separated, non-secret). Defaults: `https://kaboo.warid.web.id,http://localhost:3000,http://localhost:8787`. No wildcard. Credentialed (`credentials: true`). WS handshake uses the same Origin check.
Local FE: `NEXT_PUBLIC_API_URL=http://localhost:8787` — FE must map `http(s)` → `ws(s)` for sockets (FE-side fix, see DEPLOYMENT.md).

## Health

### GET /health
**Response:** `{ ok: true }`
