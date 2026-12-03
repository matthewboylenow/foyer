import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryStore } from '../store';
import { setLiveStore, rateLimit } from '../index';
import {
  recordHeartbeat,
  getPlayerLive,
  getPlayerLiveMany,
  recordAgent,
  getAgentLive,
  requestReload,
  takeReload,
  queueAgentCommand,
  takeAgentCommand,
  peekAgentCommand,
  countPageLoad,
  getLoads,
  countPlayerError,
  recentPlayerErrorCount,
  setOfflineFlag,
  getOfflineFlag,
  clearOfflineFlag,
  cached,
  uncache,
} from '../state';

let t = 1_700_000_000_000;
const clock = () => t;
const scope = { tenantId: 'tenant-a', id: 'disp-1' };
const other = { tenantId: 'tenant-b', id: 'disp-1' };

describe('MemoryStore', () => {
  let store: MemoryStore;
  beforeEach(() => {
    t = 1_700_000_000_000;
    store = new MemoryStore(clock);
  });

  it('strings expire', async () => {
    await store.set('k', 'v', 10);
    expect(await store.get('k')).toBe('v');
    t += 10_001;
    expect(await store.get('k')).toBeNull();
  });

  it('hashes merge and keep their expiry unless refreshed', async () => {
    await store.hset('h', { a: '1' }, 10);
    await store.hset('h', { b: '2' });
    expect(await store.hgetall('h')).toEqual({ a: '1', b: '2' });
    t += 10_001;
    expect(await store.hgetall('h')).toBeNull();
  });

  it('incr fixes the window at first increment', async () => {
    expect(await store.incr('c', 60)).toBe(1);
    t += 30_000;
    expect(await store.incr('c', 60)).toBe(2);
    t += 30_001;
    expect(await store.incr('c', 60)).toBe(1);
  });

  it('hgetallMany preserves order and nulls', async () => {
    await store.hset('x', { a: '1' });
    expect(await store.hgetallMany(['missing', 'x'])).toEqual([null, { a: '1' }]);
  });
});

describe('live state helpers', () => {
  beforeEach(() => {
    t = 1_700_000_000_000;
    setLiveStore(new MemoryStore(clock));
  });

  it('heartbeat keeps slideSince until the slide changes', async () => {
    const now = new Date(t);
    await recordHeartbeat(scope, { slideId: 's1', viewport: { w: 1080, h: 1920, dpr: 1 } }, now);
    t += 60_000;
    await recordHeartbeat(scope, { slideId: 's1', viewport: null }, new Date(t));
    let live = await getPlayerLive(scope);
    expect(live?.slideSince?.getTime()).toBe(now.getTime());
    expect(live?.lastBeat.getTime()).toBe(t);
    expect(live?.viewport).toEqual({ w: 1080, h: 1920, dpr: 1 });
    t += 60_000;
    await recordHeartbeat(scope, { slideId: 's2', viewport: null }, new Date(t));
    live = await getPlayerLive(scope);
    expect(live?.slideId).toBe('s2');
    expect(live?.slideSince?.getTime()).toBe(t);
  });

  it('keys are tenant-scoped: same display id under another tenant is separate', async () => {
    await recordHeartbeat(scope, { slideId: 's1', viewport: null }, new Date(t));
    expect(await getPlayerLive(other)).toBeNull();
    expect(await getPlayerLiveMany([scope, other])).toMatchObject([{ slideId: 's1' }, null]);
  });

  it('agent check-in reports first contact once', async () => {
    expect(await recordAgent(scope, { hostname: 'pi' })).toEqual({ first: true });
    expect(await recordAgent(scope, { hostname: 'pi', cpuTempC: 44 })).toEqual({ first: false });
    expect((await getAgentLive(scope))?.info).toEqual({ hostname: 'pi', cpuTempC: 44 });
  });

  it('reload flag is read once', async () => {
    expect(await takeReload(scope)).toBe(false);
    await requestReload(scope);
    expect(await takeReload(scope)).toBe(true);
    expect(await takeReload(scope)).toBe(false);
  });

  it('a queued command is delivered once and expires after ten minutes', async () => {
    await queueAgentCommand(scope, 'reboot', 'matt', new Date(t));
    expect((await peekAgentCommand(scope))?.command).toBe('reboot');
    expect((await takeAgentCommand(scope))?.command).toBe('reboot');
    expect(await takeAgentCommand(scope)).toBeNull();
    await queueAgentCommand(scope, 'screenshot', null, new Date(t));
    t += 10 * 60_000 + 1;
    expect(await takeAgentCommand(scope)).toBeNull();
  });

  it('page loads count today and yesterday with the last user agent', async () => {
    await countPageLoad(scope, 'Mozilla/5.0 (kiosk)', new Date(t));
    t += 24 * 3600_000;
    await countPageLoad(scope, 'curl/8', new Date(t));
    const loads = await getLoads(scope, new Date(t));
    expect(loads.day).toBe(2);
    expect(loads.lastUserAgent).toBe('curl/8');
    expect(loads.lastAt?.getTime()).toBe(t);
  });

  it('error bursts are counted in 15-minute buckets', async () => {
    // Start one minute into a bucket so the +20 min step lands in the next
    // bucket (still counted) and +40 min two buckets on (dropped).
    t = Math.floor(t / 900_000) * 900_000 + 60_000;
    for (let i = 0; i < 3; i++) await countPlayerError(scope, new Date(t));
    expect(await recentPlayerErrorCount(scope, new Date(t))).toBe(3);
    t += 20 * 60_000;
    expect(await recentPlayerErrorCount(scope, new Date(t))).toBe(3);
    t += 20 * 60_000;
    expect(await recentPlayerErrorCount(scope, new Date(t))).toBe(0);
  });

  it('offline flag round-trips', async () => {
    expect(await getOfflineFlag(scope)).toBeNull();
    await setOfflineFlag(scope, new Date(t));
    expect((await getOfflineFlag(scope))?.getTime()).toBe(t);
    await clearOfflineFlag(scope);
    expect(await getOfflineFlag(scope)).toBeNull();
  });

  it('cached computes once per TTL and uncache drops it', async () => {
    let n = 0;
    const compute = async () => ++n;
    expect(await cached('tenant-a', 'v', 60, compute)).toBe(1);
    expect(await cached('tenant-a', 'v', 60, compute)).toBe(1);
    expect(await cached('tenant-b', 'v', 60, compute)).toBe(2);
    await uncache('tenant-a', 'v');
    expect(await cached('tenant-a', 'v', 60, compute)).toBe(3);
  });

  it('rate limit allows up to the limit per window and fails open', async () => {
    expect(await rateLimit('x', 2, 60)).toBe(true);
    expect(await rateLimit('x', 2, 60)).toBe(true);
    expect(await rateLimit('x', 2, 60)).toBe(false);
    setLiveStore({
      name: 'broken',
      get: async () => { throw new Error('down'); },
      set: async () => { throw new Error('down'); },
      del: async () => { throw new Error('down'); },
      hset: async () => { throw new Error('down'); },
      hgetall: async () => { throw new Error('down'); },
      incr: async () => { throw new Error('down'); },
      hgetallMany: async () => { throw new Error('down'); },
    });
    expect(await rateLimit('x', 2, 60)).toBe(true);
  });
});
