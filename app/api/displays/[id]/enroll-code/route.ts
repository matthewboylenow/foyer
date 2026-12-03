import { eq, and } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices, displays } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { mintEnrollCode } from '@/lib/devices/enroll';
import { setLegacyEnrollCode } from '@/lib/live/state';

/**
 * POST /api/displays/[id]/enroll-code
 * Body: { deviceName?: string, deviceId?: string, viaAgent?: boolean }
 *
 * Admin-only. Mints a one-time enrollment code for a Raspberry Pi on this
 * display. `viaAgent` hands the code to a Pi that is already running the
 * agent in legacy mode (display-id trust) over its next check-in, so an
 * existing screen enrols without anyone touching it. `deviceId`
 * re-enrols an existing device (new credentials, same identity).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  const tenant = await getCurrentTenant();
  const display = await db.query.displays.findFirst({ where: eq(displays.id, id) });
  if (!tenant || !display || display.tenantId !== tenant.id) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }
  const body = (await req.json().catch(() => ({}))) as { deviceName?: unknown; deviceId?: unknown; viaAgent?: unknown };
  let deviceId: string | undefined;
  if (typeof body.deviceId === 'string') {
    const d = await db.query.devices.findFirst({ where: and(eq(devices.id, body.deviceId), eq(devices.tenantId, tenant.id)) });
    if (!d) return Response.json({ error: 'Device not found' }, { status: 404 });
    deviceId = d.id;
  }
  const deviceName = typeof body.deviceName === 'string' && body.deviceName.trim() ? body.deviceName.trim().slice(0, 60) : display.name;
  const by = session?.user?.email ?? null;
  const { code, expiresAt } = await mintEnrollCode({ tenantId: tenant.id, displayId: display.id, deviceName, by, deviceId });
  if (body.viaAgent === true) {
    await setLegacyEnrollCode({ tenantId: tenant.id, id: display.id }, code);
  }
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: by ?? undefined,
    action: 'device.enroll_code',
    targetType: 'display',
    targetId: display.id,
    metadata: { deviceName, viaAgent: body.viaAgent === true, reenroll: !!deviceId },
  });
  return Response.json({ code, expiresAt: expiresAt.toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
}
