import { Redis } from '@upstash/redis';
import type { BeatRequest, BeatResult, CheckinRequest, CheckinResult, Fields, HealthTick, LiveStore } from './store';

/**
 * Upstash Redis over its REST API: no connection pool, one HTTP call per
 * command, which is what a serverless function wants. Credentials come
 * from the Vercel Marketplace integration (UPSTASH_REDIS_REST_URL / _TOKEN,
 * or the KV_REST_API_* names the integration also sets).
 *
 * Values are stored and returned as raw strings (automaticDeserialization
 * off), so a stored "123" stays "123" and the state helpers do their own
 * parsing. That also means HGETALL comes back as a flat [field, value, …]
 * array, converted below. Every request carries a timeout so a black-holed
 * Redis fails fast and trips the breaker instead of hanging the function.
 */
export const REQUEST_TIMEOUT_MS = 1500;

export function upstashConfigured(): boolean {
  return !!(
    (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) ||
    (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
  );
}

/** HGETALL under automaticDeserialization:false is a flat pair list. */
export function pairsToFields(v: unknown): Fields | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: Fields = {};
  for (let i = 0; i + 1 < v.length; i += 2) out[String(v[i])] = String(v[i + 1]);
  return out;
}

function str(v: unknown): string | null {
  return v === null || v === undefined || v === false ? null : String(v);
}

/**
 * One command per heartbeat. KEYS: live hash, reload key, then any keys to
 * GET. ARGV: now, min interval ms, slideId ('' = none), viewport json ('' =
 * keep), ttl seconds, deviceId ('' = none), activeVersion ('' = keep).
 * Returns [limited, prevPairs, reload, gets].
 */
const BEAT_SCRIPT = `
local prev = redis.call('HGETALL', KEYS[1])
local now = tonumber(ARGV[1])
local prevSlide, prevSince, prevBeat
for i = 1, #prev, 2 do
  if prev[i] == 'slideId' then prevSlide = prev[i+1] end
  if prev[i] == 'slideSince' then prevSince = prev[i+1] end
  if prev[i] == 'lastBeat' then prevBeat = tonumber(prev[i+1]) end
end
local gets = {}
for i = 3, #KEYS do gets[#gets+1] = redis.call('GET', KEYS[i]) end
if prevBeat and (now - prevBeat) < tonumber(ARGV[2]) then
  return {1, prev, 0, gets}
end
local fields = {'lastBeat', ARGV[1]}
if ARGV[3] ~= '' then fields[#fields+1] = 'slideId'; fields[#fields+1] = ARGV[3] end
if (ARGV[3] ~= '' and ARGV[3] ~= prevSlide) or not prevSince then
  fields[#fields+1] = 'slideSince'; fields[#fields+1] = ARGV[1]
end
if ARGV[4] ~= '' then fields[#fields+1] = 'viewport'; fields[#fields+1] = ARGV[4] end
if ARGV[6] and ARGV[6] ~= '' then fields[#fields+1] = 'deviceId'; fields[#fields+1] = ARGV[6] end
if ARGV[7] and ARGV[7] ~= '' then fields[#fields+1] = 'activeVersion'; fields[#fields+1] = ARGV[7] end
redis.call('HSET', KEYS[1], unpack(fields))
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
local reload = redis.call('GETDEL', KEYS[2])
return {0, prev, reload and 1 or 0, gets}
`;

/**
 * One command per agent check-in. KEYS: agent hash, command key, then keys
 * to GET. ARGV: now, min interval ms, info json, ttl seconds. Returns
 * [limited, first, command, gets, prevPairs].
 */
const CHECKIN_SCRIPT = `
local prev = redis.call('HGETALL', KEYS[1])
local now = tonumber(ARGV[1])
local prevSeen
for i = 1, #prev, 2 do
  if prev[i] == 'lastSeen' then prevSeen = tonumber(prev[i+1]) end
end
local gets = {}
for i = 3, #KEYS do gets[#gets+1] = redis.call('GET', KEYS[i]) end
if prevSeen and (now - prevSeen) < tonumber(ARGV[2]) then
  return {1, 0, false, gets, prev}
end
redis.call('HSET', KEYS[1], 'lastSeen', ARGV[1], 'info', ARGV[3])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
local cmd = redis.call('GETDEL', KEYS[2])
return {0, (#prev == 0) and 1 or 0, cmd, gets, prev}
`;

// KEYS[1] hourly hash. ARGV: ttl, tempC ('' = none), throttled ('1'/'0').
const HEALTH_SCRIPT = `
redis.call('HINCRBY', KEYS[1], 'beats', 1)
if ARGV[2] ~= '' then
  local t = tonumber(ARGV[2])
  redis.call('HINCRBYFLOAT', KEYS[1], 'tempSum', t)
  redis.call('HINCRBY', KEYS[1], 'tempN', 1)
  local mx = redis.call('HGET', KEYS[1], 'tempMax')
  if not mx or tonumber(mx) < t then redis.call('HSET', KEYS[1], 'tempMax', ARGV[2]) end
end
if ARGV[3] == '1' then redis.call('HINCRBY', KEYS[1], 'throttled', 1) end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
return 1
`;

export class UpstashStore implements LiveStore {
  readonly name = 'upstash';
  private redis: Redis;

  constructor(redis?: Redis) {
    this.redis =
      redis ??
      new Redis({
        url: process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL ?? '',
        token: process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN ?? '',
        automaticDeserialization: false,
        retry: { retries: 1, backoff: () => 200 },
        signal: () => AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
  }

  async get(key: string) {
    return str(await this.redis.get<string>(key));
  }
  async mget(keys: string[]) {
    if (keys.length === 0) return [];
    const rows = await this.redis.mget<(string | null)[]>(...keys);
    return rows.map(str);
  }
  async set(key: string, value: string, ttlSec?: number) {
    if (ttlSec) await this.redis.set(key, value, { ex: ttlSec });
    else await this.redis.set(key, value);
  }
  async del(key: string) {
    await this.redis.del(key);
  }
  async getdel(key: string) {
    return str(await this.redis.getdel<string>(key));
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
    return pairsToFields(await this.redis.hgetall(key));
  }
  async hgetallMany(keys: string[]) {
    if (keys.length === 0) return [];
    const p = this.redis.pipeline();
    for (const k of keys) p.hgetall(k);
    const rows = await p.exec<unknown[]>();
    return rows.map(pairsToFields);
  }
  async incr(key: string, ttlSec: number) {
    const p = this.redis.pipeline();
    p.incr(key);
    // NX: only set the expiry the first time, so the window is fixed.
    p.expire(key, ttlSec, 'NX');
    const [n] = await p.exec<[number, number]>();
    return Number(n);
  }
  async beat(req: BeatRequest): Promise<BeatResult> {
    const r = (await this.redis.eval(
      BEAT_SCRIPT,
      [req.liveKey, req.reloadKey, ...req.getKeys],
      [String(req.now), String(req.minIntervalMs), req.slideId ?? '', req.viewport ?? '', String(req.ttlSec), req.deviceId ?? '', req.activeVersion ?? ''],
    )) as unknown[];
    const [limited, prev, reload, gets] = r;
    return {
      limited: Number(limited) === 1,
      prev: pairsToFields(prev),
      reload: Number(reload) === 1,
      gets: (Array.isArray(gets) ? gets : []).map(str),
    };
  }
  async checkin(req: CheckinRequest): Promise<CheckinResult> {
    const r = (await this.redis.eval(
      CHECKIN_SCRIPT,
      [req.agentKey, req.cmdKey, ...req.getKeys],
      [String(req.now), String(req.minIntervalMs), req.info, String(req.ttlSec)],
    )) as unknown[];
    const [limited, first, command, gets, prev] = r;
    return {
      limited: Number(limited) === 1,
      first: Number(first) === 1,
      command: str(command),
      gets: (Array.isArray(gets) ? gets : []).map(str),
      prev: pairsToFields(prev),
    };
  }
  async healthTick(key: string, tick: HealthTick, ttlSec: number) {
    await this.redis.eval(HEALTH_SCRIPT, [key], [String(ttlSec), tick.tempC !== null && Number.isFinite(tick.tempC) ? String(tick.tempC) : '', tick.throttled ? '1' : '0']);
  }
  async listAppend(key: string, value: string, max: number, ttlSec: number) {
    const p = this.redis.pipeline();
    p.rpush(key, value);
    p.ltrim(key, -max, -1);
    p.expire(key, ttlSec);
    await p.exec();
  }
  async listAll(key: string) {
    const rows = await this.redis.lrange<string>(key, 0, -1);
    return (rows ?? []).map((v) => String(v));
  }
}
