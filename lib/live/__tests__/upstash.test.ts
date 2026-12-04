import { describe, it, expect, vi, afterEach } from 'vitest';
import { Redis } from '@upstash/redis';
import { UpstashStore, pairsToFields } from '../upstash';

/**
 * These run the real @upstash/redis client against a fake REST endpoint,
 * so the wire shapes (flat HGETALL pairs under automaticDeserialization
 * false, pipeline arrays, EVAL results) are the ones production sees. A
 * review of the first draft found hgetall returning a flat array, which
 * every MemoryStore-only test had hidden.
 */
const sent: unknown[] = [];
function fakeFetch(results: unknown[]) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push(body);
    const isPipeline = Array.isArray(body[0]);
    const payload = isPipeline ? results.map((r) => ({ result: r })) : { result: results[0] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}
function store(results: unknown[]) {
  globalThis.fetch = fakeFetch(results) as unknown as typeof fetch;
  return new UpstashStore(new Redis({ url: 'https://x.upstash.io', token: 't', automaticDeserialization: false }));
}
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  sent.length = 0;
});

describe('UpstashStore wire shapes', () => {
  it('pairsToFields converts a flat pair list and treats [] as missing', () => {
    expect(pairsToFields(['a', '1', 'b', '2'])).toEqual({ a: '1', b: '2' });
    expect(pairsToFields([])).toBeNull();
    expect(pairsToFields(null)).toBeNull();
  });

  it('hgetall returns an object the state helpers can read', async () => {
    expect(await store([['lastBeat', '1733000000000', 'slideId', 's1']]).hgetall('k')).toEqual({ lastBeat: '1733000000000', slideId: 's1' });
  });

  it('hgetallMany via pipeline returns objects and nulls in order', async () => {
    expect(await store([['lastBeat', '1'], []]).hgetallMany(['a', 'b'])).toEqual([{ lastBeat: '1' }, null]);
  });

  it('get and getdel return the raw string untouched; mget maps nulls', async () => {
    expect(await store(['{"command":"reboot"}']).get('k')).toBe('{"command":"reboot"}');
    expect(await store(['"v1"']).getdel('k')).toBe('"v1"');
    expect(await store([['x', null]]).mget(['a', 'b'])).toEqual(['x', null]);
  });

  it('beat is one EVAL whose result is decoded into prev, reload and gets', async () => {
    const s = store([[0, ['lastBeat', '1', 'slideId', 's1'], 1, ['"v9"', null]]]);
    const r = await s.beat({ liveKey: 'l', reloadKey: 'r', getKeys: ['v', 'o'], now: 2, slideId: 's2', viewport: null, deviceId: null, activeVersion: null, minIntervalMs: 0, ttlSec: 86400 });
    expect(r).toEqual({ limited: false, prev: { lastBeat: '1', slideId: 's1' }, reload: true, gets: ['"v9"', null] });
    expect(sent).toHaveLength(1);
    const body = sent[0] as unknown[];
    const cmd = (Array.isArray(body[0]) ? body[0] : body) as unknown[];
    expect(String(cmd[0]).toUpperCase()).toBe('EVAL');
    expect(cmd.slice(2).map(String)).toEqual(['4', 'l', 'r', 'v', 'o', '2', '0', 's2', '', '86400', '', '']);
  });

  it('a limited beat and a first beat decode correctly', async () => {
    expect(await store([[1, ['lastBeat', '5'], 0, []]]).beat({ liveKey: 'l', reloadKey: 'r', getKeys: [], now: 6, slideId: null, viewport: null, deviceId: null, activeVersion: null, minIntervalMs: 12_000, ttlSec: 86400 })).toMatchObject({ limited: true, reload: false });
    expect(await store([[0, [], 0, []]]).beat({ liveKey: 'l', reloadKey: 'r', getKeys: [], now: 6, slideId: null, viewport: null, deviceId: null, activeVersion: null, minIntervalMs: 0, ttlSec: 86400 })).toMatchObject({ limited: false, prev: null });
  });

  it('checkin passes the health hash as the last key, flagged in ARGV', async () => {
    const calls: unknown[][] = [];
    const redis = { eval: async (...a: unknown[]) => { calls.push(a); return [0, 1, null, ['g'], []]; } } as never;
    const store = new UpstashStore(redis);
    const r = await store.checkin({ agentKey: 'a', cmdKey: 'c', getKeys: ['k1'], now: 1, info: '{}', minIntervalMs: 0, ttlSec: 86400, health: { key: 'h', tick: { tempC: 48.2, throttled: true }, ttlSec: 172800 } });
    expect(calls[0][1]).toEqual(['a', 'c', 'k1', 'h']);
    expect(calls[0][2]).toEqual(['1', '0', '{}', '86400', '1', '172800', '48.2', '1']);
    expect(r.gets).toEqual(['g']);
    await store.checkin({ agentKey: 'a', cmdKey: 'c', getKeys: ['k1'], now: 1, info: '{}', minIntervalMs: 0, ttlSec: 86400 });
    expect(calls[1][1]).toEqual(['a', 'c', 'k1']);
    expect(calls[1][2]).toEqual(['1', '0', '{}', '86400', '0', '0', '', '0']);
  });

  it('checkin decodes first contact and the command', async () => {
    const r = await store([[0, 1, '{"command":"reboot"}', [], []]]).checkin({ agentKey: 'a', cmdKey: 'c', getKeys: [], now: 1, info: '{}', minIntervalMs: 0, ttlSec: 86400 });
    expect(r).toEqual({ limited: false, first: true, command: '{"command":"reboot"}', gets: [], prev: null });
    const none = await store([[0, 0, null, [], ['lastSeen', '5', 'info', '{"agentVersion":"2.0.0"}']]]).checkin({ agentKey: 'a', cmdKey: 'c', getKeys: [], now: 1, info: '{}', minIntervalMs: 0, ttlSec: 86400 });
    expect(none.command).toBeNull();
    expect(none.prev).toEqual({ lastSeen: '5', info: '{"agentVersion":"2.0.0"}' });
  });

  it('incr pipelines INCR with EXPIRE NX and returns the count', async () => {
    expect(await store([3, 1]).incr('k', 60)).toBe(3);
    const cmds = sent[0] as unknown[][];
    expect(cmds[0].map((x) => String(x).toUpperCase())).toEqual(['INCR', 'K']);
    expect(cmds[1].map((x) => String(x).toUpperCase())).toEqual(['EXPIRE', 'K', '60', 'NX']);
  });

  it('a request that hangs is aborted by the timeout and rejects', async () => {
    globalThis.fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
    const s = new UpstashStore(new Redis({ url: 'https://x.upstash.io', token: 't', automaticDeserialization: false, retry: false, signal: () => AbortSignal.timeout(50) }));
    await expect(s.get('k')).rejects.toThrow();
  });
});

describe('healthTick', () => {
  it('runs one script with ttl, temperature and throttled flag', async () => {
    const calls: unknown[][] = [];
    const redis = { eval: async (...a: unknown[]) => { calls.push(a); return 1; } } as never;
    const { UpstashStore } = await import('../upstash');
    const store = new UpstashStore(redis);
    await store.healthTick('t:x:dev:d:h:2026-12-03T10:health', { tempC: 48.2, throttled: true }, 90000);
    await store.healthTick('k', { tempC: null, throttled: false }, 10);
    expect(calls[0][1]).toEqual(['t:x:dev:d:h:2026-12-03T10:health']);
    expect(calls[0][2]).toEqual(['90000', '48.2', '1']);
    expect(calls[1][2]).toEqual(['10', '', '0']);
    expect(String(calls[0][0])).toContain('HINCRBYFLOAT');
  });
});
