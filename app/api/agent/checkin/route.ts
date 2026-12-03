import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { devices } from '@/lib/db/schema';
import type { AgentInfo } from '@/lib/db/schema';
import { authenticateAgent, authFailureResponse } from '@/lib/devices/auth';
import { nextDeviceCommand } from '@/lib/devices/commands';
import { checkinDevice } from '@/lib/live/state';
import { sanitizeAgentInfo } from '@/lib/devices/vitals';
import { getDisplayCached } from '@/lib/fleet';
import { getPubRecord, versionDocFor, versionOf } from '@/lib/manifest/pointer';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/agent/checkin   Authorization: Bearer <agent token>
 * Body: AgentInfo (all optional).
 * Reply: { ok, command: { id, type, args, expiresAt } | null, config, serverTime, version }
 * `version` is the display's current manifest version, so the agent syncs
 * its media store only when it moved (no polling of the display route).
 *
 * The v2 agent's minute. Vitals go to the live store under the device;
 * the oldest unexpired command comes back and is marked delivered (the
 * agent acks received/running/done on /api/agent/ack). Neon is touched
 * only when the reported agent version differs from the stored one.
 */
export async function POST(req: Request) {
  const auth = await authenticateAgent(req);
  if ('error' in auth) return authFailureResponse(auth.error);
  const { device } = auth;
  const now = new Date();

  let info: AgentInfo = {};
  try {
    info = sanitizeAgentInfo((await req.json()) as Record<string, unknown>);
  } catch {
    // Empty or malformed body still counts as a check-in.
  }
  info.enrolled = true;

  const scope = { tenantId: device.tenantId, deviceId: device.id, displayId: device.displayId };
  let r;
  try {
    r = await checkinDevice(scope, info, now);
  } catch (err) {
    console.error('[agent/checkin] live store failed', err);
    return Response.json({ ok: false, command: null }, { headers: NO_STORE });
  }
  if (r.limited) return Response.json({ error: 'Too many check-ins' }, { status: 429, headers: NO_STORE });

  // Persist a changed agent version (the cached device row does not carry
  // it, so no cache invalidation is needed).
  if (info.agentVersion && info.agentVersion !== r.storedAgentVersion) {
    await db.update(devices).set({ agentVersion: info.agentVersion }).where(eq(devices.id, device.id)).catch(() => {});
  }

  const command = await nextDeviceCommand({ tenantId: device.tenantId, deviceId: device.id }, now);
  let version: string | null = null;
  try {
    const [display, pub] = await Promise.all([getDisplayCached(device.displayId), getPubRecord(device.tenantId)]);
    if (display && pub) version = versionOf(versionDocFor(display, pub, now));
  } catch {
    /* the agent falls back to its hourly safety sync */
  }
  return Response.json(
    {
      ok: true,
      command: command ? { id: command.id, type: command.type, args: command.args, expiresAt: command.expiresAt } : null,
      config: device.config,
      serverTime: now.toISOString(),
      version,
    },
    { headers: NO_STORE },
  );
}
