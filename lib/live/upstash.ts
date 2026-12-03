import { Redis } from '@upstash/redis';
import type { Fields, LiveStore } from './store';

/**
 * Upstash Redis over its REST API: no connection pool, one HTTP call per
 * command (pipelined where we can), which is what a serverless function
 * wants. Credentials come from the Vercel Marketplace integration
 * (UPSTASH_REDIS_REST_URL / _TOKEN, or the KV_REST_API_* names the
 * integration also sets).
 */
export function upstashConfigured(): boolean {
  return !!(
    (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) ||
    (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
  );
}

export class UpstashStore implements LiveStore {
  readonly name = 'upstash';
  private redis: Redis;

  constructor(redis?: Redis) {
    this.redis =
      redis ??
      new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL ?? '',
        token: process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN ?? '',
        // Values are already strings; do not let the client JSON-parse them.
        automaticDeserialization: false,
        retry: { retries: 1, backoff: () => 200 },
      });
  }

  async get(key: string) {
    const v = await this.redis.get<string>(key);
    return v === null || v === undefined ? null : String(v);
  }
  async set(key: string, value: string, ttlSec?: number) {
    if (ttlSec) await this.redis.set(key, value, { ex: ttlSec });
    else await this.redis.set(key, value);
  }
  async del(key: string) {
    await this.redis.del(key);
  }
  async hset(key: string, fields: Fields, ttlSec?: number) {
    if (Object.keys(fields).length === 0) return;
    if (ttlSec) {
      const p = this.redis.pipeline();
      p.hset(key, fields);
      p.expire(key, ttlSec);
      await p.exec();
    } else {
      await this.redis.hset(key, fields);
    }
  }
  async hgetall(key: string) {
    const h = await this.redis.hgetall<Record<string, string>>(key);
    return h && Object.keys(h).length > 0 ? h : null;
  }
  async incr(key: string, ttlSec: number) {
    const p = this.redis.pipeline();
    p.incr(key);
    // NX: only set the expiry the first time, so the window is fixed.
    p.expire(key, ttlSec, 'NX');
    const [n] = await p.exec<[number, number]>();
    return Number(n);
  }
  async hgetallMany(keys: string[]) {
    if (keys.length === 0) return [];
    const p = this.redis.pipeline();
    for (const k of keys) p.hgetall(k);
    const rows = await p.exec<(Record<string, string> | null)[]>();
    return rows.map((h) => (h && Object.keys(h).length > 0 ? h : null));
  }
}
