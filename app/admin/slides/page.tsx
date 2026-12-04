import { Suspense } from 'react';
import { getCurrentTenant } from '@/lib/tenant';
import { getSlidesByTenantWithMedia, getCollectionsByTenant, getDisplaysByTenant } from '@/lib/db/queries';
import { listGroups } from '@/lib/displays/groups';
import { SlideGrid } from '@/components/admin/SlideGrid';
import { SlideGridSkeleton } from '@/components/admin/SlideGridSkeleton';
import { PublishBar } from '@/components/admin/PublishBar';

export default async function SlidesPage() {
  const tenant = await getCurrentTenant();
  const [slides, collections, displays, groupRows] = await Promise.all([
    tenant ? getSlidesByTenantWithMedia(tenant.id) : [],
    tenant ? getCollectionsByTenant(tenant.id) : [],
    tenant ? getDisplaysByTenant(tenant.id) : [],
    tenant ? listGroups(tenant.id) : [],
  ]);

  return (
    <div>
      <div className="mb-6">
        <h1 className="font-serif text-3xl font-bold text-navy leading-none">Slides</h1>
      </div>
      <div className="mb-6">
        <PublishBar />
      </div>
      <Suspense fallback={<SlideGridSkeleton />}>
        <SlideGrid
          slides={slides}
          collections={collections}
          displays={displays.map((d) => ({ id: d.id, name: d.name }))}
          groups={groupRows.map((g) => ({ id: g.id, name: g.name, displayIds: g.displayIds as string[] }))}
        />
      </Suspense>
    </div>
  );
}
