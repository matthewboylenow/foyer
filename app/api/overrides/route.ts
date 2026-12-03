import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displays } from '@/lib/db/schema';
import { listOverrides, parseOverrideInput, saveOverride, OverrideConflict } from '@/lib/overrides/store';

const NO_STORE = { 'Cache-Control': 'no-store' };

async function gate() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  const tenant = await getCurrentTenant();
  if (!tenant) return { error: Response.json({ error: 'No tenant' }, { status: 400 }) };
  return { session, tenant };
}

/** GET /api/overrides — every override of the tenant, highest priority first. */
export async function GET() {
  const g = await gate();
  if ('error' in g) return g.error;
  return Response.json(await listOverrides(g.tenant.id), { headers: NO_STORE });
}

/** POST /api/overrides — create. 409 with the clashing names on a same-priority overlap. */
export async function POST(req: Request) {
  const g = await gate();
  if ('error' in g) return g.error;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, g.tenant.id), columns: { id: true } })).map((d) => d.id);
  const input = parseOverrideInput(body, ids);
  if (typeof input === 'string') return Response.json({ error: input }, { status: 400 });
  try {
    const row = await saveOverride(g.tenant.id, input, g.session?.user?.email ?? null);
    await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'override.create', targetType: 'override', targetId: row.id, metadata: { name: row.name, priority: row.priority, kind: row.kind } });
    return Response.json(row, { status: 201, headers: NO_STORE });
  } catch (err) {
    if (err instanceof OverrideConflict) return Response.json({ error: `Clashes with ${err.names.join(', ')} (same priority, overlapping time, shared screens). Change the priority or the times.`, conflicts: err.names }, { status: 409 });
    if (err instanceof Error && /belong/.test(err.message)) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
}
