import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { sha256Hex } from '../sha256';

describe('sha256Hex', () => {
  it('matches node:crypto on empty, short, block-boundary, long and non-ASCII inputs', () => {
    const inputs = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(65), 'x'.repeat(1000), 'Mañana — Saint Hélène ✝', JSON.stringify({ snapshotId: 's1', displayId: '11111111-1111-4111-8111-111111111111', orientation: 'portrait', active: true, settingsUpdatedAt: '2026-12-01T00:00:00.000Z', boundary: 0 })];
    for (const s of inputs) expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
  });
  it('known vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
