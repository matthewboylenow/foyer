import { describe, it, expect, beforeAll } from 'vitest';
import { issueCredential, verifyCredential, keyVersionAccepted, bearerToken } from '../keys';

const id = '3d4b7d9e-6c1a-4b2f-9e3a-1f2b3c4d5e6f';

beforeAll(() => {
  process.env.AUTH_SECRET = 'test-auth-secret-0000000000000000';
  delete process.env.PLAYER_KEY_SECRET;
  delete process.env.AGENT_KEY_SECRET;
});

describe('device credentials', () => {
  it('round-trips and carries the device id and version', () => {
    const t = issueCredential('agent', id, 3);
    expect(t.startsWith(`${id}.3.`)).toBe(true);
    expect(verifyCredential('agent', t)).toEqual({ deviceId: id, keyVersion: 3 });
  });

  it('a player key is not an agent token and vice versa', () => {
    expect(verifyCredential('agent', issueCredential('player', id, 1))).toBeNull();
    expect(verifyCredential('player', issueCredential('agent', id, 1))).toBeNull();
  });

  it('rejects tampering, other versions, malformed input', () => {
    const t = issueCredential('agent', id, 1);
    expect(verifyCredential('agent', t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(verifyCredential('agent', t.replace('.1.', '.2.'))).toBeNull();
    expect(verifyCredential('agent', 'nope')).toBeNull();
    expect(verifyCredential('agent', `${id}.0.abc`)).toBeNull();
    for (const bad of ['01', '1e0', '0x1', ' 1', '+1']) expect(verifyCredential('agent', issueCredential('agent', id, 1).replace('.1.', `.${bad}.`))).toBeNull();
    expect(verifyCredential('agent', null)).toBeNull();
    expect(verifyCredential('agent', 'x'.repeat(300))).toBeNull();
  });

  it('explicit secrets change every credential', () => {
    const before = issueCredential('agent', id, 1);
    process.env.AGENT_KEY_SECRET = 'dedicated';
    const after = issueCredential('agent', id, 1);
    delete process.env.AGENT_KEY_SECRET;
    expect(after).not.toBe(before);
    expect(verifyCredential('agent', after)).toBeNull();
  });

  it('accepts the previous version only inside the grace period', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const rotatedRecently = { keyVersion: 4, keyRotatedAt: new Date('2026-12-01T00:00:00Z') };
    expect(keyVersionAccepted(4, rotatedRecently, now)).toBe(true);
    expect(keyVersionAccepted(3, rotatedRecently, now)).toBe(true);
    expect(keyVersionAccepted(2, rotatedRecently, now)).toBe(false);
    expect(keyVersionAccepted(3, { keyVersion: 4, keyRotatedAt: new Date('2026-11-01T00:00:00Z') }, now)).toBe(false);
    expect(keyVersionAccepted(3, { keyVersion: 4, keyRotatedAt: null }, now)).toBe(false);
  });

  it('reads a bearer token', () => {
    expect(bearerToken(new Request('http://x', { headers: { authorization: 'Bearer abc.1.def' } }))).toBe('abc.1.def');
    expect(bearerToken(new Request('http://x'))).toBeNull();
  });
});
