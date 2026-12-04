/**
 * Display groups: a named set of a tenant's displays ("Lobby TVs",
 * "Church"). Slides and overrides target displays *or groups* through the
 * same `targetDisplays` list (ids are UUIDs, so the two never collide); a
 * group id in that list means "every display in the group right now".
 * Membership is resolved when a manifest version is computed (from the
 * publication pointer, which carries the tenant's group map), so changing
 * a group changes what every affected screen shows within a heartbeat and
 * no slide or override has to be edited.
 *
 * Pure helpers only (no database: this file is reachable from the edge
 * build through lib/overrides/schedule). The Neon reads are in groups.ts.
 */
import type { DisplayGroup } from '@/lib/db/schema';

/** group id → display ids (sorted). */
export type GroupMap = Record<string, string[]>;

/** The ids a display answers to: its own, then the groups it is in (sorted). */
export function idsForDisplay(displayId: string, groups: GroupMap | undefined | null): string[] {
  const g = Object.entries(groups ?? {})
    .filter(([, members]) => members.includes(displayId))
    .map(([id]) => id)
    .sort();
  return [displayId, ...g];
}

/** Does a target list (display and group ids; empty = everything) include this display? */
export function targetsInclude(targets: readonly string[] | null | undefined, displayIds: readonly string[]): boolean {
  const t = targets ?? [];
  return t.length === 0 || t.some((x) => displayIds.includes(x));
}

/** The displays a target list resolves to: null means "every display". */
export function expandTargets(targets: readonly string[] | null | undefined, groups: GroupMap | undefined | null): Set<string> | null {
  const t = targets ?? [];
  if (t.length === 0) return null;
  const out = new Set<string>();
  for (const x of t) {
    const members = groups?.[x];
    if (members) for (const m of members) out.add(m);
    else out.add(x);
  }
  return out;
}

/** Do two target lists share a display (either empty = all displays)? */
export function targetsOverlap(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined, groups: GroupMap | undefined | null): boolean {
  const ea = expandTargets(a, groups);
  const eb = expandTargets(b, groups);
  if (ea === null || eb === null) return true;
  for (const x of ea) if (eb.has(x)) return true;
  return false;
}

/** A stable, compact form of the tenant's groups for the publication pointer. */
export function groupMapOf(rows: Pick<DisplayGroup, 'id' | 'displayIds'>[]): GroupMap {
  const out: GroupMap = {};
  for (const r of [...rows].sort((x, y) => (x.id < y.id ? -1 : 1))) out[r.id] = [...new Set((r.displayIds as string[]) ?? [])].sort();
  return out;
}

/** The target list without `id`; unchanged (null) when nothing would be
 *  left, because an empty list means *every* screen and a delete must
 *  never widen what a slide or override reaches. The dangling id simply
 *  matches nothing ("a removed screen" in the admin). */
export function withoutTarget(targets: readonly string[] | null | undefined, id: string): string[] | null {
  const t = targets ?? [];
  if (!t.includes(id)) return null;
  const rest = t.filter((x) => x !== id);
  return rest.length === 0 ? null : rest;
}

/** A target list from a request body: strings among `allowed` (this
 *  tenant's display and group ids), deduplicated; anything else is dropped. */
export function cleanTargets(raw: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && allowed.includes(x)))];
}
