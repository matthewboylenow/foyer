import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { groupMapFor } from '@/lib/displays/groups';
import { collections, overrides, settings, slides, type Override, type OverrideContent, type OverrideRecurrence, media } from '@/lib/db/schema';
import { inArray, like } from 'drizzle-orm';
import { conflictsWith, validRecurrence } from './schedule';
import { touchPubOverrides } from '@/lib/manifest/pointer';

/**
 * Database side of overrides: validation, conflict checks and the pointer
 * touch that makes a change reach the screens within a heartbeat.
 */

export interface OverrideInput {
  name: string;
  kind: 'slides' | 'collection' | 'url' | 'video';
  content: OverrideContent;
  targetDisplays: string[];
  priority: number;
  startAt: Date | null;
  endAt: Date | null;
  recurrence: OverrideRecurrence | null;
  active: boolean;
}

/** Prefix of `slides.sourceId` for a slide the emergency form created
 *  (`emergency:<random>`, unique per notice because of the tenant/sourceId
 *  index). Publishes skip these; they live and die with their override. */
export const EMERGENCY_SOURCE_PREFIX = 'emergency:';
export const newEmergencySource = () => `${EMERGENCY_SOURCE_PREFIX}${crypto.randomUUID()}`;

export class OverrideConflict extends Error {
  constructor(public readonly names: string[]) {
    super(`Clashes with ${names.join(', ')}`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse and validate a request body into an OverrideInput, or return an error message. */
/** `targetIds` are the ids a target may name: the tenant's displays and groups. */
export function parseOverrideInput(body: Record<string, unknown>, targetIds: string[]): OverrideInput | string {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
  if (!name) return 'A name is required';
  const kind = body.kind;
  let content: OverrideContent;
  if (kind === 'slides') {
    const ids = Array.isArray(body.slideIds) ? (body.slideIds as unknown[]).filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [];
    if (ids.length === 0) return 'Choose at least one slide';
    content = { kind: 'slides', slideIds: [...new Set(ids)].slice(0, 50) };
  } else if (kind === 'collection') {
    if (typeof body.collectionId !== 'string' || !UUID.test(body.collectionId)) return 'Choose a collection';
    content = { kind: 'collection', collectionId: body.collectionId };
  } else if (kind === 'url') {
    const checked = checkWebPageUrl(typeof body.url === 'string' ? body.url : '');
    if ('error' in checked) return checked.error;
    const refreshMin = Number(body.refreshMin);
    content = { kind: 'url', url: checked.url, refreshMin: Number.isFinite(refreshMin) && refreshMin >= 1 ? Math.min(1440, Math.round(refreshMin)) : 60 };
  } else if (kind === 'video') {
    if (typeof body.mediaId !== 'string' || !UUID.test(body.mediaId)) return 'Choose an uploaded video';
    content = { kind: 'video', mediaId: body.mediaId, muted: body.muted === undefined ? true : !!body.muted, fit: body.fit === 'cover' ? 'cover' : 'contain' };
  } else {
    return 'Unknown override kind';
  }
  const targets = Array.isArray(body.targetDisplays) ? [...new Set((body.targetDisplays as unknown[]).filter((x): x is string => typeof x === 'string' && targetIds.includes(x)))] : [];
  const priority = Number(body.priority);
  const startAt = body.startAt ? new Date(body.startAt as string) : null;
  const endAt = body.endAt ? new Date(body.endAt as string) : null;
  if ((startAt && Number.isNaN(startAt.getTime())) || (endAt && Number.isNaN(endAt.getTime()))) return 'Bad date';
  if (startAt && endAt && endAt <= startAt) return 'The end must be after the start';
  let recurrence: OverrideRecurrence | null = null;
  if (body.recurrence) {
    if (!validRecurrence(body.recurrence)) return 'The weekly rule needs days and a start and end time';
    const r = body.recurrence as OverrideRecurrence;
    recurrence = { days: [...new Set(r.days)].sort(), start: r.start, end: r.end };
  }
  return {
    name, kind, content, targetDisplays: targets,
    priority: Number.isFinite(priority) ? Math.min(100, Math.max(1, Math.round(priority))) : 50,
    startAt, endAt, recurrence, active: body.active === undefined ? true : !!body.active,
  };
}

/**
 * A web page a screen may show: https only, at most 2000 characters, and
 * never this app itself (a frame of the admin or of another display is a
 * recipe for a sandbox escape or a display-in-display loop).
 */
export function checkWebPageUrl(raw: string): { url: string } | { error: string } {
  const url = raw.trim();
  if (url.length > 2000) return { error: 'That address is too long' };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { error: 'The web page address must start with https://' };
  }
  if (u.protocol !== 'https:') return { error: 'The web page address must start with https://' };
  const own = [process.env.NEXT_PUBLIC_APP_URL, process.env.AUTH_URL].filter((x): x is string => !!x).map((x) => { try { return new URL(x).host; } catch { return ''; } });
  if (own.includes(u.host)) return { error: 'A screen cannot show this app itself; point it at the parish site or the Prayer Wall' };
  return { url: u.href };
}

/** Refuse content that points at nothing of this tenant's. */
export async function checkContentOwnership(tenantId: string, content: OverrideContent): Promise<string | null> {
  if (content.kind === 'video') {
    const row = await db.query.media.findFirst({ where: and(eq(media.id, content.mediaId), eq(media.tenantId, tenantId)), columns: { id: true, type: true, sha256: true } });
    if (!row) return 'That video does not belong to this parish';
    if (row.type !== 'video') return 'That file is not a video';
    if (!row.sha256) return 'That video has no checksum yet; upload it again through the override form';
    return null;
  }
  if (content.kind === 'slides') {
    const rows = await db.query.slides.findMany({ where: and(eq(slides.tenantId, tenantId), inArray(slides.id, content.slideIds)), columns: { id: true } });
    if (rows.length === 0) return 'None of those slides belongs to this parish';
    const owned = new Set(rows.map((r) => r.id));
    content.slideIds = content.slideIds.filter((id) => owned.has(id));
    return null;
  }
  if (content.kind === 'collection') {
    const row = await db.query.collections.findFirst({ where: and(eq(collections.tenantId, tenantId), eq(collections.id, content.collectionId)), columns: { id: true } });
    return row ? null : 'That collection does not belong to this parish';
  }
  return null;
}

export async function tenantZone(tenantId: string): Promise<string> {
  const s = await db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId), columns: { timezone: true } });
  return s?.timezone || 'UTC';
}

/** Insert or update; refuses a same-priority clash (OverrideConflict). */
/** The overrides `input` would clash with (same priority, overlap, shared screens). */
export async function findConflicts(tenantId: string, input: OverrideInput, id?: string, now = new Date()): Promise<Override[]> {
  const [zone, others, groups] = await Promise.all([tenantZone(tenantId), db.query.overrides.findMany({ where: eq(overrides.tenantId, tenantId) }), groupMapFor(tenantId)]);
  const candidate = { id: id ?? 'new', name: input.name, priority: input.priority, startAt: input.startAt, endAt: input.endAt, recurrence: input.recurrence, active: input.active, endedAt: null, targetDisplays: input.targetDisplays, createdAt: now };
  return conflictsWith(candidate, others, zone, now, groups);
}

/** Insert or update; refuses a same-priority clash (OverrideConflict) and
 *  content that is not this tenant's. Editing an ended override keeps it
 *  ended unless `revive` is set. */
export async function saveOverride(tenantId: string, input: OverrideInput, by: string | null, id?: string, opts: { revive?: boolean } = {}): Promise<Override> {
  const owner = await checkContentOwnership(tenantId, input.content);
  if (owner) throw new Error(owner);
  const clash = await findConflicts(tenantId, input, id);
  if (clash.length) throw new OverrideConflict(clash.map((o) => o.name));
  const values = { ...input, tenantId, updatedAt: new Date() };
  let row: Override | undefined;
  if (id) {
    [row] = await db.update(overrides).set(opts.revive ? { ...values, endedAt: null } : values).where(and(eq(overrides.id, id), eq(overrides.tenantId, tenantId))).returning();
  } else {
    [row] = await db.insert(overrides).values({ ...values, createdBy: by }).returning();
  }
  if (!row) throw new Error('Not found');
  await touchPubOverrides(tenantId).catch((err) => console.error('[overrides] pointer touch failed', err));
  return row;
}

/** "End now": over from this instant, whatever the window said. */
export async function endOverride(tenantId: string, id: string, now = new Date()): Promise<Override | null> {
  const [row] = await db.update(overrides).set({ endedAt: now, updatedAt: now }).where(and(eq(overrides.id, id), eq(overrides.tenantId, tenantId))).returning();
  if (row) {
    await retireEmergencySlides(tenantId, row, now);
    await touchPubOverrides(tenantId).catch(() => {});
  }
  return row ?? null;
}

/** An emergency's slide goes with it: deactivated, so it never enters a publish or the grid as live content. */
async function retireEmergencySlides(tenantId: string, o: Override, now: Date): Promise<void> {
  if (o.content.kind !== 'slides' || !o.content.emergency || o.content.slideIds.length === 0) return;
  await db.update(slides).set({ active: false, updatedAt: now }).where(and(eq(slides.tenantId, tenantId), inArray(slides.id, o.content.slideIds), like(slides.sourceId, `${EMERGENCY_SOURCE_PREFIX}%`)));
}

export async function deleteOverride(tenantId: string, id: string): Promise<boolean> {
  const rows = await db.delete(overrides).where(and(eq(overrides.id, id), eq(overrides.tenantId, tenantId))).returning();
  if (rows.length) {
    await retireEmergencySlides(tenantId, rows[0], new Date());
    await touchPubOverrides(tenantId).catch(() => {});
  }
  return rows.length > 0;
}

/** Any write to slides may change what an override shows; cheap when the
 *  tenant has no overrides (one small read). */
export async function afterSlideWrite(tenantId: string): Promise<void> {
  await touchPubOverrides(tenantId).catch((err) => console.error('[overrides] touch after slide write failed', err));
}

export async function listOverrides(tenantId: string): Promise<Override[]> {
  return db.query.overrides.findMany({ where: eq(overrides.tenantId, tenantId), orderBy: (t, { desc }) => [desc(t.priority), desc(t.createdAt)] });
}
