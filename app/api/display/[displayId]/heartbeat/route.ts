import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { displays } from '@/lib/db/schema';
import { resolveOutage, getDisplayCached } from '@/lib/fleet';
import { getPubRecord, versionDocFor, versionOf } from '@/lib/manifest/pointer';
import { rememberVersionDoc } from '@/lib/manifest/build';
import { liveDegraded } from '@/lib/live';
import { heartbeat } from '@/lib/live/state';
import { authenticateDevice } from '@/lib/devices/auth';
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
 * device player keys arrive with the devices table (PR 2). Beats closer
 * than twelve seconds apart are refused (429).
 *
 * One live-store command does all of it: liveness, slide, viewport and the
 * version being played in, reload flag out, plus the tenant's publication
 * pointer and the open-outage flag in the same round trip. The manifest
 * version is computed from the pointer and the cached display row, so a
 * routine beat never touches Neon. Neon is read only when this beat closes
 * an open outage, once per display to hand over a reload that was still
 * queued in Neon when the live store took over, and to rebuild a pointer
 * the store has lost.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ displayId: string }> },
) {
  const { displayId } = await params;
  const now = new Date();

  let slideId: string | null = null;
  let viewport: DisplayViewport | null = null;
  let activeVersion: string | null = null;
  try {
    const body = (await req.json()) as { slideId?: string | null; viewport?: unknown; version?: unknown };
    slideId = typeof body?.slideId === 'string' ? body.slideId : null;
    viewport = parseViewport(body?.viewport);
    activeVersion = typeof body?.version === 'string' && /^[0-9a-f]{16}$/.test(body.version) ? body.version : null;
  } catch {
    // Empty body — treat as "still alive, no slide change."
  }

  const display = await getDisplayCached(displayId);
  if (!display) {
    return Response.json({ error: 'Unknown display' }, { status: 404, headers: NO_STORE });
  }
  const scope = { tenantId: display.tenantId, id: displayId };

  // Optional player key (enrolled devices): identifies which physical
  // device is beating. A bad key is refused outright; no key is the legacy
  // path for devices that cannot hold one.
  let deviceId: string | null = null;
  const playerKey = req.headers.get('x-foyer-player');
  if (playerKey) {
    const a = await authenticateDevice('player', playerKey);
    if ('error' in a) return Response.json({ error: 'Player key not accepted', code: a.error }, { status: 403, headers: NO_STORE });
    if (a.device.displayId !== displayId) return Response.json({ error: 'Player key is for another display' }, { status: 403, headers: NO_STORE });
    deviceId = a.device.id;
  }

  let r;
  try {
    r = await heartbeat(scope, { slideId, viewport, deviceId, activeVersion }, now);
  } catch (err) {
    // Store unreachable and the breaker not yet open: answer softly so the
    // player keeps its playlist and tries again next minute.
    console.error('[heartbeat] live store failed', err);
    return Response.json({ ok: false, version: null, reload: false, degraded: true }, { headers: NO_STORE });
  }
  if (r.limited) {
    return Response.json({ error: 'Too many heartbeats' }, { status: 429, headers: NO_STORE });
  }

  let reload = r.reload;
  if (r.prev === null) {
    // First beat the store has seen for this display: hand over a reload
    // request that may still be sitting in the old Neon column.
    reload = (await handOverLegacyReload(displayId)) || reload;
  }

  // The version this screen should be on, from the pointer; null before
  // the tenant's first publish.
  let version: string | null = null;
  const pub = await getPubRecord(display.tenantId, r.pubRaw);
  if (pub) {
    const doc = versionDocFor(display, pub, now);
    version = versionOf(doc);
    // Keep the document around for rebuilds, but only when the version
    // moved (the common case is unchanged: no extra command).
    if (version !== activeVersion) await rememberVersionDoc(doc).catch(() => {});
  }

  if (r.offlineSince) {
    // Back from an outage — close it (and email if we had alerted).
    await resolveOutage({ ...display, offlineSince: r.offlineSince }, now).catch((err) =>
      console.error('[heartbeat] resolveOutage failed', err),
    );
  }

  return Response.json({ ok: true, version, reload, degraded: liveDegraded() || undefined }, { headers: NO_STORE });
}

async function handOverLegacyReload(displayId: string): Promise<boolean> {
  try {
    const rows = await db
      .update(displays)
      .set({ reloadRequestedAt: null })
      .where(and(eq(displays.id, displayId), isNotNull(displays.reloadRequestedAt)))
      .returning({ id: displays.id });
    return rows.length > 0;
  } catch (err) {
    console.error('[heartbeat] legacy reload hand-over failed', err);
    return false;
  }
}
