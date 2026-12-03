import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices, displays } from '@/lib/db/schema';
import { queueDeviceCommand } from '@/lib/devices/commands';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { isAgentCommand, queueCommand } from '@/lib/fleet';
import { requestReload } from '@/lib/live/state';

/**
 * POST /api/displays/[id]/command   Body: { command: 'reboot' | 'reload' | 'screenshot' | 'update' }
 *
 * Admin-only. Queues one command for the display's Pi agent (picked up on
 * its next check-in, within a minute). 'reload' also works on non-Pi
 * hardware because the browser player honors it via the heartbeat reply.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const tenant = await getCurrentTenant();
  const body = (await req.json().catch(() => ({}))) as { command?: unknown };
  // Display-level commands are the simple ones; rotate (needs degrees) and
  // enroll (needs a code) are per device.
  if (!isAgentCommand(body.command) || body.command === 'rotate' || body.command === 'enroll') {
    return Response.json({ error: 'Unknown command' }, { status: 400 });
  }
  const command = body.command;

  const display = await db.query.displays.findFirst({ where: eq(displays.id, id) });
  if (!tenant || !display || display.tenantId !== tenant.id) {
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  const by = session?.user?.email ?? null;
  // Enrolled Pis read their own queues; the display-level slot is only for
  // the legacy agent and for browser reloads.
  const enrolled = await db.query.devices.findMany({ where: eq(devices.displayId, display.id) });
  const pis = enrolled.filter((dv) => dv.kind === 'pi');
  if (pis.length > 0) {
    await Promise.all(pis.map((dv) => queueDeviceCommand({ tenantId: dv.tenantId, deviceId: dv.id }, command, by)));
    // Browser players on the same display reload via the heartbeat flag.
    if (command === 'reload') await requestReload({ tenantId: display.tenantId, id: display.id });
  } else {
    await queueCommand(display, command, by);
  }

  if (tenant) {
    await logAudit({
      tenantId: tenant.id,
      userId: session?.user?.id,
      userEmail: by ?? undefined,
      action: `display.${body.command}`,
      targetType: 'display',
      targetId: id,
      metadata: { name: display.name },
    });
  }

  return Response.json({ ok: true, command: body.command }, { headers: { 'Cache-Control': 'no-store' } });
}
