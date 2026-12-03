import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import type { Fields, LiveStore } from './store';

/**
 * Degraded-mode store: the same interface on a Neon table (`live_kv`), used
 * only while the circuit breaker in resilient.ts has Redis open. It keeps
 * the screens monitored during a Redis outage without letting the outage
 * turn into a Neon write storm: each key accepts at most one write per
 * WRITE_BUDGET_MS from this instance, and hash writes merge in SQL so the
 * last state is still correct. Reads are never budgeted.
 */
export const WRITE_BUDGET_MS = 5 * 60_000;

export class NeonKvStore implements LiveStore {
  readonly name = 'neon';
  private lastWrite = new Map<string, number>();
  constructor(private budgetMs = WRITE_BUDGET_MS, private clock: () => number = Date.now) {}

  private allowed(key: string, force = false): boolean {
    const now = this.clock();
    const last = this.lastWrite.get(key) ?? 0;
    if (!force && now - last < this.budgetMs) return false;
    this.lastWrite.set(key, now);
    return true;
  }

  private expiry(ttlSec?: number): string | null {
    return ttlSec ? new Date(this.clock() + ttlSec * 1000).toISOString() : null;
  }

  async get(key: string) {
    const rows = await db.execute(
      sql`select value from live_kv where key = ${key} and (expires_at is null or expires_at > now()) and kind = 's'`,
    );
    const row = rows.rows[0] as { value: unknown } | undefined;
    return row ? String(typeof row.value === 'string' ? JSON.parse(row.value) : row.value) : null;
  }
  async set(key: string, value: string, ttlSec?: number) {
    // Flags and reload markers are small and must land: always write.
    if (!this.allowed(key, true)) return;
    await db.execute(
      sql`insert into live_kv (key, kind, value, expires_at) values (${key}, 's', ${JSON.stringify(value)}::jsonb, ${this.expiry(ttlSec)})
          on conflict (key) do update set kind = 's', value = excluded.value, expires_at = excluded.expires_at, updated_at = now()`,
    );
  }
  async del(key: string) {
    await db.execute(sql`delete from live_kv where key = ${key}`);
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
    const rows = await db.execute(
      sql`select value from live_kv where key = ${key} and kind = 'h' and (expires_at is null or expires_at > now())`,
    );
    const row = rows.rows[0] as { value: unknown } | undefined;
    if (!row) return null;
    const v = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return v && typeof v === 'object' ? (v as Fields) : null;
  }
  async incr(key: string, ttlSec: number) {
    const rows = await db.execute(
      sql`insert into live_kv (key, kind, value, expires_at) values (${key}, 's', '"1"'::jsonb, ${this.expiry(ttlSec)})
          on conflict (key) do update set
            value = case when live_kv.expires_at is not null and live_kv.expires_at <= now() then '"1"'::jsonb
                         else to_jsonb(((live_kv.value #>> '{}')::bigint + 1)::text) end,
            expires_at = case when live_kv.expires_at is not null and live_kv.expires_at <= now() then excluded.expires_at else live_kv.expires_at end,
            updated_at = now()
          returning value`,
    );
    const row = rows.rows[0] as { value: unknown } | undefined;
    return Number(typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value ?? 1);
  }
  async hgetallMany(keys: string[]) {
    if (keys.length === 0) return [];
    const rows = await db.execute(
      sql`select key, value from live_kv where key = any(${keys}::text[]) and kind = 'h' and (expires_at is null or expires_at > now())`,
    );
    const map = new Map<string, Fields>();
    for (const r of rows.rows as { key: string; value: unknown }[]) {
      const v = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
      if (v && typeof v === 'object') map.set(r.key, v as Fields);
    }
    return keys.map((k) => map.get(k) ?? null);
  }
}
