import { db } from '@/lib/db/client';
import { invalidateDisplayCache } from '@/lib/fleet';
import { uncache } from '@/lib/live/state';
import { displays } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
export async function POST(req: Request) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });

  const { name, location, orientation } = await req.json();
  if (!name?.trim()) return Response.json({ error: 'Name required' }, { status: 400 });

  const normalizedOrientation = orientation === 'landscape' ? 'landscape' : 'portrait';

  const [created] = await db
    .insert(displays)
    .values({
      tenantId: tenant.id,
      name: name.trim(),
      location: location?.trim() || null,
      orientation: normalizedOrientation,
    })
    .returning();
  // The cron's active-display list and the player route's display cache.
  await uncache('global', 'displays:active');
  await invalidateDisplayCache(created.id);

  return Response.json(created, { status: 201 });
}
