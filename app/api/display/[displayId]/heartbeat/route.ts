import { resolveOutage, computePlaylistVersion, getDisplayCached } from '@/lib/fleet';
import { rateLimit, liveDegraded } from '@/lib/live';
import { recordHeartbeat, takeReload } from '@/lib/live/state';
import type { DisplayViewport } from '@/lib/db/schema';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Public route: accept only sane integers, never store arbitrary JSON. */
function parseViewport(v: unknown): DisplayViewport | null {
  if (!v || typeof v !== 'object') return null;
  const { w, h, dpr } = v as Record<string, unknown>;
  const ok = (n: unknown, max: number) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= max;
  if (!ok(w, 10_000) || !ok(h, 10_000) || !ok(dpr, 10)) return null;
  return { w: Math.round(w as number), h: Math.round(h as number), dpr: Math.round((dpr as number) * 100) / 100 };
}

/**
 * POST /api/display/[displayId]/heartbeat
 *
 * Body: { slideId: string | null, viewport?: { w, h, dpr } }
 *
 * Called by the TV player once a minute (every ten minutes in quiet
 * hours). Unauthenticated by design for now: the displayId is the
 * credential, the same trust model as the GET that serves slides. Per-
 * device player keys arrive with the devices table (PR 2). Rate limited
 * so a misbehaving device cannot do more than four beats a minute.
 *
 * Writes go to the live store (Redis), never to Neon:
 *   1. liveness, what is on screen, and the browser's viewport;
 *   2. the reply carries the current playlist version (cached) and the
 *      reload flag an admin may have set, so the player needs no other
 *      polling.
 * Neon is touched only when this beat closes an open outage.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ displayId: string }> },
) {
  const { displayId } = await params;
  const now = new Date();

  if (!(await rateLimit(`hb:${displayId}`, 4, 60))) {
    return Response.json({ error: 'Too many heartbeats' }, { status: 429, headers: NO_STORE });
  }

  let slideId: string | null = null;
  let viewport: DisplayViewport | null = null;
  try {
    const body = (await req.json()) as { slideId?: string | null; viewport?: unknown };
    slideId = typeof body?.slideId === 'string' ? body.slideId : null;
    viewport = parseViewport(body?.viewport);
  } catch {
    // Empty body — treat as "still alive, no slide change."
  }

  const display = await getDisplayCached(displayId);
  if (!display) {
    return Response.json({ error: 'Unknown display' }, { status: 404, headers: NO_STORE });
  }

  const scope = { tenantId: display.tenantId, id: displayId };
  const [, reload, version] = await Promise.all([
    recordHeartbeat(scope, { slideId, viewport }, now),
    takeReload(scope),
    computePlaylistVersion(displayId),
  ]);

  if (display.offlineSince) {
    // Back from an outage — close it (and email if we had alerted).
    await resolveOutage(display, now).catch((err) => console.error('[heartbeat] resolveOutage failed', err));
  }

  return Response.json({ ok: true, version, reload, degraded: liveDegraded() || undefined }, { headers: NO_STORE });
}
