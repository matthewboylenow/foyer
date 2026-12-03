import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore } from '@/lib/live';
import { verifyCredential } from '../keys';

const inserted: unknown[] = [];
const updated: unknown[] = [];
const display = { id: '11111111-1111-4111-8111-111111111111', tenantId: 'tenant-a', name: 'Meaney Hall', orientation: 'portrait', hardware: 'browser' };
vi.mock('@/lib/fleet', () => ({ invalidateDisplayCache: async () => {} }));
vi.mock('@/lib/db/client', () => ({
  db: {
    query: { displays: { findFirst: async () => display } },
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { inserted.push(v); return [{ id: '22222222-2222-4222-8222-222222222222', tenantId: 'tenant-a', keyVersion: 1, config: v.config ?? {} }]; } }) }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updated.push(v);
          const p = Promise.resolve([]) as Promise<unknown[]> & { returning: () => Promise<unknown[]> };
          p.returning = async () => [{ id: '22222222-2222-4222-8222-222222222222', tenantId: 'tenant-a', keyVersion: 2, config: {} }];
          return p;
        },
      }),
    }),
  },
}));
import { mintEnrollCode, redeemEnrollCode, normalizeCode, newEnrollCode } from '../enroll';

describe('enrollment codes', () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = 'test-auth-secret-0000000000000000';
    delete process.env.RELEASE_SIGNING_KEY;
    setLiveStore(new MemoryStore());
    inserted.length = 0;
    updated.length = 0;
  });

  it('codes avoid ambiguous characters and normalise loosely', () => {
    const c = newEnrollCode();
    expect(c).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(normalizeCode(' ab cd-ef gh ')).toBe('ABCD-EFGH');
    expect(normalizeCode('abc')).toBeNull();
  });

  it('a code enrols a device once and issues both credentials', async () => {
    const { code } = await mintEnrollCode({ tenantId: 'tenant-a', displayId: display.id, deviceName: 'Meaney Hall Pi', by: 'matt' });
    const r = await redeemEnrollCode(code.toLowerCase(), { hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B', agentVersion: '2.0.0' });
    expect(r).toMatchObject({ deviceId: '22222222-2222-4222-8222-222222222222', displayId: display.id, displayName: 'Meaney Hall', releasePublicKey: null });
    expect(verifyCredential('player', r!.playerKey)).toEqual({ deviceId: r!.deviceId, keyVersion: 1 });
    expect(verifyCredential('agent', r!.agentToken)).toEqual({ deviceId: r!.deviceId, keyVersion: 1 });
    expect(inserted[0]).toMatchObject({ kind: 'pi', hostname: 'foyer-meaney', enrolledBy: 'matt', name: 'Meaney Hall Pi' });
    // Display flipped to pi hardware.
    expect(updated).toHaveLength(1);
    // Second use fails.
    expect(await redeemEnrollCode(code, {})).toBeNull();
    expect(await redeemEnrollCode('ZZZZ-ZZZZ', {})).toBeNull();
  });

  it('re-enrolling an existing device rotates its key version', async () => {
    const { code } = await mintEnrollCode({ tenantId: 'tenant-a', displayId: display.id, deviceName: 'Meaney Hall Pi', by: 'matt', deviceId: '22222222-2222-4222-8222-222222222222' });
    const r = await redeemEnrollCode(code, { hostname: 'foyer-meaney' });
    expect(verifyCredential('agent', r!.agentToken)).toEqual({ deviceId: '22222222-2222-4222-8222-222222222222', keyVersion: 2 });
    expect(inserted).toHaveLength(0);
    expect(updated.some((u) => (u as { keyRotatedAt?: unknown }).keyRotatedAt instanceof Date)).toBe(true);
  });
});
