import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { liveKv } from '@/lib/db/schema';
import { db } from '@/lib/db/client';
import { beatFields, beatLimited, healthFields } from './store';
import type { BeatRequest, BeatResult, CheckinRequest, CheckinResult, Fields, HealthTick, LiveStore } from './store';

/**
 * Degraded-mode store: the same interface on a Neon table (`live_kv`), used
 * only while the circuit breaker in resilient.ts has Redis open. It keeps
 * the screens monitored during a Redis outage without letting the outage
 * turn into a Neon write storm: each hash accepts at most one write per
 * WRITE_BUDGET_MS from this instance (string sets, flags and deletes are
 * never budgeted: they are rare and must land). Reads are not budgeted;
 * degraded mode costs roughly the pre-live-store query load until Redis
 * is back, which is the point of making it temporary.
 *
 * Values are stored as jsonb: a JSON string for kind 's', an object for
 * kind 'h'. The Neon HTTP driver parses jsonb before drizzle sees it, so
 * rows arrive as JS values, never as JSON text.
 */
export const WRITE_BUDGET_MS = 5 * 60_000;

type Row = { key?: string; value: unknown };

/** The driver has already parsed the jsonb: a stored string arrives as
 *  that string, quotes and all if the string itself was JSON. Never
 *  unwrap it again (a cached version is `"abc"` with the quotes, and the
 *  reader expects exactly that). */
function asString(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : String(v);
}

function asFields(v: unknown): Fields | null {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : null;
}

export class NeonKvStore implements LiveStore {
  readonly name = 'neon';
  private lastWrite = new Map<string, number>();
  constructor(private budgetMs = WRITE_BUDGET_MS, private clock: () => number = Date.now) {}

  /** Only the per-minute hashes (liveness, vitals) are budgeted; command
   *  state and other rare writes must always land. */
  private budgeted(key: string): boolean {
    return key.endsWith(':live') || key.endsWith(':agent') || key.endsWith(':health');
  }

  private allowed(key: string): boolean {
    if (!this.budgeted(key)) return true;
    const now = this.clock();
    const last = this.lastWrite.get(key);
    if (last !== undefined && now - last < this.budgetMs) return false;
    this.lastWrite.set(key, now);
    return true;
  }

  private expiry(ttlSec?: number): string | null {
    return ttlSec ? new Date(this.clock() + ttlSec * 1000).toISOString() : null;
  }

  async get(key: string) {
    const res = await db.execute(
      sql`select value from live_kv where key = ${key} and kind = 's' and (expires_at is null or expires_at > now())`,
    );
    const row = res.rows[0] as Row | undefined;
    return row ? asString(row.value) : null;
  }
  async mget(keys: string[]) {
    if (keys.length === 0) return [];
    const rows = await db
      .select({ key: liveKv.key, value: liveKv.value })
      .from(liveKv)
      .where(and(inArray(liveKv.key, keys), eq(liveKv.kind, 's'), or(isNull(liveKv.expiresAt), gt(liveKv.expiresAt, new Date(this.clock())))));
    const map = new Map<string, string | null>();
    for (const r of rows) map.set(r.key, asString(r.value));
    return keys.map((k) => map.get(k) ?? null);
  }
  async set(key: string, value: string, ttlSec?: number) {
    await db.execute(
      sql`insert into live_kv (key, kind, value, expires_at) values (${key}, 's', ${JSON.stringify(value)}::jsonb, ${this.expiry(ttlSec)})
          on conflict (key) do update set kind = 's', value = excluded.value, expires_at = excluded.expires_at, updated_at = now()`,
    );
  }
  async del(key: string) {
    await db.execute(sql`delete from live_kv where key = ${key}`);
  }
  async getdel(key: string) {
    const res = await db.execute(
      sql`delete from live_kv where key = ${key} and kind = 's' returning value, (expires_at is null or expires_at > now()) as alive`,
    );
    const row = res.rows[0] as (Row & { alive?: boolean }) | undefined;
    return row && row.alive !== false ? asString(row.value) : null;
  }
  async hset(key: string, fields: Fields, ttlSec?: number) {
    if (!this.allowed(key)) return;
    await db.execute(
      sql`insert into live_kv (key, kind, value, expires_at) values (${key}, 'h', ${JSON.stringify(fields)}::jsonb, ${this.expiry(ttlSec)})
          on conflict (key) do update set kind = 'h', value = coalesce(live_kv.value, '{}'::jsonb) || excluded.value,
            expires_at = coalesce(excluded.expires_at, live_kv.expires_at), updated_at = now()`,
    );
  }
  async hgetall(key: string) {
    const res = await db.execute(
      sql`select value from live_kv where key = ${key} and kind = 'h' and (expires_at is null or expires_at > now())`,
    );
    const row = res.rows[0] as Row | undefined;
    return row ? asFields(row.value) : null;
  }
  async hgetallMany(keys: string[]) {
    if (keys.length === 0) return [];
    const rows = await db
      .select({ key: liveKv.key, value: liveKv.value })
      .from(liveKv)
      .where(and(inArray(liveKv.key, keys), eq(liveKv.kind, 'h'), or(isNull(liveKv.expiresAt), gt(liveKv.expiresAt, new Date(this.clock())))));
    const map = new Map<string, Fields>();
    for (const r of rows) {
      const f = asFields(r.value);
      if (f) map.set(r.key, f);
    }
    return keys.map((k) => map.get(k) ?? null);
  }
  async incr(key: string, ttlSec: number) {
    const res = await db.execute(
      sql`insert into live_kv (key, kind, value, expires_at) values (${key}, 's', '"1"'::jsonb, ${this.expiry(ttlSec)})
          on conflict (key) do update set
            value = case when live_kv.expires_at is not null and live_kv.expires_at <= now() then '"1"'::jsonb
                         else to_jsonb(((live_kv.value #>> '{}')::bigint + 1)::text) end,
            expires_at = case when live_kv.expires_at is not null and live_kv.expires_at <= now() then excluded.expires_at else live_kv.expires_at end,
            updated_at = now()
          returning value`,
    );
    const row = res.rows[0] as Row | undefined;
    return Number(asString(row?.value) ?? 1);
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
    const last = Number(prev?.lastSeen);
    if (Number.isFinite(last) && req.now - last < req.minIntervalMs) return { limited: true, first: false, command: null, gets, prev };
    await this.hset(req.agentKey, { lastSeen: String(req.now), info: req.info }, req.ttlSec);
    if (req.health) await this.healthTick(req.health.key, req.health.tick, req.health.ttlSec);
    const command = await this.getdel(req.cmdKey);
    return { limited: false, first: !prev, command, gets, prev };
  }
  async healthTick(key: string, tick: HealthTick, ttlSec: number) {
    // Degraded mode: the hourly hash is budgeted like the live hashes (its
    // key ends in ':health'), so a Redis outage costs a few Neon writes an
    // hour per device, not one a minute.
    const prev = await this.hgetall(key);
    await this.hset(key, healthFields(prev, tick), ttlSec);
  }
  async listAppend(key: string, value: string, max: number, ttlSec: number) {
    const cur = await this.listAll(key);
    const next = [...cur, value].slice(-max);
    await this.set(key, JSON.stringify(next), ttlSec);
  }
  async listAll(key: string) {
    const raw = await this.get(key);
    if (!raw) return [];
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  }
}
