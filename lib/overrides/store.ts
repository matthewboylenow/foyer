import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { overrides, settings, type Override, type OverrideContent, type OverrideRecurrence } from '@/lib/db/schema';
import { conflictsWith, validRecurrence } from './schedule';
import { touchPubOverrides } from '@/lib/manifest/pointer';

/**
 * Database side of overrides: validation, conflict checks and the pointer
 * touch that makes a change reach the screens within a heartbeat.
 */

export interface OverrideInput {
  name: string;
  kind: 'slides' | 'collection' | 'url';
  content: OverrideContent;
  targetDisplays: string[];
  priority: number;
  startAt: Date | null;
  endAt: Date | null;
  recurrence: OverrideRecurrence | null;
  active: boolean;
}

export class OverrideConflict extends Error {
  constructor(public readonly names: string[]) {
    super(`Clashes with ${names.join(', ')}`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse and validate a request body into an OverrideInput, or return an error message. */
export function parseOverrideInput(body: Record<string, unknown>, displayIds: string[]): OverrideInput | string {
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
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
    } catch {
      return 'The web page address must start with https://';
    }
    const refreshMin = Number(body.refreshMin);
    content = { kind: 'url', url, refreshMin: Number.isFinite(refreshMin) && refreshMin >= 1 ? Math.min(1440, Math.round(refreshMin)) : 60 };
  } else {
    return 'Unknown override kind';
  }
  const targets = Array.isArray(body.targetDisplays) ? (body.targetDisplays as unknown[]).filter((x): x is string => typeof x === 'string' && displayIds.includes(x)) : [];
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

export async function tenantZone(tenantId: string): Promise<string> {
  const s = await db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId), columns: { timezone: true } });
  return s?.timezone || 'UTC';
}

/** Insert or update; refuses a same-priority clash (OverrideConflict). */
export async function saveOverride(tenantId: string, input: OverrideInput, by: string | null, id?: string): Promise<Override> {
  const [zone, others] = await Promise.all([tenantZone(tenantId), db.query.overrides.findMany({ where: eq(overrides.tenantId, tenantId) })]);
  const candidate = { id: id ?? 'new', name: input.name, priority: input.priority, startAt: input.startAt, endAt: input.endAt, recurrence: input.recurrence, active: input.active, endedAt: null, targetDisplays: input.targetDisplays, createdAt: new Date() };
  const clash = conflictsWith(candidate, others, zone);
  if (clash.length) throw new OverrideConflict(clash.map((o) => o.name));
  const values = { ...input, tenantId, updatedAt: new Date() };
  let row: Override | undefined;
  if (id) {
    [row] = await db.update(overrides).set({ ...values, endedAt: null }).where(and(eq(overrides.id, id), eq(overrides.tenantId, tenantId))).returning();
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
  if (row) await touchPubOverrides(tenantId).catch(() => {});
  return row ?? null;
}

export async function deleteOverride(tenantId: string, id: string): Promise<boolean> {
  const rows = await db.delete(overrides).where(and(eq(overrides.id, id), eq(overrides.tenantId, tenantId))).returning({ id: overrides.id });
  if (rows.length) await touchPubOverrides(tenantId).catch(() => {});
  return rows.length > 0;
}

export async function listOverrides(tenantId: string): Promise<Override[]> {
  return db.query.overrides.findMany({ where: eq(overrides.tenantId, tenantId), orderBy: (t, { desc }) => [desc(t.priority), desc(t.createdAt)] });
}
