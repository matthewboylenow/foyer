import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { invalidateDeviceCache } from '@/lib/devices/auth';
import { forgetDevice } from '@/lib/live/state';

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
