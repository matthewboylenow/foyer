import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryStore } from '../store';
import { setLiveStore, rateLimit } from '../index';
import {
  heartbeat,
  getPlayerLive,
  getPlayerLiveMany,
  checkin,
  getAgentLive,
  forgetDisplay,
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
  setLegacyEnrollCode,
  takeLegacyEnrollCode,
} from '../state';

let t = 1_700_000_000_000;
const clock = () => t;
const scope = { tenantId: 'tenant-a', id: 'disp-1' };
const other = { tenantId: 'tenant-b', id: 'disp-1' };
const disp = { orientation: 'portrait', active: true };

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
    const first = await heartbeat(scope, { slideId: 's1', viewport: { w: 1080, h: 1920, dpr: 1 } }, disp, now);
    expect(first.prev).toBeNull();
    t += 60_000;
    const second = await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    expect(second.prev?.slideId).toBe('s1');
    let live = await getPlayerLive(scope);
    expect(live?.slideSince?.getTime()).toBe(now.getTime());
    expect(live?.lastBeat.getTime()).toBe(t);
    expect(live?.viewport).toEqual({ w: 1080, h: 1920, dpr: 1 });
    t += 60_000;
    await heartbeat(scope, { slideId: 's2', viewport: null }, disp, new Date(t));
    live = await getPlayerLive(scope);
    expect(live?.slideId).toBe('s2');
    expect(live?.slideSince?.getTime()).toBe(t);
  });

  it('heartbeat refuses beats closer than twelve seconds and reads the version cache and offline flag', async () => {
    await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    t += 5_000;
    expect((await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t))).limited).toBe(true);
    t += 10_000;
    await cached('tenant-a', 'version:portrait:on', 60, async () => 'v9');
    await setOfflineFlag(scope, new Date(t - 600_000));
    const r = await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    expect(r.limited).toBe(false);
    expect(r.cachedVersion).toBe('v9');
    expect(r.offlineSince?.getTime()).toBe(t - 600_000);
  });

  it('keys are tenant-scoped: same display id under another tenant is separate', async () => {
    await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    expect(await getPlayerLive(other)).toBeNull();
    expect(await getPlayerLiveMany([scope, other])).toMatchObject([{ slideId: 's1' }, null]);
  });

  it('agent check-in reports first contact once and hands out the queued command', async () => {
    expect(await checkin(scope, { hostname: 'pi' }, new Date(t))).toMatchObject({ first: true, command: null, limited: false });
    t += 60_000;
    await queueAgentCommand(scope, 'reboot', 'matt', new Date(t));
    const r = await checkin(scope, { hostname: 'pi', cpuTempC: 44 }, new Date(t));
    expect(r).toMatchObject({ first: false, command: { command: 'reboot', by: 'matt' } });
    expect((await getAgentLive(scope))?.info).toEqual({ hostname: 'pi', cpuTempC: 44 });
    t += 1_000;
    expect((await checkin(scope, {}, new Date(t))).limited).toBe(true);
  });

  it('live hashes expire a day after the last beat', async () => {
    await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    await checkin(scope, { hostname: 'pi' }, new Date(t));
    t += 24 * 3600_000 + 1;
    expect(await getPlayerLive(scope)).toBeNull();
    expect(await getAgentLive(scope)).toBeNull();
  });

  it('forgetDisplay drops every live key', async () => {
    await heartbeat(scope, { slideId: 's1', viewport: null }, disp, new Date(t));
    await checkin(scope, { hostname: 'pi' }, new Date(t));
    await forgetDisplay(scope);
    expect(await getPlayerLive(scope)).toBeNull();
    expect(await getAgentLive(scope)).toBeNull();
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

  it('legacy enrollment hand-over is bound to the device and needs agent v2', async () => {
    await setLegacyEnrollCode(scope, { code: 'ABCD-EFGH', hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B Rev 1.5', remoteIp: '203.0.113.9' });
    expect(await takeLegacyEnrollCode(scope, { hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B Rev 1.5', agentVersion: '1.0.0' })).toBeNull();
    expect(await takeLegacyEnrollCode(scope, { hostname: 'other', model: 'Raspberry Pi 4 Model B Rev 1.5', agentVersion: '2.0.0', remoteIp: '203.0.113.9' })).toBeNull();
    expect(await takeLegacyEnrollCode(scope, { hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B Rev 1.5', agentVersion: '2.0.0', remoteIp: '198.51.100.1' })).toBeNull();
    expect(await takeLegacyEnrollCode(scope, { hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B Rev 1.5', agentVersion: '2.0.0', remoteIp: '203.0.113.9' })).toBe('ABCD-EFGH');
    expect(await takeLegacyEnrollCode(scope, { hostname: 'foyer-meaney', model: 'Raspberry Pi 4 Model B Rev 1.5', agentVersion: '2.0.0', remoteIp: '203.0.113.9' })).toBeNull();
    t += 3 * 60_000 + 1;
    await setLegacyEnrollCode(scope, { code: 'ZZZZ-ZZZZ', hostname: null, model: null, remoteIp: null });
    t += 3 * 60_000 + 1;
    expect(await takeLegacyEnrollCode(scope, { agentVersion: '2.0.0' })).toBeNull();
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
    const down = async () => { throw new Error('down'); };
    setLiveStore({ name: 'broken', get: down, mget: down, set: down, del: down, getdel: down, hset: down, hgetall: down, hgetallMany: down, incr: down, beat: down, checkin: down, listAppend: down, listAll: down });
    expect(await rateLimit('x', 2, 60)).toBe(true);
  });
});
