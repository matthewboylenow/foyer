import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displays } from '@/lib/db/schema';
import { listGroups, parseGroupInput, saveGroup, GroupNameTaken } from '@/lib/displays/groups';

const NO_STORE = { 'Cache-Control': 'no-store' };

async function gate() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') return { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) };
  const tenant = await getCurrentTenant();
  if (!tenant) return { error: Response.json({ error: 'No tenant' }, { status: 400 }) };
  return { session, tenant };
}

/** GET /api/display-groups — the tenant's groups, by name. */
export async function GET() {
  const g = await gate();
  if ('error' in g) return g.error;
  return Response.json(await listGroups(g.tenant.id), { headers: NO_STORE });
}

/** POST /api/display-groups — create { name, displayIds }. Unknown display ids are dropped. */
export async function POST(req: Request) {
  const g = await gate();
  if ('error' in g) return g.error;
  const body = await req.json().catch(() => ({}));
  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, g.tenant.id), columns: { id: true } })).map((d) => d.id);
  const input = parseGroupInput(body, ids);
  if (typeof input === 'string') return Response.json({ error: input }, { status: 400 });
  try {
    const row = await saveGroup(g.tenant.id, input);
    await logAudit({ tenantId: g.tenant.id, userId: g.session?.user?.id, userEmail: g.session?.user?.email ?? undefined, action: 'group.create', targetType: 'display_group', targetId: row.id, metadata: { name: row.name, displays: row.displayIds.length } });
    return Response.json(row, { status: 201, headers: NO_STORE });
  } catch (err) {
    if (err instanceof GroupNameTaken) return Response.json({ error: err.message }, { status: 409 });
    if (err instanceof Error && /At most/.test(err.message)) return Response.json({ error: err.message }, { status: 400 });
    throw err;
  }
}
