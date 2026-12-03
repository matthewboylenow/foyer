import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { mintEnrollCode } from '@/lib/devices/enroll';
import { queueDeviceCommand } from '@/lib/devices/commands';

/**
 * POST /api/devices/[id]/rotate
 *
 * Rotate a device's credentials without touching it: mint a re-enrolment
 * code for this device and hand it over on the device's own authenticated
 * command channel. The agent redeems it, which bumps the key version and
 * issues fresh credentials; the old ones keep working for the grace
 * period so nothing is locked out mid-flight.
 */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'Not found' }, { status: 404 });
  const device = await db.query.devices.findFirst({ where: and(eq(devices.id, id), eq(devices.tenantId, tenant.id)) });
  if (!device) return Response.json({ error: 'Not found' }, { status: 404 });
  const by = session?.user?.email ?? null;
  const { code } = await mintEnrollCode({ tenantId: tenant.id, displayId: device.displayId, deviceName: device.name, by, deviceId: device.id });
  const cmd = await queueDeviceCommand({ tenantId: tenant.id, deviceId: device.id }, 'enroll', by, { code });
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: by ?? undefined,
    action: 'device.rotate',
    targetType: 'device',
    targetId: id,
    metadata: { name: device.name, commandId: cmd.id },
  });
  return Response.json({ ok: true, commandId: cmd.id }, { headers: { 'Cache-Control': 'no-store' } });
}
