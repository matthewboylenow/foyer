import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { getPublishStatus } from '@/lib/publish';
import { db } from '@/lib/db/client';
import { displays } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { getPlayerLiveMany } from '@/lib/live/state';
import { getPubHistory, getPubRecord, versionDocFor, versionOf } from '@/lib/manifest/pointer';

/** GET /api/publish/status — what's on the screens vs. what's been edited. */
export async function GET() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });
  const status = await getPublishStatus(tenant.id);

  // Activation: which screens are on the version the pointer says they
  // should be on. From the live store; no extra Neon beyond the display list.
  const [pub, history, rows] = await Promise.all([
    getPubRecord(tenant.id),
    getPubHistory(tenant.id),
    db.query.displays.findMany({ where: eq(displays.tenantId, tenant.id), columns: { id: true, name: true, orientation: true, active: true } }),
  ]);
  const lives = await getPlayerLiveMany(rows.map((d) => ({ tenantId: tenant.id, id: d.id })));
  const now = new Date();
  const screens = rows.map((d, i) => {
    const expected = pub ? versionOf(versionDocFor(d, pub, now)) : null;
    const playing = lives[i]?.activeVersion ?? null;
    return { id: d.id, name: d.name, expected, playing, current: !!expected && playing === expected, online: !!lives[i] && now.getTime() - lives[i]!.lastBeat.getTime() < 150_000 };
  });
  return Response.json(
    {
      ...status,
      pointer: pub ? { snapshotId: pub.snapshotId, publishedAt: pub.publishedAt, publishedBy: pub.publishedBy, reason: pub.reason } : null,
      canRollBack: history.length > 0,
      rollbackTo: history[0] ? { publishedAt: history[0].publishedAt, publishedBy: history[0].publishedBy } : null,
      screens,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
