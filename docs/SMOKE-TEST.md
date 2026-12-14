# Production Smoke Test Checklist

Run through this checklist after deploying to production.

## Infrastructure
- [ ] Worker reachable: `GET https://kaboo-api.warid.web.id/health` returns `{ ok: true }`
- [ ] FE reachable: `GET https://kaboo.warid.web.id` returns the app shell
- [ ] HTTPS valid on both domains (no cert warnings)

## Auth Flow
- [ ] Register: POST `/auth/register` with new email → 201 `{ user: { id, email } }`, sets cookie
- [ ] Login: POST `/auth/session` → 200 `{ user }`, cookie set
- [ ] /auth/me returns user with valid cookie
- [ ] /auth/me returns 401 with no/invalid cookie
- [ ] Second login kicks old session (old cookie rejected)

## Lobby
- [ ] Create room: POST `/rooms` → returns code + host
- [ ] Room cap: 4th concurrent room → 409
- [ ] List rooms: GET `/rooms` → returns up to 3 rooms
- [ ] Join room: POST `/rooms/join` with code → success
- [ ] Leave room: POST `/rooms/:code/leave` → success
- [ ] Ready toggle: POST `/rooms/:code/ready` → success
- [ ] Start game (host only): POST `/rooms/:code/start` → success
- [ ] Kick player (host only): POST `/rooms/:code/kick` → kicked player's WS closes with 4001

## WebSocket
- [ ] Two clients connect to same room → both receive state frames
- [ ] Send play-move → both clients receive updated state
- [ ] Invalid action → error message frame, no state change
- [ ] Disconnect/reconnect → state re-sent on rejoin
- [ ] Heartbeat keeps connection alive past 60s idle

## Game Lifecycle
- [ ] Full game: create → join → ready → start → play turns → end
- [ ] Turn timer alarm fires → auto-pass (draw + discard, no effect); next player gets a full timer
- [ ] Peek effect (7/8/9/10) → only the acting player receives `peek-result`
- [ ] Room cleanup after game ends (alarm deletes storage)

## Offline Mode
- [ ] Single-player offline still works (no regression)
- [ ] Bot play completes a full game

## PWA
- [ ] Service worker registers in production build
- [ ] App installable (beforeinstallprompt fires)
- [ ] Offline: cached shell loads (navigation fallback to /single)

## Error Handling
- [ ] 401 → redirects to login
- [ ] 409 → toast "Room full"
- [ ] Network error → toast with message
- [ ] WS disconnect → reconnect with backoff → lost event → home
