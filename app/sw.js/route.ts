import { SERVICE_WORKER_SOURCE } from '@/lib/player/sw-source';

export const dynamic = 'force-static';

/**
 * GET /sw.js — the player's service worker.
 *
 * Served from a route rather than public/ so the build id can be baked
 * into the cache names: a deploy changes them, the new worker drops the
 * old shell cache on activate, and a kiosk can never be stuck on a stale
 * page. `no-cache` lets the browser revalidate the worker on every page
 * load (the byte-compare is what triggers an update).
 */
export async function GET() {
  // Evaluated once per build (force-static): the commit on Vercel, else a
  // timestamp, so every build rotates the shell cache.
  const build = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || `b${Date.now().toString(36)}`;
  const body = SERVICE_WORKER_SOURCE.replace('__BUILD__', build);
  return new Response(body, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
      'X-Robots-Tag': 'noindex',
    },
  });
}
