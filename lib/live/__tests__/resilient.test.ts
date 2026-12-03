import { describe, it, expect } from 'vitest';
import { MemoryStore, type LiveStore } from '../store';
import { ResilientStore, FAILURES_TO_OPEN, OPEN_MS_INITIAL, OPEN_MS_MAX } from '../resilient';

/** A primary that fails while `down` is true. */
function flaky(clock: () => number) {
  const inner = new MemoryStore(clock);
  const state = { down: false, calls: 0 };
  const store: LiveStore = {
    name: 'flaky',
    get: (k) => guard(() => inner.get(k)),
    mget: (ks) => guard(() => inner.mget(ks)),
    set: (k, v, ttl) => guard(() => inner.set(k, v, ttl)),
    del: (k) => guard(() => inner.del(k)),
    getdel: (k) => guard(() => inner.getdel(k)),
    hset: (k, f, ttl) => guard(() => inner.hset(k, f, ttl)),
    hgetall: (k) => guard(() => inner.hgetall(k)),
    incr: (k, ttl) => guard(() => inner.incr(k, ttl)),
    hgetallMany: (ks) => guard(() => inner.hgetallMany(ks)),
    beat: (r) => guard(() => inner.beat(r)),
    checkin: (r) => guard(() => inner.checkin(r)),
    listAppend: (k, v, m, t) => guard(() => inner.listAppend(k, v, m, t)),
    listAll: (k) => guard(() => inner.listAll(k)),
  };
  async function guard<T>(f: () => Promise<T>): Promise<T> {
    state.calls++;
    if (state.down) throw new Error('redis unreachable');
    return f();
  }
  return { store, state, inner };
}

describe('ResilientStore circuit breaker', () => {
  it('opens after three failures, serves the fallback, probes, and recloses', async () => {
    let t = 0;
    const clock = () => t;
    const primary = flaky(clock);
    const fallback = new MemoryStore(clock);
    const trips: string[] = [];
    const r = new ResilientStore(primary.store, fallback, clock, (m) => trips.push(m));

    await r.set('a', '1');
    expect(r.snapshot().state).toBe('closed');

    primary.state.down = true;
    for (let i = 0; i < FAILURES_TO_OPEN - 1; i++) await expect(r.get('a')).rejects.toThrow();
    // Third failure opens the breaker and the same call is answered by the fallback.
    expect(await r.get('a')).toBeNull();
    expect(r.snapshot().state).toBe('open');
    expect(trips).toHaveLength(1);

    // While open, the primary is not touched at all.
    const callsBefore = primary.state.calls;
    await r.set('b', '2');
    expect(await r.get('b')).toBe('2'); // from the fallback
    expect(primary.state.calls).toBe(callsBefore);
    expect(r.degraded).toBe(true);

    // After the cooldown a probe goes to the primary; it is still down, so
    // the open period doubles.
    t += OPEN_MS_INITIAL;
    expect(r.snapshot().state).toBe('half-open');
    expect(await r.get('b')).toBe('2');
    expect(r.snapshot().openMs).toBe(OPEN_MS_INITIAL * 2);
    expect(trips).toHaveLength(2);

    // Primary recovers: the next probe closes the breaker and resets the cooldown.
    t += OPEN_MS_INITIAL * 2;
    primary.state.down = false;
    expect(await r.get('a')).toBe('1');
    expect(r.snapshot()).toMatchObject({ state: 'closed', failures: 0, openMs: OPEN_MS_INITIAL });
    expect(r.degraded).toBe(false);
  });

  it('caps the open period at ten minutes', async () => {
    let t = 0;
    const clock = () => t;
    const primary = flaky(clock);
    const r = new ResilientStore(primary.store, new MemoryStore(clock), clock, () => {});
    primary.state.down = true;
    for (let i = 0; i < FAILURES_TO_OPEN; i++) await r.get('a').catch(() => null);
    let open = OPEN_MS_INITIAL;
    for (let i = 0; i < 8; i++) {
      t += open;
      await r.get('a');
      open = Math.min(open * 2, OPEN_MS_MAX);
      expect(r.snapshot().openMs).toBe(open);
    }
    expect(r.snapshot().openMs).toBe(OPEN_MS_MAX);
  });

  it('a fallback failure propagates rather than hanging', async () => {
    let t = 0;
    const clock = () => t;
    const primary = flaky(clock);
    const brokenFallback: LiveStore = { ...new MemoryStore(clock), name: 'broken', get: async () => { throw new Error('neon down'); } } as LiveStore;
    const r = new ResilientStore(primary.store, brokenFallback, clock, () => {});
    primary.state.down = true;
    for (let i = 0; i < FAILURES_TO_OPEN - 1; i++) await r.get('a').catch(() => null);
    await expect(r.get('a')).rejects.toThrow('neon down');
  });
});
