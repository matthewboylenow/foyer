import { eq } from 'drizzle-orm';
import { cleanTargets, targetIdsFor } from '@/lib/displays/groups';
import { db } from '@/lib/db/client';
import { afterSlideWrite } from '@/lib/overrides/store';
import { slides } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { logAudit } from '@/lib/auth/session';
import { getCurrentTenant } from '@/lib/tenant';
import { publishPlaylist } from '@/lib/publish';
export async function GET() {
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json([]);
  const all = await db.query.slides.findMany({ where: eq(slides.tenantId, tenant.id) });
  return Response.json(all);
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });

  const body = await req.json();
  const {
    title,
    templateType,
    content,
    contentLandscape,
    scheduleType,
    startAt,
    endAt,
    active,
    weight,
    durationOverrideSec,
    collectionId,
    targetDisplays,
    priority,
    pin,
  } = body;

  // A video loop is made by a video override, never authored as a slide.
  if (templateType === 'video_loop') return Response.json({ error: 'Use a video override for a full-screen video' }, { status: 400 });

  // A slide must be authored in at least one orientation. Either content is
  // a populated object, or contentLandscape is. Empty {} = unauthored for
  // that side.
  const portraitAuthored =
    content && typeof content === 'object' && Object.keys(content).length > 0;
  const landscapeAuthored =
    contentLandscape &&
    typeof contentLandscape === 'object' &&
    Object.keys(contentLandscape).length > 0;
  if (!portraitAuthored && !landscapeAuthored) {
    return Response.json(
      { error: 'Slide must have content for at least one orientation' },
      { status: 400 },
    );
  }

  const [created] = await db
    .insert(slides)
    .values({
      tenantId: tenant.id,
      title,
      templateType,
      content: portraitAuthored ? content : {},
      contentLandscape: landscapeAuthored ? contentLandscape : null,
      scheduleType: scheduleType ?? 'evergreen',
      startAt: startAt ? new Date(startAt) : null,
      endAt: endAt ? new Date(endAt) : null,
      active: active ?? true,
      weight: weight ?? 1,
      priority: priority === true,
      pin: pin === 'start' || pin === 'end' ? pin : null,
      durationOverrideSec: durationOverrideSec ?? null,
      collectionId: collectionId ?? null,
      targetDisplays: cleanTargets(targetDisplays, await targetIdsFor(tenant.id)),
      createdBy: session?.user?.email ?? null,
      updatedBy: session?.user?.email ?? null,
    })
    .returning();

  await logAudit({
    tenantId: tenant.id,
    userId: session?.user?.id,
    userEmail: session?.user?.email ?? undefined,
    action: 'slide.create',
    targetType: 'slide',
    targetId: created.id,
    metadata: {
      title: created.title,
      templateType: created.templateType,
      collectionId: created.collectionId ?? null,
    },
  });

  // A takeover must not wait for a publish click.
  if (created.priority && created.active) {
    await publishPlaylist(tenant.id, session?.user?.email ?? null, 'takeover');
  }

  await afterSlideWrite(tenant.id);

  return Response.json(created, { status: 201 });
}
