import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { invalidateDeviceCache } from '@/lib/devices/auth';
import { forgetDevice, uncache } from '@/lib/live/state';
import { MAINTENANCE_CACHE } from '@/lib/fleet';
import type { DeviceConfig } from '@/lib/db/schema';

/**
 * DELETE /api/devices/[id]
 *
 * Revoke a device: its row goes, its caches and live keys go with it, so
 * its agent token and player key stop working within the request (the
 * MAC still verifies, but no device row means no access). A lost or
 * stolen Pi is revoked here; a re-image is a fresh enrolment.
 */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'Not found' }, { status: 404 });
  const device = await db.query.devices.findFirst({ where: and(eq(devices.id, id), eq(devices.tenantId, tenant.id)) });
  if (!device) return Response.json({ error: 'Not found' }, { status: 404 });
  await db.delete(devices).where(eq(devices.id, id));
  await Promise.all([invalidateDeviceCache(id), forgetDevice({ tenantId: tenant.id, deviceId: id, displayId: device.displayId })]);
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: session?.user?.email ?? undefined,
    action: 'device.revoked',
    targetType: 'device',
    targetId: id,
    metadata: { name: device.name, hostname: device.hostname },
  });
  return new Response(null, { status: 204 });
}

/**
 * PATCH /api/devices/[id] — device settings that live on the server and
 * travel to the Pi in the check-in reply: `maintenance` (alerts off,
 * wrench on the card) and `cec` ({enabled, on "HH:MM", off "HH:MM"}).
 * Rotation has its own command. The device cache is invalidated so the
 * next check-in carries the new config.
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'Not found' }, { status: 404 });
  const device = await db.query.devices.findFirst({ where: and(eq(devices.id, id), eq(devices.tenantId, tenant.id)) });
  if (!device) return Response.json({ error: 'Not found' }, { status: 404 });
  const raw = (await req.json().catch(() => ({}))) as unknown;
  const body = (raw && typeof raw === 'object' ? raw : {}) as { maintenance?: unknown; cec?: unknown };
  const config: DeviceConfig = { ...device.config };
  if ('maintenance' in body) config.maintenance = body.maintenance === true;
  if ('cec' in body) {
    const c = body.cec as { enabled?: unknown; on?: unknown; off?: unknown } | null;
    if (!c || c.enabled !== true) config.cec = { enabled: false };
    else {
      const hm = (v: unknown) => (typeof v === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? v.padStart(5, '0') : null);
      const on = hm(c.on);
      const off = hm(c.off);
      if (!on || !off || on === off) return Response.json({ error: 'CEC needs an on time and a different off time, like 06:00 and 23:00' }, { status: 400 });
      config.cec = { enabled: true, on, off };
    }
  }
  const [updated] = await db.update(devices).set({ config }).where(eq(devices.id, id)).returning();
  await invalidateDeviceCache(id);
  if ('maintenance' in body) await uncache('global', MAINTENANCE_CACHE);
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: session?.user?.email ?? undefined,
    action: 'device.config',
    targetType: 'device',
    targetId: id,
    metadata: { name: device.name, maintenance: config.maintenance ?? false, cec: config.cec ?? null },
  });
  return Response.json(updated, { headers: { 'Cache-Control': 'no-store' } });
}
