/** Neon side of display groups; the pure helpers are in ./targets. */
import { eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { displayGroups, displays, overrides, slides } from '@/lib/db/schema';
import { touchPubOverrides } from '@/lib/manifest/pointer';
import type { DisplayGroup } from '@/lib/db/schema';
import { groupMapOf, withoutTarget, type GroupMap } from './targets';

export * from './targets';


export async function listGroups(tenantId: string): Promise<DisplayGroup[]> {
  return db.query.displayGroups.findMany({ where: eq(displayGroups.tenantId, tenantId), orderBy: (t, { asc }) => [asc(t.name)] });
}

export async function groupMapFor(tenantId: string): Promise<GroupMap> {
  return groupMapOf(await db.query.displayGroups.findMany({ where: eq(displayGroups.tenantId, tenantId), columns: { id: true, displayIds: true } }));
}

/** Drop an id (a deleted group or display) from every group's members and
 *  from every slide's and override's targets that keep at least one other
 *  target (see withoutTarget). */
export async function forgetTargetId(tenantId: string, id: string): Promise<void> {
  const rows = await db.query.slides.findMany({ where: sql`${slides.tenantId} = ${tenantId} and ${slides.targetDisplays} @> ${JSON.stringify([id])}::jsonb`, columns: { id: true, targetDisplays: true } });
  for (const r of rows) {
    const next = withoutTarget(r.targetDisplays as string[], id);
    if (next) await db.update(slides).set({ targetDisplays: next }).where(eq(slides.id, r.id));
  }
  const ov = await db.query.overrides.findMany({ where: sql`${overrides.tenantId} = ${tenantId} and ${overrides.targetDisplays} @> ${JSON.stringify([id])}::jsonb`, columns: { id: true, targetDisplays: true } });
  for (const r of ov) {
    const next = withoutTarget(r.targetDisplays as string[], id);
    if (next) await db.update(overrides).set({ targetDisplays: next, updatedAt: new Date() }).where(eq(overrides.id, r.id));
  }
  const gs = await db.query.displayGroups.findMany({ where: sql`${displayGroups.tenantId} = ${tenantId} and ${displayGroups.displayIds} @> ${JSON.stringify([id])}::jsonb`, columns: { id: true, displayIds: true } });
  for (const g of gs) {
    await db.update(displayGroups).set({ displayIds: ((g.displayIds as string[]) ?? []).filter((x) => x !== id), updatedAt: new Date() }).where(eq(displayGroups.id, g.id));
  }
}

/** Every id a slide or override target may name for this tenant: its displays and its groups. */
export async function targetIdsFor(tenantId: string): Promise<string[]> {
  const [d, g] = await Promise.all([
    db.query.displays.findMany({ where: eq(displays.tenantId, tenantId), columns: { id: true } }),
    db.query.displayGroups.findMany({ where: eq(displayGroups.tenantId, tenantId), columns: { id: true } }),
  ]);
  return [...d.map((x) => x.id), ...g.map((x) => x.id)];
}

const MAX_GROUPS = 50;

export function parseGroupInput(body: unknown, displayIds: string[], current?: Pick<DisplayGroup, 'name' | 'displayIds'>): { name: string; displayIds: string[] } | string {
  const b = (body && typeof body === 'object' ? body : {}) as { name?: unknown; displayIds?: unknown };
  const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60).trim() : current?.name ?? '';
  if (!name) return 'A name is required';
  const ids = Array.isArray(b.displayIds)
    ? [...new Set((b.displayIds as unknown[]).filter((x): x is string => typeof x === 'string' && displayIds.includes(x)))].sort()
    : [...((current?.displayIds as string[]) ?? [])];
  return { name, displayIds: ids };
}

export class GroupNameTaken extends Error {}

export async function saveGroup(tenantId: string, input: { name: string; displayIds: string[] }, id?: string): Promise<DisplayGroup> {
  const clash = await db.query.displayGroups.findFirst({ where: sql`${displayGroups.tenantId} = ${tenantId} and lower(${displayGroups.name}) = lower(${input.name})`, columns: { id: true } });
  if (clash && clash.id !== id) throw new GroupNameTaken(`A group named "${input.name}" already exists`);
  if (!id) {
    const n = await db.query.displayGroups.findMany({ where: eq(displayGroups.tenantId, tenantId), columns: { id: true } });
    if (n.length >= MAX_GROUPS) throw new Error(`At most ${MAX_GROUPS} groups`);
  }
  let row: DisplayGroup | undefined;
  try {
    if (id) [row] = await db.update(displayGroups).set({ ...input, updatedAt: new Date() }).where(sql`${displayGroups.id} = ${id} and ${displayGroups.tenantId} = ${tenantId}`).returning();
    else [row] = await db.insert(displayGroups).values({ ...input, tenantId }).returning();
  } catch (err) {
    // The unique index catches a concurrent create the check above missed.
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') throw new GroupNameTaken(`A group named "${input.name}" already exists`);
    throw err;
  }
  if (!row) throw new Error('Not found');
  // Membership is live: refresh the pointer so the next heartbeat of every
  // affected screen computes a new version.
  await touchPubOverrides(tenantId).catch((err) => console.error('[groups] pointer touch failed', err));
  return row;
}

export async function deleteGroup(tenantId: string, id: string): Promise<boolean> {
  const rows = await db.delete(displayGroups).where(sql`${displayGroups.id} = ${id} and ${displayGroups.tenantId} = ${tenantId}`).returning({ id: displayGroups.id });
  if (rows.length === 0) return false;
  await forgetTargetId(tenantId, id);
  await touchPubOverrides(tenantId).catch((err) => console.error('[groups] pointer touch failed', err));
  return true;
}
