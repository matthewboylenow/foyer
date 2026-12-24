/**
 * Page-side helpers for the player's service worker (lib/player/sw-source.ts).
 * Everything here is best effort: a browser without service workers (or a
 * registration that failed) makes every call resolve as if nothing were
 * cached, and the player behaves as before.
 */

import { kioskUrl } from '@/lib/player-reload';

export function serviceWorkerSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof caches !== 'undefined';
}

/** Resolves true once a worker controls this page (the very first load is
 *  not controlled until the worker activates and claims it). */
export function whenControlled(timeoutMs: number): Promise<boolean> {
  if (!serviceWorkerSupported()) return Promise.resolve(false);
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
      resolve(!!navigator.serviceWorker.controller);
    }, timeoutMs);
    function onChange() {
      clearTimeout(t);
      navigator.serviceWorker.removeEventListener('controllerchange', onChange);
      resolve(true);
    }
    navigator.serviceWorker.addEventListener('controllerchange', onChange);
  });
}

/**
 * Register /sw.js for the display pages and, once the worker controls the
 * page, have it cache this page and its chunks so the next start works
 * without the network. Resolves with whether the page ended up controlled.
 */
export async function registerPlayerServiceWorker(): Promise<boolean> {
  if (!serviceWorkerSupported()) return false;
  // next dev serves un-hashed chunks; a cache-first worker there is a trap.
  if (process.env.NODE_ENV !== 'production') return false;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const controlled = await whenControlled(20_000);
    // The keyed kiosk address, not the cleaned one in the address bar: an
    // offline boot must come back with the player key.
    if (controlled) await ask({ type: 'cache-shell', url: kioskUrl() }, 30_000);
    return controlled;
  } catch {
    return false;
  }
}

let seq = 0;
function ask<T extends { id?: number }>(msg: Record<string, unknown>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const ctrl = navigator.serviceWorker?.controller;
    if (!ctrl) return resolve(null);
    const id = ++seq;
    const timer = setTimeout(() => {
      navigator.serviceWorker.removeEventListener('message', onMsg);
      resolve(null);
    }, timeoutMs);
    function onMsg(e: MessageEvent) {
      const d = e.data as T | undefined;
      if (!d || d.id !== id) return;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('message', onMsg);
      resolve(d);
    }
    navigator.serviceWorker.addEventListener('message', onMsg);
    ctrl.postMessage({ ...msg, id });
  });
}

/**
 * Fetch every URL into the media cache. Resolves with the URLs that could
 * not be fetched within the deadline (empty when all are ready), or null
 * when no worker controls the page (nothing was cached; the caller decides
 * whether to go ahead). Waits up to twenty seconds for a worker to take over
 * first, so the first load's warm-up is not lost.
 */
export async function precacheMedia(urls: string[], timeoutMs: number, opts: { large?: boolean } = {}): Promise<string[] | null> {
  if (urls.length === 0) return [];
  if (!(await whenControlled(20_000))) return null;
  const r = await ask<{ id: number; failed: string[] }>({ type: 'precache', urls, large: opts.large === true }, timeoutMs);
  return r ? r.failed : urls;
}

/** Drop the worker and every cache (a bad cached build must not loop). */
export async function resetPlayerCaches(): Promise<void> {
  if (!serviceWorkerSupported()) return;
  try {
    await ask({ type: 'clear' }, 5000);
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((r) => r.unregister()));
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('foyer-')).map((n) => caches.delete(n)));
  } catch {
    /* best effort */
  }
}

/** Is the server reachable right now? (No database: the resolve endpoint
 *  answers from the live store.) */
export async function serverReachable(displayId: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const res = await fetch(`/api/display/${displayId}?resolve=1`, { cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  }
}
