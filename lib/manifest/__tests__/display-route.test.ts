import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore, live } from '@/lib/live';
import { setPubRecord, versionDocFor, versionOf } from '../pointer';

const DISPLAY = '11111111-1111-4111-8111-111111111111';
const displayRow = { id: DISPLAY, tenantId: 'tenant-a', name: 'Meaney Hall', orientation: 'portrait', active: true };
const neonCalls: string[] = [];
vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      displays: { findFirst: async () => { neonCalls.push('displays.findFirst'); return displayRow; } },
      playlistSnapshots: { findFirst: async () => { neonCalls.push('snapshots.findFirst'); return null; } },
      settings: { findFirst: async () => null },
    },
  },
}));
const fail = { store: false };
vi.mock('@/lib/fleet', async (orig) => ({ ...(await orig<typeof import('@/lib/fleet')>()), getDisplayCached: async () => { if (fail.store) throw new Error('store down'); neonCalls.push('displays.findFirst'); return displayRow; } }));

const { GET } = await import('@/app/api/display/[displayId]/route');
const pub = { snapshotId: 'snap-1', publishedAt: '2026-12-01T00:00:00.000Z', publishedBy: 'matt', reason: 'manual', settingsUpdatedAt: 'x', boundaries: [] };
const call = (q = '') => GET(new Request(`http://x/api/display/${DISPLAY}${q}`), { params: Promise.resolve({ displayId: DISPLAY }) });

describe('GET /api/display/<id>', () => {
  beforeEach(async () => {
    setLiveStore(new MemoryStore());
    neonCalls.length = 0;
    fail.store = false;
  });

  it('a failure is a 503, never an empty playlist the player would adopt', async () => {
    fail.store = true;
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('redirects to the immutable manifest for the pointer version and remembers the version document', async () => {
    await setPubRecord('tenant-a', pub);
    const res = await call();
    expect(res.status).toBe(302);
    const v = versionOf(versionDocFor(displayRow, pub, new Date()));
    expect(res.headers.get('Location')).toBe(`/api/manifest/${DISPLAY}/${v}.json`);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(await live().get(`vdoc:${v}`)).not.toBeNull();
    expect(neonCalls.filter((c) => c === 'snapshots.findFirst')).toEqual([]);
    const json = await (await call('?resolve=1')).json();
    expect(json).toMatchObject({ version: v, url: `/api/manifest/${DISPLAY}/${v}.json` });
  });

  it('answers an empty playlist before the first publish', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ orientation: 'portrait', slides: [], version: null });
  });
});
