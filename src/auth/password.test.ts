import { describe, it, expect } from 'vitest';
import { hashPassword, verifyPassword } from './password';

describe('password', () => {
  it('hashPassword returns 64-char hex + salt', async () => {
    const { hash, salt } = await hashPassword('mypassword');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
  });

  it('verifyPassword returns true for correct password', async () => {
    const { hash, salt } = await hashPassword('mypassword');
    const ok = await verifyPassword('mypassword', hash, salt);
    expect(ok).toBe(true);
  });

  it('verifyPassword returns false for wrong password', async () => {
    const { hash, salt } = await hashPassword('mypassword');
    const ok = await verifyPassword('wrong', hash, salt);
    expect(ok).toBe(false);
  });

  it('different runs produce different hashes (unique salts)', async () => {
    const a = await hashPassword('same');
    const b = await hashPassword('same');
    expect(a.hash).not.toBe(b.hash);
    expect(a.salt).not.toBe(b.salt);
  });
});
