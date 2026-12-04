import { eq } from 'drizzle-orm';
import { forgetTargetId } from '@/lib/displays/groups';
import { touchPubOverrides } from '@/lib/manifest/pointer';
import { db } from '@/lib/db/client';
import { invalidateDisplayCache } from '@/lib/fleet';
import { forgetDisplay, uncache } from '@/lib/live/state';
import { devices, displays } from '@/lib/db/schema';
import { invalidateDeviceCache } from '@/lib/devices/auth';
import { forgetDevice } from '@/lib/live/state';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { checkWebPageUrl } from '@/lib/overrides/store';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  // Tenant isolation: an admin may only touch their own tenant's displays.
  const tenant = await getCurrentTenant();
  const existing = await db.query.displays.findFirst({ where: eq(displays.id, id) });
  if (!tenant || !existing || existing.tenantId !== tenant.id) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const body = await req.json();
  const update: Record<string, unknown> = {};
  if ('name' in body) update.name = body.name;
  if ('location' in body) update.location = body.location;
  if ('active' in body) update.active = body.active;
  if ('orientation' in body) {
    update.orientation = body.orientation === 'landscape' ? 'landscape' : 'portrait';
  }
  if ('hardware' in body) {
    update.hardware = ['pi', 'optisigns', 'browser'].includes(body.hardware) ? body.hardware : 'browser';
  }
  if ('defaultContent' in body) {
    // null or {kind:'playlist'} → the playlist; {kind:'url', url, refreshMin?} → a web page.
    const dc = body.defaultContent as { kind?: string; url?: string; refreshMin?: number } | null;
    if (!dc || dc.kind === 'playlist') update.defaultContent = null;
    else if (dc.kind === 'url' && typeof dc.url === 'string') {
      const checked = checkWebPageUrl(dc.url);
      if ('error' in checked) return Response.json({ error: checked.error }, { status: 400 });
      const refreshMin = Number(dc.refreshMin);
      update.defaultContent = { kind: 'url', url: checked.url, refreshMin: Number.isFinite(refreshMin) && refreshMin >= 1 ? Math.min(1440, Math.round(refreshMin)) : 60 };
    } else return Response.json({ error: 'Bad default content' }, { status: 400 });
  }

  const [updated] = await db.update(displays).set(update).where(eq(displays.id, id)).returning();
  if (!updated) return Response.json({ error: 'Not found' }, { status: 404 });
  await Promise.all([invalidateDisplayCache(id), uncache('global', 'displays:active')]);
  return Response.json(updated);
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const tenant = await getCurrentTenant();
  const existing = await db.query.displays.findFirst({ where: eq(displays.id, id) });
  if (!tenant || !existing || existing.tenantId !== tenant.id) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  // Devices cascade in Neon; their caches and live keys must go too, or a
  // deleted device's token keeps working for up to ten minutes.
  const owned = await db.query.devices.findMany({ where: eq(devices.displayId, id), columns: { id: true } });
  await db.delete(displays).where(eq(displays.id, id));
  // Nothing may keep pointing at it: groups, slide and override targets.
  await forgetTargetId(existing.tenantId, id).catch((err) => console.error('[displays] forget targets failed', err));
  await touchPubOverrides(existing.tenantId).catch(() => {});
  await Promise.all([
    invalidateDisplayCache(id),
    uncache('global', 'displays:active'),
    forgetDisplay({ tenantId: existing.tenantId, id }),
    ...owned.flatMap((dv) => [invalidateDeviceCache(dv.id), forgetDevice({ tenantId: existing.tenantId, deviceId: dv.id, displayId: id })]),
  ]);
  return new Response(null, { status: 204 });
}
