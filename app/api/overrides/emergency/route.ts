import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { logAudit } from '@/lib/auth/session';
import { db } from '@/lib/db/client';
import { displays, slides } from '@/lib/db/schema';
import type { GeneralContent } from '@/lib/db/schema';
import { saveOverride } from '@/lib/overrides/store';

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

  const content: GeneralContent = { templateType: 'general', headline, headlineSize: 'large', body: text ? `<p>${escapeHtml(text).replace(/\n+/g, '</p><p>')}</p>` : '', motionStyle: 'lineMask', textMode: 'light' };
  const [slide] = await db.insert(slides).values({
    tenantId: tenant.id, templateType: 'general', title: `Emergency: ${headline}`, content, contentLandscape: content,
    scheduleType: 'evergreen', active: true, weight: 1, priority: false, targetDisplays: [], createdBy: session?.user?.email ?? null, updatedBy: session?.user?.email ?? null,
  }).returning();
  const ids = (await db.query.displays.findMany({ where: eq(displays.tenantId, tenant.id), columns: { id: true } })).map((d) => d.id);
  const targets = Array.isArray(body.targetDisplays) ? body.targetDisplays.filter((x) => ids.includes(x)) : [];
  const row = await saveOverride(tenant.id, {
    name: `Emergency: ${headline}`, kind: 'slides', content: { kind: 'slides', slideIds: [slide.id] }, targetDisplays: targets,
    priority: 100, startAt: now, endAt, recurrence: null, active: true,
  }, session?.user?.email ?? null);
  await logAudit({ tenantId: tenant.id, userId: session?.user?.id, userEmail: session?.user?.email ?? undefined, action: 'override.emergency', targetType: 'override', targetId: row.id, metadata: { headline, endAt: endAt?.toISOString() ?? null } });
  return Response.json({ override: row, slideId: slide.id }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}
