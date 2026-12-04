/**
 * The live store: everything that changes every minute (liveness,
 * telemetry, reload flags, simple command slots, counters, short caches)
 * lives here instead of in Neon, so routine player and agent traffic never
 * opens a database connection. See docs/PLATFORM-PLAN.md §2.1.
 *
 * The interface is small so three implementations stay trivially correct:
 * Upstash Redis (production), memory (tests, local dev) and a Neon
 * key-value table (degraded mode while Redis is unreachable).
 *
 * Two composite operations, `beat` and `checkin`, exist so the two
 * requests every device makes every minute cost one Redis command each
 * (a Lua script on Upstash). The other stores compose them from the
 * primitives; atomicity there is best-effort, which degraded mode and
 * tests can live with.
 */

export type Fields = Record<string, string>;

export interface BeatRequest {
  /** The display's live hash. */
  liveKey: string;
  /** Read-and-clear reload flag. */
  reloadKey: string;
  /** Extra string keys to read in the same round trip (version cache, offline flag…). */
  getKeys: string[];
  now: number;
  slideId: string | null;
  /** JSON, already serialised, or null to leave the stored one. */
  viewport: string | null;
  /** The enrolled device behind this beat (player key), or null. */
  deviceId: string | null;
  /** Manifest version the player says it is playing, or null to leave it. */
  activeVersion: string | null;
  /** Beats closer together than this are refused (rate limit without a counter). */
  minIntervalMs: number;
  /** The hash expires this long after the beat (so a display that is gone stops leaving a hash behind). */
  ttlSec: number;
}

export interface BeatResult {
  limited: boolean;
  /** The hash before this beat; null on the first beat the store has seen. */
  prev: Fields | null;
  reload: boolean;
  gets: (string | null)[];
}

export interface CheckinRequest {
  agentKey: string;
  /** Read-and-clear one-slot command. */
  cmdKey: string;
  getKeys: string[];
  now: number;
  /** JSON, already serialised. */
  info: string;
  minIntervalMs: number;
  ttlSec: number;
  /** Folded into the same round trip on Redis; one command per check-in. */
  health?: CheckinHealth;
}

export interface CheckinHealth {
  /** Hourly health hash to fold this check-in into (not when rate-limited). */
  key: string;
  tick: HealthTick;
  ttlSec: number;
}

export interface CheckinResult {
  limited: boolean;
  first: boolean;
  command: string | null;
  gets: (string | null)[];
  /** The hash before this check-in (null on first contact). */
  prev: Fields | null;
}

export interface LiveStore {
  readonly name: string;
  get(key: string): Promise<string | null>;
  mget(keys: string[]): Promise<(string | null)[]>;
  /** ttlSec omitted = no expiry. */
  set(key: string, value: string, ttlSec?: number): Promise<void>;
  del(key: string): Promise<void>;
  /** Read and delete in one step. */
  getdel(key: string): Promise<string | null>;
  /** Merge fields into a hash; sets the hash's TTL when given. */
  hset(key: string, fields: Fields, ttlSec?: number): Promise<void>;
  hgetall(key: string): Promise<Fields | null>;
  /** Several hgetall in one round trip where the backend allows it. */
  hgetallMany(keys: string[]): Promise<(Fields | null)[]>;
  /** Atomic increment; the key expires ttlSec after it is first created. */
  incr(key: string, ttlSec: number): Promise<number>;
  beat(req: BeatRequest): Promise<BeatResult>;
  checkin(req: CheckinRequest): Promise<CheckinResult>;
  /** Append to a list, keeping at most `max` newest entries; sets the TTL. Atomic on Redis. */
  listAppend(key: string, value: string, max: number, ttlSec: number): Promise<void>;
  listAll(key: string): Promise<string[]>;
  /** One device check-in's worth of health into an hourly hash: beats+1,
   *  temperature sum/count/max, throttled+1 when flagged. Sets the TTL. */
  healthTick(key: string, tick: HealthTick, ttlSec: number): Promise<void>;
}

export interface HealthTick {
  tempC: number | null;
  throttled: boolean;
}

/** The hourly hash a health tick maintains (all numbers as strings). */
export interface HealthHour {
  beats: string;
  tempSum?: string;
  tempN?: string;
  tempMax?: string;
  throttled?: string;
}

/** The field updates a tick applies to a hash, shared by the non-Lua stores. */
export function healthFields(prev: Fields | null, tick: HealthTick): Fields {
  const n = (k: string) => Number(prev?.[k] ?? 0);
  const out: Fields = { beats: String(n('beats') + 1) };
  if (tick.tempC !== null && Number.isFinite(tick.tempC)) {
    out.tempSum = String(Math.round((n('tempSum') + tick.tempC) * 10) / 10);
    out.tempN = String(n('tempN') + 1);
    out.tempMax = String(prev?.tempMax !== undefined ? Math.max(Number(prev.tempMax), tick.tempC) : tick.tempC);
  }
  if (tick.throttled) out.throttled = String(n('throttled') + 1);
  return out;
}

/** The field updates a beat applies, shared by the non-Lua stores. */
export function beatFields(prev: Fields | null, req: BeatRequest): Fields {
  const fields: Fields = { lastBeat: String(req.now) };
  if (req.slideId) fields.slideId = req.slideId;
  const slideChanged = !!req.slideId && req.slideId !== prev?.slideId;
  if (slideChanged || !prev?.slideSince) fields.slideSince = String(req.now);
  if (req.viewport) fields.viewport = req.viewport;
  if (req.deviceId) fields.deviceId = req.deviceId;
  if (req.activeVersion) fields.activeVersion = req.activeVersion;
  return fields;
}

export function beatLimited(prev: Fields | null, req: BeatRequest): boolean {
  const last = Number(prev?.lastBeat);
  return Number.isFinite(last) && req.now - last < req.minIntervalMs;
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
  async mget(keys: string[]) {
    return Promise.all(keys.map((k) => this.get(k)));
  }
  async set(key: string, value: string, ttlSec?: number) {
    this.strings.set(key, { v: value, exp: ttlSec ? this.clock() + ttlSec * 1000 : null });
  }
  async del(key: string) {
    this.strings.delete(key);
    this.hashes.delete(key);
    this.lists.delete(key);
  }
  async getdel(key: string) {
    const v = await this.get(key);
    this.strings.delete(key);
    return v;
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
  async hgetallMany(keys: string[]) {
    return Promise.all(keys.map((k) => this.hgetall(k)));
  }
  async incr(key: string, ttlSec: number) {
    const cur = this.alive(this.strings, key);
    const n = (cur ? Number(cur.v) : 0) + 1;
    this.strings.set(key, { v: String(n), exp: cur?.exp ?? this.clock() + ttlSec * 1000 });
    return n;
  }
  async beat(req: BeatRequest): Promise<BeatResult> {
    const prev = await this.hgetall(req.liveKey);
    const gets = await this.mget(req.getKeys);
    if (beatLimited(prev, req)) return { limited: true, prev, reload: false, gets };
    await this.hset(req.liveKey, beatFields(prev, req), req.ttlSec);
    const reload = (await this.getdel(req.reloadKey)) !== null;
    return { limited: false, prev, reload, gets };
  }
  async checkin(req: CheckinRequest): Promise<CheckinResult> {
    const prev = await this.hgetall(req.agentKey);
    const gets = await this.mget(req.getKeys);
    if (beatLimited(prev ? { lastBeat: prev.lastSeen } : null, { ...req, liveKey: '', reloadKey: '', slideId: null, viewport: null, deviceId: null, activeVersion: null })) {
      return { limited: true, first: false, command: null, gets, prev };
    }
    await this.hset(req.agentKey, { lastSeen: String(req.now), info: req.info }, req.ttlSec);
    if (req.health) await this.healthTick(req.health.key, req.health.tick, req.health.ttlSec);
    const command = await this.getdel(req.cmdKey);
    return { limited: false, first: !prev, command, gets, prev };
  }
  private lists = new Map<string, { v: string[]; exp: number | null }>();
  async listAppend(key: string, value: string, max: number, ttlSec: number) {
    const cur = this.alive(this.lists, key);
    const v = [...(cur?.v ?? []), value].slice(-max);
    this.lists.set(key, { v, exp: this.clock() + ttlSec * 1000 });
  }
  async listAll(key: string) {
    return [...(this.alive(this.lists, key)?.v ?? [])];
  }
  async healthTick(key: string, tick: HealthTick, ttlSec: number) {
    const prev = await this.hgetall(key);
    await this.hset(key, healthFields(prev, tick), ttlSec);
  }
}
