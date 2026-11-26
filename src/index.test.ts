import { describe, it, expect } from 'vitest';
import app from './index';
import { parseAllowedOrigins } from './middleware/security';

describe('Health check', () => {
  it('GET /health returns ok', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});

describe('Allowed origins parsing', () => {
  it('defaults when var missing', () => {
    expect(parseAllowedOrigins(undefined)).toContain('https://kaboo.warid.web.id');
  });
  it('parses comma-separated list, trims, drops empties, no wildcard', () => {
    const out = parseAllowedOrigins(' https://a.example , ,http://localhost:3000 ');
    expect(out).toEqual(['https://a.example', 'http://localhost:3000']);
    expect(out).not.toContain('*');
  });
});
