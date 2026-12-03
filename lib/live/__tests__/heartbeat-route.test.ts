import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '../store';
import { setLiveStore } from '../index';
import { getPlayerLive, requestReload, setOfflineFlag } from '../state';
import { setPubRecord, versionDocFor, versionOf } from '@/lib/manifest/pointer';

const displayRow = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 'tenant-a',
  name: 'Lobby',
  active: true,
  orientation: 'portrait',
  hardware: 'browser',
  offlineSince: null,
};
const neonCalls: string[] = [];
const legacy = { reloadRequestedAt: null as Date | null };
const pub = { snapshotId: 'snap-1', publishedAt: '2026-12-01T00:00:00.000Z', publishedBy: 'matt', reason: 'manual', settingsUpdatedAt: 'x', boundaries: [] };
const expectedVersion = versionOf(versionDocFor({ id: '11111111-1111-4111-8111-111111111111', orientation: 'portrait', active: true }, pub, new Date()));

vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      displays: {
        findFirst: async () => {
          neonCalls.push('displays.findFirst');
          return displayRow;
        },
        findMany: async () => [],
      },
      playlistSnapshots: { findFirst: async () => { neonCalls.push('snapshots.findFirst'); return null; } },
      settings: { findFirst: async () => null },
    },
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => {
            neonCalls.push('update');
            const had = legacy.reloadRequestedAt !== null;
            legacy.reloadRequestedAt = null;
            return had ? [{ id: displayRow.id }] : [];
          },
        }),
      }),
    }),
  },
}));
vi.mock('@/lib/fleet', async (orig) => {
  const mod = await orig<typeof import('@/lib/fleet')>();
  return { ...mod, resolveOutage: vi.fn(async () => { neonCalls.push('resolveOutage'); }) };
});
import { resolveOutage } from '@/lib/fleet';

import { POST } from '@/app/api/display/[displayId]/heartbeat/route';

function post(body: unknown) {
  return POST(new Request('http://x/api/display/x/heartbeat', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), {
    params: Promise.resolve({ displayId: displayRow.id }),
  });
}

describe('heartbeat route on the live store', () => {
  beforeEach(async () => {
    setLiveStore(new MemoryStore());
    await setPubRecord('tenant-a', pub);
    neonCalls.length = 0;
    legacy.reloadRequestedAt = null;
    vi.mocked(resolveOutage).mockClear();
    // The display-row memory cache in lib/fleet persists across tests; the
    // store cache does not, so prime the memory copy consistently.
    const { invalidateDisplayCache } = await import('@/lib/fleet');
    await invalidateDisplayCache(displayRow.id);
  });

  it('records the beat, answers with the pointer version, and reads Neon only for the cached display row and the one-time legacy hand-over', async () => {
    const res = await post({ slideId: 's1', viewport: { w: 540, h: 960, dpr: 2 }, version: 'deadbeefdeadbeef' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, version: expectedVersion, reload: false });
    expect((await getPlayerLive({ tenantId: 'tenant-a', id: displayRow.id }))?.activeVersion).toBe('deadbeefdeadbeef');
    const live = await getPlayerLive({ tenantId: 'tenant-a', id: displayRow.id });
    expect(live?.slideId).toBe('s1');
    expect(live?.viewport).toEqual({ w: 540, h: 960, dpr: 2 });
    expect(neonCalls.sort()).toEqual(['displays.findFirst', 'update']);

    // Second beat a minute later: zero Neon (display row and version both cached, hand-over done).
    const before = neonCalls.length;
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    try {
      const res2 = await post({ slideId: 's1' });
      expect(res2.status).toBe(200);
      expect(neonCalls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands over a reload queued in the old Neon column on the first beat the store sees', async () => {
    legacy.reloadRequestedAt = new Date();
    expect((await (await post({ slideId: null })).json()).reload).toBe(true);
  });

  it('hands out the store reload flag once', async () => {
    await post({ slideId: null });
    await requestReload({ tenantId: 'tenant-a', id: displayRow.id });
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    try {
      expect((await (await post({ slideId: null })).json()).reload).toBe(true);
      vi.setSystemTime(Date.now() + 60_000);
      expect((await (await post({ slideId: null })).json()).reload).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a second beat inside twelve seconds', async () => {
    expect((await post({})).status).toBe(200);
    expect((await post({})).status).toBe(429);
  });

  it('closes an open outage from the store flag, not the cached row', async () => {
    await setOfflineFlag({ tenantId: 'tenant-a', id: displayRow.id }, new Date(Date.now() - 600_000));
    expect((await post({ slideId: 's1' })).status).toBe(200);
    expect(resolveOutage).toHaveBeenCalledTimes(1);
  });

  it('answers version null before the first publish and asks Neon once, not once per beat', async () => {
    setLiveStore(new MemoryStore());
    const res = await post({ slideId: 's1' });
    expect((await res.json()).version).toBeNull();
    vi.setSystemTime(Date.now() + 60_000);
    const again = await post({ slideId: 's1' });
    expect((await again.json()).version).toBeNull();
    expect(neonCalls.filter((c) => c === 'snapshots.findFirst')).toHaveLength(1);
  });

  it('rejects junk viewports without failing the beat', async () => {
    const res = await post({ slideId: 's1', viewport: { w: 'big', h: -1, dpr: 99 } });
    expect(res.status).toBe(200);
    const live = await getPlayerLive({ tenantId: 'tenant-a', id: displayRow.id });
    expect(live?.viewport).toBeNull();
  });
});
