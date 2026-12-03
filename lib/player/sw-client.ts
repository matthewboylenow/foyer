/**
 * Page-side helpers for the player's service worker (lib/player/sw-source.ts).
 * Everything here is best effort: a browser without service workers (or a
 * registration that failed) makes every call resolve as if nothing were
 * cached, and the player behaves as before.
 */

export function serviceWorkerSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof caches !== 'undefined';
}

/** Register /sw.js for the display pages. Resolves once a worker controls
 *  this page (or immediately when unsupported). */
export async function registerPlayerServiceWorker(): Promise<boolean> {
  if (!serviceWorkerSupported()) return false;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    return !!navigator.serviceWorker.controller;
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
 * not be fetched within the deadline (empty when all are ready). Without a
 * controlling worker nothing is cached and the list is returned as
 * "unknown" (null) so the caller can decide to go ahead anyway.
 */
export async function precacheMedia(urls: string[], timeoutMs: number): Promise<string[] | null> {
  if (urls.length === 0) return [];
  if (!serviceWorkerSupported() || !navigator.serviceWorker.controller) return null;
  const r = await ask<{ id: number; failed: string[] }>({ type: 'precache', urls }, timeoutMs);
  return r ? r.failed : urls;
}

/** Which of these URLs are not in the media cache (null when unknown). */
export async function missingMedia(urls: string[]): Promise<string[] | null> {
  if (urls.length === 0) return [];
  if (!serviceWorkerSupported() || !navigator.serviceWorker.controller) return null;
  const r = await ask<{ id: number; missing: string[] }>({ type: 'cached?', urls }, 5000);
  return r ? r.missing : null;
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
