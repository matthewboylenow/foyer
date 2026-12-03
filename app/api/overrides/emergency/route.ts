import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displays, slides } from '@/lib/db/schema';
import type { GeneralContent } from '@/lib/db/schema';
import { saveOverride, findConflicts, endOverride, newEmergencySource, type OverrideInput } from '@/lib/overrides/store';
import { getPubRecord } from '@/lib/manifest/pointer';

/**
 * POST /api/overrides/emergency — one form, on every screen now.
 * Body: { headline, body?, durationMin?, targetDisplays? }
 * Creates a General slide and an override at priority 100 that starts now
 * and ends after `durationMin` (default: until ended by hand). No publish
 * step: the screens change within a heartbeat.
 */
export async function POST(req: Request) {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json({ error: 'No tenant' }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { headline?: string; body?: string; durationMin?: number; targetDisplays?: string[] };
  const headline = (body.headline ?? '').trim().slice(0, 140);
  if (!headline) return Response.json({ error: 'A headline is required' }, { status: 400 });
  const text = typeof body.body === 'string' ? body.body.slice(0, 4000) : '';
  const now = new Date();
  const durationMin = Number(body.durationMin);
  const endAt = Number.isFinite(durationMin) && durationMin > 0 ? new Date(now.getTime() + Math.min(7 * 1440, durationMin) * 60_000) : null;

  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, tenant.id), columns: { id: true } })).map((d) => d.id);
  const targets = Array.isArray(body.targetDisplays) ? body.targetDisplays.filter((x) => ids.includes(x)) : [];
  // A new emergency replaces an emergency already up on the same screens;
  // any other priority-100 clash is reported before anything is written.
  const probe: OverrideInput = { name: `Emergency: ${headline}`, kind: 'slides', content: { kind: 'slides', slideIds: [] }, targetDisplays: targets, priority: 100, startAt: now, endAt, recurrence: null, active: true };
  const clashes = await findConflicts(tenant.id, probe, undefined, now);
  const keep = clashes.filter((c) => !(c.content.kind === 'slides' && c.content.emergency));
  if (keep.length) return Response.json({ error: `Clashes with ${keep.map((c) => c.name).join(', ')} (priority 100 on the same screens). End it first.`, conflicts: keep.map((c) => c.name) }, { status: 409 });
  for (const c of clashes) await endOverride(tenant.id, c.id, now);

  const content: GeneralContent = { templateType: 'general', headline, headlineSize: 'large', body: text ? `<p>${escapeHtml(text).replace(/\n+/g, '</p><p>')}</p>` : '', motionStyle: 'lineMask', textMode: 'light' };
  // Tagged so publishes skip it and ending the override retires it.
  const [slide] = await db.insert(slides).values({
    tenantId: tenant.id, templateType: 'general', title: `Emergency: ${headline}`, content, contentLandscape: content,
    scheduleType: 'evergreen', active: true, weight: 1, priority: false, targetDisplays: [], sourceId: newEmergencySource(),
    createdBy: session?.user?.email ?? null, updatedBy: session?.user?.email ?? null,
  }).returning();
  const row = await saveOverride(tenant.id, {
    name: `Emergency: ${headline}`, kind: 'slides', content: { kind: 'slides', slideIds: [slide.id], emergency: true }, targetDisplays: targets,
    priority: 100, startAt: now, endAt, recurrence: null, active: true,
  }, session?.user?.email ?? null);
  await logAudit({ tenantId: tenant.id, userId: session?.user?.id, userEmail: session?.user?.email ?? undefined, action: 'override.emergency', targetType: 'override', targetId: row.id, metadata: { headline, endAt: endAt?.toISOString() ?? null } });
  // Before a tenant's first publish there is no pointer for an override to
  // change; say so instead of promising screens.
  const live = !!(await getPubRecord(tenant.id).catch(() => null));
  return Response.json({ override: row, slideId: slide.id, live }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
