import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displays } from '@/lib/db/schema';
import { parseOverrideInput, saveOverride, endOverride, deleteOverride, OverrideConflict } from '@/lib/overrides/store';

const NO_STORE = { 'Cache-Control': 'no-store' };

async function gate() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  const tenant = await getCurrentTenant();
  if (!tenant) return { error: Response.json({ error: 'No tenant' }, { status: 400 }) };
  return { session, tenant };
}

/** PATCH /api/overrides/<id> — full update, or `{ end: true }` to end it now. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await gate();
  if ('error' in g) return g.error;
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.end === true) {
    const row = await endOverride(g.tenant.id, id);
    if (!row) return Response.json({ error: 'Not found' }, { status: 404 });
    await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'override.end', targetType: 'override', targetId: id, metadata: { name: row.name } });
    return Response.json(row, { headers: NO_STORE });
  }
  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, g.tenant.id), columns: { id: true } })).map((d) => d.id);
  const input = parseOverrideInput(body, ids);
  if (typeof input === 'string') return Response.json({ error: input }, { status: 400 });
  try {
    const row = await saveOverride(g.tenant.id, input, g.session?.user?.email ?? null, id, { revive: body.revive === true });
    await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'override.update', targetType: 'override', targetId: id, metadata: { name: row.name, priority: row.priority } });
    return Response.json(row, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof OverrideConflict) return Response.json({ error: `Clashes with ${err.names.join(', ')} (same priority, overlapping time, shared screens).`, conflicts: err.names }, { status: 409 });
    if (err instanceof Error && err.message === 'Not found') return Response.json({ error: 'Not found' }, { status: 404 });
    if (err instanceof Error && /belong/.test(err.message)) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await gate();
  if ('error' in g) return g.error;
  const { id } = await params;
  const ok = await deleteOverride(g.tenant.id, id);
  if (!ok) return Response.json({ error: 'Not found' }, { status: 404 });
  await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'override.delete', targetType: 'override', targetId: id });
  return new Response(null, { status: 204 });
}
