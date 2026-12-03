import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '../store';
import { setLiveStore } from '../index';
import { getPlayerLive, requestReload } from '../state';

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
    },
    select: () => {
      neonCalls.push('select');
      return { from: () => ({ leftJoin: () => ({ leftJoin: () => ({ where: () => ({ groupBy: async () => [{ version: 'v1' }] }) }) }) }) };
    },
  },
}));

import { POST } from '@/app/api/display/[displayId]/heartbeat/route';

function post(body: unknown) {
  return POST(new Request('http://x/api/display/x/heartbeat', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), {
    params: Promise.resolve({ displayId: displayRow.id }),
  });
}

describe('heartbeat route on the live store', () => {
  beforeEach(() => {
    setLiveStore(new MemoryStore());
    neonCalls.length = 0;
  });

  it('records the beat, answers with the version, and reads Neon only for the cached display row and version', async () => {
    const res = await post({ slideId: 's1', viewport: { w: 540, h: 960, dpr: 2 } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, version: 'v1', reload: false });
    const live = await getPlayerLive({ tenantId: 'tenant-a', id: displayRow.id });
    expect(live?.slideId).toBe('s1');
    expect(live?.viewport).toEqual({ w: 540, h: 960, dpr: 2 });
    const first = neonCalls.length;
    expect(first).toBe(2); // display row + version, both now cached

    // Second beat within the cache windows: zero Neon.
    const res2 = await post({ slideId: 's1' });
    expect(res2.status).toBe(200);
    expect(neonCalls.length).toBe(first);
  });

  it('hands out the reload flag once', async () => {
    await requestReload({ tenantId: 'tenant-a', id: displayRow.id });
    expect((await (await post({ slideId: null })).json()).reload).toBe(true);
    expect((await (await post({ slideId: null })).json()).reload).toBe(false);
  });

  it('rejects a fifth beat inside a minute', async () => {
    for (let i = 0; i < 4; i++) expect((await post({})).status).toBe(200);
    expect((await post({})).status).toBe(429);
  });

  it('rejects junk viewports without failing the beat', async () => {
    const res = await post({ slideId: 's1', viewport: { w: 'big', h: -1, dpr: 99 } });
    expect(res.status).toBe(200);
    const live = await getPlayerLive({ tenantId: 'tenant-a', id: displayRow.id });
    expect(live?.viewport).toBeNull();
  });
});
