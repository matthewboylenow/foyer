import { and, eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displayGroups, displays } from '@/lib/db/schema';
import { parseGroupInput, saveGroup, deleteGroup, GroupNameTaken } from '@/lib/displays/groups';

const NO_STORE = { 'Cache-Control': 'no-store' };

async function gate() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  const tenant = await getCurrentTenant();
  if (!tenant) return { error: Response.json({ error: 'No tenant' }, { status: 400 }) };
  return { session, tenant };
}

/** PATCH /api/display-groups/<id> — rename and/or set members { name?, displayIds? }. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await gate();
  if ('error' in g) return g.error;
  const { id } = await params;
  const current = await db.query.displayGroups.findFirst({ where: and(eq(displayGroups.id, id), eq(displayGroups.tenantId, g.tenant.id)) });
  if (!current) return Response.json({ error: 'Not found' }, { status: 404 });
  const body = await req.json().catch(() => ({}));
  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, g.tenant.id), columns: { id: true } })).map((d) => d.id);
  const input = parseGroupInput(body, ids, current);
  if (typeof input === 'string') return Response.json({ error: input }, { status: 400 });
  try {
    const row = await saveGroup(g.tenant.id, input, id);
    await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'group.update', targetType: 'display_group', targetId: id, metadata: { name: row.name, displays: row.displayIds.length } });
    return Response.json(row, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof GroupNameTaken) return Response.json({ error: err.message }, { status: 409 });
    throw err;
  }
}

/** DELETE /api/display-groups/<id> — the group goes; slides and overrides that
 *  named it keep their other targets, and one that named only this group keeps
 *  the dangling id (it then shows nowhere until re-aimed; a delete never widens). */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await gate();
  if ('error' in g) return g.error;
  const { id } = await params;
  const ok = await deleteGroup(g.tenant.id, id);
  if (!ok) return Response.json({ error: 'Not found' }, { status: 404 });
  await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'group.delete', targetType: 'display_group', targetId: id });
  return new Response(null, { status: 204 });
}
