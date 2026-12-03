import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices, displayEvents } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { isAgentCommand } from '@/lib/fleet';
import { queueDeviceCommand } from '@/lib/devices/commands';

/**
 * POST /api/devices/[id]/command   Body: { command, args? }
 *
 * Admin-only. Queues a command for an enrolled device's agent; the agent
 * picks it up on its next check-in and acknowledges each step.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { id } = await params;
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'Not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { command?: unknown; args?: unknown };
  if (!isAgentCommand(body.command) || body.command === 'enroll') {
    return Response.json({ error: 'Unknown command' }, { status: 400 });
  }
  const device = await db.query.devices.findFirst({ where: and(eq(devices.id, id), eq(devices.tenantId, tenant.id)) });
  if (!device) return Response.json({ error: 'Not found' }, { status: 404 });

  const args: Record<string, string> = {};
  if (body.args && typeof body.args === 'object') {
    for (const [k, v] of Object.entries(body.args as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') args[k.slice(0, 32)] = String(v).slice(0, 200);
    }
  }
  if (body.command === 'rotate' && !['0', '90', '180', '270'].includes(args.degrees ?? '')) {
    return Response.json({ error: 'rotate needs degrees of 0, 90, 180 or 270' }, { status: 400 });
  }
  const by = session?.user?.email ?? null;
  const cmd = await queueDeviceCommand({ tenantId: tenant.id, deviceId: device.id }, body.command, by, args);
  if (body.command === 'rotate') {
    // The device's own setting survives updates; the agent applies it.
    await db.update(devices).set({ config: { ...device.config, rotation: Number(args.degrees) as 0 | 90 | 180 | 270 } }).where(eq(devices.id, device.id));
  }
  await db.insert(displayEvents).values({
    tenantId: tenant.id,
    displayId: device.displayId,
    kind: 'command',
    at: new Date(),
    meta: { command: body.command, by, deviceId: device.id, deviceName: device.name, commandId: cmd.id, args },
  });
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: by ?? undefined,
    action: `device.${body.command}`,
    targetType: 'device',
    targetId: device.id,
    metadata: { name: device.name, commandId: cmd.id, args },
  });
  return Response.json({ ok: true, command: cmd }, { headers: { 'Cache-Control': 'no-store' } });
}
