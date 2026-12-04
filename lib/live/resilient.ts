import type { BeatRequest, CheckinRequest, Fields, HealthTick, LiveStore } from './store';

/**
 * Primary store (Redis) with a circuit breaker in front of a fallback
 * (the Neon key-value table).
 *
 * Closed: every call goes to Redis. After FAILURES_TO_OPEN consecutive
 * failures the breaker opens for a cooldown that doubles on each reopen
 * (30 s, 60 s, … up to 10 min); while open, calls go to the fallback
 * without touching Redis. When the cooldown lapses the breaker is
 * half-open: the next call probes Redis, and a success closes it again
 * (resetting the cooldown), a failure reopens it for the longer period.
 *
 * A fallback failure is not retried against Redis; it propagates so the
 * route can answer "degraded" rather than hang.
 */
export const FAILURES_TO_OPEN = 3;
export const OPEN_MS_INITIAL = 30_000;
export const OPEN_MS_MAX = 10 * 60_000;

export interface BreakerState {
  state: 'closed' | 'open' | 'half-open';
  failures: number;
  openedAt: number | null;
  openMs: number;
  fallbackCalls: number;
}

export class ResilientStore implements LiveStore {
  readonly name: string;
  private failures = 0;
  private openedAt: number | null = null;
  private openMs = OPEN_MS_INITIAL;
  private probing = false;
  private fallbackCalls = 0;

  constructor(
    private primary: LiveStore,
    private fallback: LiveStore,
    private clock: () => number = Date.now,
    private onTrip: (reason: string) => void = (r) => console.error('[live] breaker open:', r),
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  snapshot(): BreakerState {
    return {
      state: this.openedAt === null ? 'closed' : this.clock() - this.openedAt >= this.openMs ? 'half-open' : 'open',
      failures: this.failures,
      openedAt: this.openedAt,
      openMs: this.openMs,
      fallbackCalls: this.fallbackCalls,
    };
  }

  /** True while calls are being served by the fallback. */
  get degraded(): boolean {
    return this.openedAt !== null;
  }

  private async run<T>(op: (s: LiveStore) => Promise<T>): Promise<T> {
    const now = this.clock();
    if (this.openedAt !== null) {
      const elapsed = now - this.openedAt;
      if (elapsed < this.openMs || this.probing) {
        this.fallbackCalls++;
        return op(this.fallback);
      }
      // Half-open: one probe at a time.
      this.probing = true;
      try {
        const out = await op(this.primary);
        this.openedAt = null;
        this.failures = 0;
        this.openMs = OPEN_MS_INITIAL;
        return out;
      } catch (err) {
        this.openedAt = now;
        this.openMs = Math.min(this.openMs * 2, OPEN_MS_MAX);
        this.onTrip(`probe failed, open ${this.openMs / 1000}s: ${(err as Error).message}`);
        this.fallbackCalls++;
        return op(this.fallback);
      } finally {
        this.probing = false;
      }
    }
    try {
      const out = await op(this.primary);
      this.failures = 0;
      return out;
    } catch (err) {
      this.failures++;
      if (this.failures >= FAILURES_TO_OPEN) {
        this.openedAt = now;
        this.onTrip(`${this.failures} failures, open ${this.openMs / 1000}s: ${(err as Error).message}`);
        this.fallbackCalls++;
        return op(this.fallback);
      }
      throw err;
    }
  }

  get(key: string) {
    return this.run((s) => s.get(key));
  }
  set(key: string, value: string, ttlSec?: number) {
    return this.run((s) => s.set(key, value, ttlSec));
  }
  del(key: string) {
    return this.run((s) => s.del(key));
  }
  hset(key: string, fields: Fields, ttlSec?: number) {
    return this.run((s) => s.hset(key, fields, ttlSec));
  }
  hgetall(key: string) {
    return this.run((s) => s.hgetall(key));
  }
  incr(key: string, ttlSec: number) {
    return this.run((s) => s.incr(key, ttlSec));
  }
  hgetallMany(keys: string[]) {
    return this.run((s) => s.hgetallMany(keys));
  }
  mget(keys: string[]) {
    return this.run((s) => s.mget(keys));
  }
  getdel(key: string) {
    return this.run((s) => s.getdel(key));
  }
  healthTick(key: string, tick: HealthTick, ttlSec: number) {
    return this.run((s) => s.healthTick(key, tick, ttlSec));
  }
  beat(req: BeatRequest) {
    return this.run((s) => s.beat(req));
  }
  checkin(req: CheckinRequest) {
    return this.run((s) => s.checkin(req));
  }
  listAppend(key: string, value: string, max: number, ttlSec: number) {
    return this.run((s) => s.listAppend(key, value, max, ttlSec));
  }
  listAll(key: string) {
    return this.run((s) => s.listAll(key));
  }
}
