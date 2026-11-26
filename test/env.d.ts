import type { GameRoom } from '../src/game/GameRoom';

declare global {
  namespace Cloudflare {
    interface Env {
      KABOO_DB: D1Database;
      GAME_ROOM: DurableObjectNamespace<GameRoom>;
      ALLOWED_ORIGINS?: string;
    }
  }
}


export {};
