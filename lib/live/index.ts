import { MemoryStore, type LiveStore } from './store';
import { UpstashStore, upstashConfigured } from './upstash';
import { NeonKvStore } from './neon-kv';
import { ResilientStore } from './resilient';

export type { LiveStore, Fields } from './store';
export { MemoryStore } from './store';

/**
 * The process-wide live store.
 *
 *   LIVE_STORE=upstash  Redis with the Neon fallback behind the breaker (default when configured)
 *   LIVE_STORE=neon     the Neon key-value table only (no Redis at all)
 *   LIVE_STORE=memory   in-process (tests, `next dev` without Redis, the smoke test)
 *
 * Unset: upstash when its credentials exist, otherwise neon in production
 * and memory elsewhere. Tests swap the instance with setLiveStore().
 */
let instance: LiveStore | null = null;
let resilient: ResilientStore | null = null;

export function live(): LiveStore {
  if (instance) return instance;
  const mode = process.env.LIVE_STORE ?? (upstashConfigured() ? 'upstash' : process.env.NODE_ENV === 'production' ? 'neon' : 'memory');
  if (mode === 'upstash') {
    resilient = new ResilientStore(new UpstashStore(), new NeonKvStore());
    instance = resilient;
  } else if (mode === 'neon') {
    instance = new NeonKvStore();
  } else {
    instance = new MemoryStore();
  }
  return instance;
}

/** For tests. */
export function setLiveStore(store: LiveStore | null): void {
  instance = store;
  resilient = null;
}

/** True while Redis is unreachable and the Neon fallback is serving. */
export function liveDegraded(): boolean {
  return resilient?.degraded ?? false;
}

export function liveBreaker() {
  return resilient?.snapshot() ?? null;
}

/**
 * Fixed-window rate limit: `limit` calls per `windowSec` per key. Returns
 * whether this call is allowed. Fails open: if the store is unreachable the
 * caller proceeds, because a dead rate limiter must not take the screens
 * down with it.
 */
export async function rateLimit(key: string, limit: number, windowSec: number): Promise<boolean> {
  try {
    const n = await live().incr(`rl:${key}`, windowSec);
    return n <= limit;
  } catch (err) {
    console.error('[live] rate limit unavailable, allowing:', (err as Error).message);
    return true;
  }
}
