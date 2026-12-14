import { Context, Next } from 'hono';

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://kaboo.warid.web.id',
  'http://localhost:3000',
  'http://localhost:8787',
] as const;

/** Parse comma-separated ALLOWED_ORIGINS var. Falls back to defaults. */
export function parseAllowedOrigins(raw?: string): string[] {
  if (!raw?.trim()) return [...DEFAULT_ALLOWED_ORIGINS];
  const parsed = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_ALLOWED_ORIGINS];
}

/**
 * Defense-in-depth CSRF check: for state-changing requests that carry an
 * Origin header (i.e. browser-initiated), the origin must be allow-listed.
 * WebSocket upgrades are GET requests but carry the session cookie and
 * accept game actions, so they are checked too (cross-site WS hijacking).
 * Non-browser clients (no Origin header) are unaffected; cookie SameSite=Lax
 * remains the primary CSRF defense.
 */
export function originCheckFor(
  method: string,
  origin: string | undefined,
  allowed: Set<string>,
  isWebSocketUpgrade = false,
): Response | null {
  const stateChanging = isWebSocketUpgrade || (method !== 'GET' && method !== 'HEAD');
  if (stateChanging && origin && !allowed.has(origin)) {
    return new Response(JSON.stringify({ error: 'BAD_ORIGIN', message: 'Origin not allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return null;
}

export async function originCheck(c: Context, next: Next) {
  const allowed = new Set<string>([...DEFAULT_ALLOWED_ORIGINS]);
  const denied = originCheckFor(c.req.method, c.req.header('Origin'), allowed);
  if (denied) return denied;
  await next();
}

interface Bucket {
  hits: number[];
}

const buckets = new Map<string, Bucket>();

function clientKey(c: Context): string {
  return (
    c.req.header('CF-Connecting-IP') ??
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

/**
 * Fixed-window rate limiter (per isolate — a pragmatic first line of
 * defense; move to a DO or WAF rule for strict global limits).
 */
export function rateLimit(opts: { windowMs: number; max: number; keyOverride?: (c: Context) => string }) {
  return async (c: Context, next: Next) => {
    const limited = checkRate(opts.keyOverride ? opts.keyOverride(c) : `${c.req.method} ${new URL(c.req.url).pathname} ${clientKey(c)}`, opts);
    if (limited) return limited;
    await next();
  };
}

/** Imperative variant for handlers that need parsed-body-scoped keys. */
export function checkRate(key: string, opts: { windowMs: number; max: number }): Response | null {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.hits.length === 0 || now - bucket.hits[0] > opts.windowMs) {
    bucket = { hits: [] };
    buckets.set(key, bucket);
  }
  bucket.hits = bucket.hits.filter((t) => now - t < opts.windowMs);
  if (bucket.hits.length >= opts.max) {
    return new Response(JSON.stringify({ error: 'RATE_LIMITED', message: 'Too many requests, slow down' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  bucket.hits.push(now);
  if (buckets.size > 10_000) buckets.clear(); // crude memory bound
  return null;
}

export function clientIp(c: Context): string {
  return clientKey(c);
}
