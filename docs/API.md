# Kaboo API Reference

Base URL: `https://kaboo-api.warid.web.id`

## Authentication

All endpoints (except `/health` and `/auth/register`) require a valid session cookie (`kaboo=...`).

### POST /auth/register
Register a new account.

**Request:** `{ email: string, password: string }`
**Response:** `{ userId: string }` (also sets session cookie)
**Side effect:** Calls `POST /auth/session` internally to log in immediately.

### POST /auth/session
Log in (create session).

**Request:** `{ email: string, password: string }`
**Response:** 204 No Content (sets `kaboo` HttpOnly cookie)
**Side effect:** Kicks any previous session for this user.

### DELETE /auth/session
Log out (destroy session).

**Response:** 204 No Content (clears cookie)

### GET /auth/me
Get current user.

**Response:** `{ userId: string, email: string }` or 401.

---

## Lobby

### POST /rooms
Create a new room (host).

**Response:** `{ code: string, host: string }`
**Limits:** Max 3 concurrent rooms. Returns 409 if at capacity.

### GET /rooms
List active rooms.

**Response:** `{ rooms: [{ code, host, playerCount, players, status }] }`

### POST /rooms/join
Join a room by code.

**Request:** `{ code: string }`
**Response:** `{ code, players, status }`

### POST /rooms/:code/leave
Leave a room.

### POST /rooms/:code/ready
Toggle ready status.

### POST /rooms/:code/start
Start the game (host only).

### POST /rooms/:code/kick
Kick a player (host only).

**Request:** `{ targetUserId: string }`

---

## Game (via DO forwarding)

All requests to `/:code/:action` are forwarded to the GameRoom Durable Object.

### WebSocket: /:code/ws?userId=...
Upgrade to WebSocket for real-time game state.

**Messages sent:** JSON `WSMessage` (see `kabooSocket.ts` types)
**Messages received:** `{ t: 'state', state: GameState }` or `{ t: 'error', message: string }`
**Close codes:** `4001` = kicked

---

## Health

### GET /health
**Response:** `{ ok: true }`
