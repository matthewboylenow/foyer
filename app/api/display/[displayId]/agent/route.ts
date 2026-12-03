import { db } from '@/lib/db/client';
import { displays, displayEvents } from '@/lib/db/schema';
import type { AgentCommand, AgentInfo } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { getDisplayCached, invalidateDisplayCache } from '@/lib/fleet';
import { checkin, takeLegacyEnrollCode } from '@/lib/live/state';
import { sanitizeAgentInfo } from '@/lib/devices/vitals';
import { isAgentCommand } from '@/lib/fleet';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * POST /api/display/[displayId]/agent
 *
 * The Raspberry Pi agent (public/pi/foyer-agent.sh) checks in here every
 * minute with the device's vitals and picks up at most one queued command.
 *
 * Body: AgentInfo (all fields optional).
 * Reply: { ok: true, command: 'reboot' | 'reload' | 'screenshot' | 'update' | null }
 *
 * Legacy route (trust model: the display UUID). Enrolled devices use
 * /api/agent/* with a bearer token; this route stays for 30 days after
 * the devices release so a v1 agent keeps working and can be handed an
 * enrollment code.
 *
 * Vitals go to the live store, never to Neon, in one store command that
 * also hands out the queued command. Check-ins closer than twelve seconds
 * apart are refused. Neon is touched once per device: on the first
 * check-in the store has seen, which flips hardware to 'pi' and records
 * the install event for a new Pi, and hands over a command that was still
 * queued in the old Neon column when the live store took over.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ displayId: string }> },
) {
  const { displayId } = await params;
  const now = new Date();

  let info: AgentInfo = {};
  try {
    const body = (await req.json()) as Record<string, unknown>;
    info = sanitizeAgentInfo(body);
  } catch {
    // Empty or malformed body — still counts as a check-in.
  }

  // Recorded server-side; the legacy enrollment hand-over is bound to it.
  const remoteIp = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim();
  if (remoteIp) info.remoteIp = remoteIp.slice(0, 64);

  const existing = await getDisplayCached(displayId);
  if (!existing) return Response.json({ error: 'Unknown display' }, { status: 404, headers: NO_STORE });

  const scope = { tenantId: existing.tenantId, id: displayId };
  let r;
  try {
    r = await checkin(scope, info, now);
  } catch (err) {
    console.error('[agent] live store failed', err);
    return Response.json({ ok: false, command: null }, { headers: NO_STORE });
  }
  if (r.limited) return Response.json({ error: 'Too many check-ins' }, { status: 429, headers: NO_STORE });

  let command: AgentCommand | null = r.command?.command ?? null;
  if (r.first) {
    if (existing.hardware !== 'pi') {
      await db.update(displays).set({ hardware: 'pi', agentLastSeenAt: now }).where(eq(displays.id, displayId));
      await db.insert(displayEvents).values({
        tenantId: existing.tenantId,
        displayId,
        kind: 'agent_installed',
        at: now,
        meta: { hostname: info.hostname ?? null, model: info.model ?? null },
      });
      await invalidateDisplayCache(displayId);
    }
    // Hand over a command still queued in the old Neon column (the v1 path).
    command = command ?? (await handOverLegacyCommand(displayId));
  }

  // Hand an enrollment code to a Pi still on this legacy route: the v2
  // agent redeems it at /api/enroll and moves to the token routes. (A v1
  // agent logs "unknown command" and carries on; "update" it first.)
  if (!command) {
    const code = await takeLegacyEnrollCode(scope, { hostname: info.hostname, model: info.model, agentVersion: info.agentVersion, remoteIp: info.remoteIp });
    if (code) return Response.json({ ok: true, command: 'enroll', code }, { headers: NO_STORE });
  }
  return Response.json({ ok: true, command }, { headers: NO_STORE });
}

async function handOverLegacyCommand(displayId: string): Promise<AgentCommand | null> {
  try {
    const row = await db.query.displays.findFirst({ where: eq(displays.id, displayId), columns: { pendingCommand: true } });
    if (!row?.pendingCommand) return null;
    await db
      .update(displays)
      .set({ pendingCommand: null, pendingCommandAt: null, pendingCommandBy: null })
      .where(eq(displays.id, displayId));
    return isAgentCommand(row.pendingCommand) ? row.pendingCommand : null;
  } catch (err) {
    console.error('[agent] legacy command hand-over failed', err);
    return null;
  }
}
