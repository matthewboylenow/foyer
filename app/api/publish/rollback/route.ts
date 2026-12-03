import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { rollbackPub } from '@/lib/manifest/pointer';

/**
 * POST /api/publish/rollback — point the screens back at the previous
 * publish. The snapshot is still in Neon and its manifests are still on
 * the CDN, so this is a pointer move: screens switch within a heartbeat.
 * Staged edits in the admin are untouched; publish again to go forward.
 */
export async function POST() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });
  const record = await rollbackPub(tenant.id);
  if (!record) return Response.json({ error: 'Nothing to roll back to' }, { status: 409 });
  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: session?.user?.email ?? undefined,
    action: 'playlist.rollback',
    targetType: 'snapshot',
    targetId: record.snapshotId,
    metadata: { publishedAt: record.publishedAt, publishedBy: record.publishedBy },
  });
  return Response.json({ ok: true, publishedAt: record.publishedAt, publishedBy: record.publishedBy }, { headers: { 'Cache-Control': 'no-store' } });
}
