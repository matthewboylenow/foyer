/**
 * Which media a new playlist still needs before it may go on screen, and
 * where it should come from. Pure, so it is tested.
 *
 * - A file the Pi's own store already has needs nothing.
 * - A large file (a full-screen video) is never pulled into the browser
 *   cache: on a Pi it comes from the store, so the playlist waits until
 *   the store has it (the agent is downloading it); on any other device
 *   it streams from the CDN and nothing waits.
 * - Everything else is precached through the service worker as before.
 */
import type { ManifestMediaEntry } from './local-media';

/** Above this a file is "large" (not for the browser cache). */
export const LARGE_MEDIA_BYTES = 150 * 1024 * 1024;

export interface ReadinessPlan {
  /** Fetch into the browser cache and wait for them (small files). */
  precache: string[];
  /** Wait for the Pi's store to have them (large files, store present). */
  awaitLocal: string[];
  /** Stream from the network, nothing to wait for (large files, no store). */
  stream: string[];
}

export function planReadiness(
  needed: readonly string[],
  media: readonly ManifestMediaEntry[] | null | undefined,
  localReady: ReadonlySet<string>,
  storePresent: boolean,
): ReadinessPlan {
  const bytesOf = new Map((media ?? []).map((m) => [m.url, m.bytes ?? 0]));
  const plan: ReadinessPlan = { precache: [], awaitLocal: [], stream: [] };
  for (const url of needed) {
    if (localReady.has(url)) continue;
    const large = (bytesOf.get(url) ?? 0) > LARGE_MEDIA_BYTES;
    if (!large) plan.precache.push(url);
    else if (storePresent) plan.awaitLocal.push(url);
    else plan.stream.push(url);
  }
  return plan;
}

/** How long to hold a playlist whose media is not ready: a minute while a
 *  Pi is still downloading (the store will have it soon), ten otherwise. */
export function holdFor(plan: ReadinessPlan, failedPrecache: readonly string[]): number {
  if (plan.awaitLocal.length > 0 && failedPrecache.length === 0) return 60_000;
  return 10 * 60_000;
}

/**
 * Offline expiry of an override. The player keeps the last playlist that
 * had no override ("the default") so that, when an override's end passes
 * while the server cannot be reached, the screen still goes back to its
 * usual content instead of looping an expired video.
 */
export interface OverrideMeta {
  id: string;
  endsAt: string | null;
}

export function msUntilOverrideEnd(override: OverrideMeta | null | undefined, now: number): number | null {
  if (!override?.endsAt) return null;
  const t = Date.parse(override.endsAt);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, t - now);
}

/** Is a saved default usable in place of an expired override? (Same
 *  display, has slides.) */
export function usableDefault<T extends { displayId?: string; slides?: unknown[] }>(saved: T | null | undefined, displayId: string): saved is T {
  return !!saved && (saved.displayId === undefined || saved.displayId === displayId) && Array.isArray(saved.slides) && saved.slides.length > 0;
}
