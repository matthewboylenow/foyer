import { and, eq } from 'drizzle-orm';
import { listGroups } from '@/lib/displays/groups';
import { getCurrentTenant } from '@/lib/tenant';
import { db } from '@/lib/db/client';
import { displays, media } from '@/lib/db/schema';
import { getSlidesByTenant, getCollectionsByTenant } from '@/lib/db/queries';
import { listOverrides, tenantZone } from '@/lib/overrides/store';
import { OverridesManager } from '@/components/admin/OverridesManager';

export const dynamic = 'force-dynamic';

export default async function OverridesPage() {
  const tenant = await getCurrentTenant();
  if (!tenant) return null;
  const [rows, displayRows, slideRows, collections, zone, groupRows, videoRows] = await Promise.all([
    listOverrides(tenant.id),
    db.query.displays.findMany({ where: eq(displays.tenantId, tenant.id), columns: { id: true, name: true } }),
    getSlidesByTenant(tenant.id),
    getCollectionsByTenant(tenant.id),
    tenantZone(tenant.id),
    listGroups(tenant.id),
    db.query.media.findMany({ where: and(eq(media.tenantId, tenant.id), eq(media.type, 'video')), orderBy: (t, { desc }) => [desc(t.uploadedAt)], columns: { id: true, blobUrl: true, filename: true, bytes: true, durationSec: true, sha256: true } }),
  ]);
  return (
    <div>
      <div className="mb-6">
        <h1 className="font-serif text-3xl font-bold text-navy leading-none">Overrides</h1>
        <p className="text-muted-foreground mt-1">
          Put something else on some screens for a while: an emergency notice, an event&apos;s slides every
          evening, a web page during Adoration. Overrides take effect within a minute, no publish needed, and
          the usual content comes back on its own when they end.
        </p>
      </div>
      <OverridesManager
        initial={rows.map(serialize)}
        displays={displayRows}
        groups={groupRows.map((g) => ({ id: g.id, name: g.name, displayIds: g.displayIds as string[] }))}
        slides={slideRows.map((s) => ({ id: s.id, title: s.title, templateType: s.templateType, active: s.active }))}
        collections={collections.map((c) => ({ id: c.id, name: c.name }))}
        videos={videoRows}
        zone={zone}
      />
    </div>
  );
}

function serialize(o: Awaited<ReturnType<typeof listOverrides>>[number]) {
  return {
    ...o,
    startAt: o.startAt ? new Date(o.startAt).toISOString() : null,
    endAt: o.endAt ? new Date(o.endAt).toISOString() : null,
    endedAt: o.endedAt ? new Date(o.endedAt).toISOString() : null,
    createdAt: new Date(o.createdAt).toISOString(),
    updatedAt: new Date(o.updatedAt).toISOString(),
  };
}
