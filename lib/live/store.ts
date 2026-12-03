/**
 * The live store: everything that changes every minute (liveness,
 * telemetry, reload flags, simple command slots, counters, short caches)
 * lives here instead of in Neon, so routine player and agent traffic never
 * opens a database connection. See docs/PLATFORM-PLAN.md §2.1.
 *
 * The interface is deliberately tiny so three implementations stay
 * trivially correct: Upstash Redis (production), memory (tests, local
 * dev, and a last-resort fallback) and a Neon key-value table (degraded
 * mode while Redis is unreachable).
 */

export type Fields = Record<string, string>;

export interface LiveStore {
  readonly name: string;
  get(key: string): Promise<string | null>;
  /** ttlSec omitted = no expiry. */
  set(key: string, value: string, ttlSec?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Merge fields into a hash; sets the hash's TTL when given. */
  hset(key: string, fields: Fields, ttlSec?: number): Promise<void>;
  hgetall(key: string): Promise<Fields | null>;
  /** Atomic increment; the key expires ttlSec after it is first created. */
  incr(key: string, ttlSec: number): Promise<number>;
  /** Several hgetall in one round trip where the backend allows it. */
  hgetallMany(keys: string[]): Promise<(Fields | null)[]>;
}

/** In-memory store with real expiry. One per process; fine for tests and
 *  for local development without Redis. */
export class MemoryStore implements LiveStore {
  readonly name = 'memory';
  private strings = new Map<string, { v: string; exp: number | null }>();
  private hashes = new Map<string, { v: Fields; exp: number | null }>();
  constructor(private clock: () => number = Date.now) {}

  private alive<T extends { exp: number | null }>(m: Map<string, T>, key: string): T | undefined {
    const e = m.get(key);
    if (!e) return undefined;
    if (e.exp !== null && e.exp <= this.clock()) {
      m.delete(key);
      return undefined;
    }
    return e;
  }

  async get(key: string) {
    return this.alive(this.strings, key)?.v ?? null;
  }
  async set(key: string, value: string, ttlSec?: number) {
    this.strings.set(key, { v: value, exp: ttlSec ? this.clock() + ttlSec * 1000 : null });
  }
  async del(key: string) {
    this.strings.delete(key);
    this.hashes.delete(key);
  }
  async hset(key: string, fields: Fields, ttlSec?: number) {
    const cur = this.alive(this.hashes, key);
    const v = { ...(cur?.v ?? {}), ...fields };
    const exp = ttlSec ? this.clock() + ttlSec * 1000 : (cur?.exp ?? null);
    this.hashes.set(key, { v, exp });
  }
  async hgetall(key: string) {
    const h = this.alive(this.hashes, key);
    return h ? { ...h.v } : null;
  }
  async incr(key: string, ttlSec: number) {
    const cur = this.alive(this.strings, key);
    const n = (cur ? Number(cur.v) : 0) + 1;
    this.strings.set(key, { v: String(n), exp: cur?.exp ?? this.clock() + ttlSec * 1000 });
    return n;
  }
  async hgetallMany(keys: string[]) {
    return Promise.all(keys.map((k) => this.hgetall(k)));
  }
}
