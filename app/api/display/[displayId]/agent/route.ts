import { db } from '@/lib/db/client';
import { displays, displayEvents } from '@/lib/db/schema';
import type { AgentCommand, AgentInfo } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { getDisplayCached, invalidateDisplayCache } from '@/lib/fleet';
import { checkin } from '@/lib/live/state';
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
 * Trust model today: the display UUID. Bearer tokens per device and the
 * full command state machine (ids, expiry, acks) are PR 2; this route
 * keeps the v1 agent working unchanged until then.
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
    info = sanitize(body);
  } catch {
    // Empty or malformed body — still counts as a check-in.
  }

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

/** Keep only known keys, coerce types, and cap string lengths. */
function sanitize(body: Record<string, unknown>): AgentInfo {
  const str = (k: string, max = 120) =>
    typeof body[k] === 'string' ? (body[k] as string).slice(0, max) : undefined;
  const num = (k: string) => {
    const v = body[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return undefined;
  };
  const bool = (k: string) => {
    const v = body[k];
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return undefined;
  };
  const out: AgentInfo = {
    agentVersion: str('agentVersion', 32),
    hostname: str('hostname'),
    ip: str('ip', 64),
    model: str('model'),
    os: str('os'),
    uptimeSec: num('uptimeSec'),
    cpuTempC: num('cpuTempC'),
    memUsedPct: num('memUsedPct'),
    diskUsedPct: num('diskUsedPct'),
    chromiumRunning: bool('chromiumRunning'),
    throttled: str('throttled', 32),
  };
  // Drop undefined keys so the hash stays tidy.
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as AgentInfo;
}
