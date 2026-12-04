import type { Override, OverrideRecurrence } from '@/lib/db/schema';
import { targetsOverlap, type GroupMap } from '@/lib/displays/targets';

/**
 * Pure scheduling logic for overrides: when is one in effect, which one
 * wins, where do the version boundaries fall, and do two of them clash.
 * No database here, so every rule is unit-tested in isolation.
 */

export type OverrideLike = Pick<Override, 'id' | 'priority' | 'startAt' | 'endAt' | 'recurrence' | 'active' | 'endedAt' | 'targetDisplays' | 'createdAt'> & { name?: string };

/**
 * The schedule of one active override, as kept in the pointer record so a
 * heartbeat can decide "which override is on this screen right now" with
 * no database (dates as ISO strings; JSON-safe).
 */
export interface CompactOverride {
  id: string;
  priority: number;
  targetDisplays: string[];
  startAt: string | null;
  endAt: string | null;
  endedAt: string | null;
  recurrence: OverrideRecurrence | null;
  createdAt: string;
}

export function compactOverride(o: OverrideLike): CompactOverride {
  const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
  return {
    id: o.id, priority: o.priority, targetDisplays: [...((o.targetDisplays as string[] | null) ?? [])].sort(),
    startAt: iso(o.startAt), endAt: iso(o.endAt), endedAt: iso(o.endedAt),
    recurrence: validRecurrence(o.recurrence) ? o.recurrence : null, createdAt: iso(o.createdAt) ?? new Date(0).toISOString(),
  };
}

/** A compact override as the scheduling functions see it. */
export function expand(c: CompactOverride): OverrideLike {
  return { ...c, active: true, startAt: c.startAt ? new Date(c.startAt) : null, endAt: c.endAt ? new Date(c.endAt) : null, endedAt: c.endedAt ? new Date(c.endedAt) : null, createdAt: new Date(c.createdAt) };
}

/** How far ahead recurring rules are expanded (next change, conflicts). */
export const RECURRENCE_HORIZON_DAYS = 90;

const DAY_MS = 86_400_000;

/** Wall-clock parts of an instant in a zone. */
function partsIn(zone: string, at: Date): { y: number; m: number; d: number; hh: number; mm: number; dow: number } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(at)) o[p.type] = p.value;
  const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return { y: Number(o.year), m: Number(o.month), d: Number(o.day), hh: Number(o.hour) % 24, mm: Number(o.minute), dow: dows.indexOf(o.weekday) };
}

/** The instant at which `zone` reads Y-M-D HH:MM (DST-correct, by iteration). */
export function zonedTime(zone: string, y: number, m: number, d: number, hh: number, mm: number): Date {
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 3; i++) {
    const p = partsIn(zone, new Date(guess));
    const seen = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm);
    const want = Date.UTC(y, m - 1, d, hh, mm);
    if (seen === want) break;
    guess += want - seen;
  }
  return new Date(guess);
}

function hm(s: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return [0, 0];
  return [Math.min(23, Number(m[1])), Math.min(59, Number(m[2]))];
}

export function validRecurrence(r: unknown): r is OverrideRecurrence {
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>;
  return Array.isArray(o.days) && o.days.length > 0 && o.days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)
    && typeof o.start === 'string' && /^\d{1,2}:\d{2}$/.test(o.start)
    && typeof o.end === 'string' && /^\d{1,2}:\d{2}$/.test(o.end) && o.start !== o.end;
}

/**
 * Every [start, end) occurrence of a weekly rule between `from` and `to`,
 * clipped to the override's own window. An end time earlier than the
 * start spans midnight.
 */
export function expandRecurrence(o: OverrideLike, zone: string, from: Date, to: Date): { start: Date; end: Date }[] {
  const r = o.recurrence;
  if (!validRecurrence(r)) return [];
  const winStart = o.startAt ? new Date(o.startAt) : null;
  const winEnd = o.endedAt ? new Date(o.endedAt) : o.endAt ? new Date(o.endAt) : null;
  const lo = winStart && winStart > from ? winStart : from;
  const hi = winEnd && winEnd < to ? winEnd : to;
  if (lo >= hi) return [];
  const [sh, sm] = hm(r.start);
  const [eh, em] = hm(r.end);
  const out: { start: Date; end: Date }[] = [];
  // Walk local days from the day before `lo` (an overnight occurrence may
  // have started yesterday) to the day of `hi`.
  for (let t = lo.getTime() - DAY_MS; t <= hi.getTime() + DAY_MS; t += DAY_MS) {
    const p = partsIn(zone, new Date(t));
    if (!r.days.includes(p.dow)) continue;
    const start = zonedTime(zone, p.y, p.m, p.d, sh, sm);
    let end: Date;
    if (eh * 60 + em <= sh * 60 + sm) {
      // Ends on the next local day (so a DST change overnight is honoured).
      const nd = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
      end = zonedTime(zone, nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), eh, em);
    } else {
      end = zonedTime(zone, p.y, p.m, p.d, eh, em);
    }
    // Clip to the override's own window (a real limit), never to the query
    // range: callers that need "occurrences touching [from,to)" get the
    // whole occurrence, so its edges are stable whatever `from` is.
    const s = winStart && start < winStart ? winStart : start;
    const e = winEnd && end > winEnd ? winEnd : end;
    if (s < e && end > lo && start < hi) out.push({ start: s, end: e });
  }
  // Dedupe (the day walk can visit the same local day twice around DST).
  const seen = new Set<string>();
  return out.filter((x) => {
    const k = `${x.start.getTime()}-${x.end.getTime()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** Is the override in effect at `at`? */
export function overrideInEffect(o: OverrideLike, zone: string, at: Date): boolean {
  if (!o.active) return false;
  if (o.endedAt && new Date(o.endedAt) <= at) return false;
  if (o.startAt && new Date(o.startAt) > at) return false;
  if (o.endAt && new Date(o.endAt) <= at) return false;
  if (!o.recurrence) return true;
  const occ = expandRecurrence(o, zone, new Date(at.getTime() - DAY_MS), new Date(at.getTime() + DAY_MS));
  return occ.some((x) => x.start <= at && at < x.end);
}

/** `display` is the display's id, or the ids it answers to (its own and its
 *  groups', see lib/displays/groups.ts idsForDisplay). */
export function targetsDisplay(o: Pick<OverrideLike, 'targetDisplays'>, display: string | readonly string[]): boolean {
  const t = (o.targetDisplays as string[] | null) ?? [];
  const ids = typeof display === 'string' ? [display] : display;
  return t.length === 0 || t.some((x) => ids.includes(x));
}

/** The override that wins on a display at `at`: highest priority, then the
 *  most recently created. Null when none applies. */
export function activeOverrideFor<T extends OverrideLike>(all: T[], displayId: string | readonly string[], zone: string, at: Date): T | null {
  const live = all.filter((o) => targetsDisplay(o, displayId) && overrideInEffect(o, zone, at));
  live.sort((a, b) => b.priority - a.priority || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return live[0] ?? null;
}

/** The next instant after `now` at which some override's effect on this
 *  display starts or stops (null when none within the horizon). For the
 *  dashboard only: versions move at heartbeat time, not at boundaries. */
export function nextOverrideChange(all: OverrideLike[], displayId: string | readonly string[], zone: string, now: Date): Date | null {
  const to = new Date(now.getTime() + RECURRENCE_HORIZON_DAYS * DAY_MS);
  let best: number | null = null;
  const consider = (t: number | null | undefined) => {
    if (t === null || t === undefined || t <= now.getTime()) return;
    if (best === null || t < best) best = t;
  };
  for (const o of all) {
    if (!o.active || !targetsDisplay(o, displayId)) continue;
    if (o.endedAt) continue;
    if (o.recurrence) {
      for (const x of expandRecurrence(o, zone, new Date(now.getTime() - DAY_MS), to)) {
        consider(x.start.getTime());
        consider(x.end.getTime());
      }
    } else {
      consider(o.startAt ? new Date(o.startAt).getTime() : null);
      consider(o.endAt ? new Date(o.endAt).getTime() : null);
    }
  }
  return best === null ? null : new Date(best);
}

/** The end of the occurrence of `o` that contains `at` (recurring), else
 *  the window end; null when open-ended. */
export function occurrenceEndAt(o: OverrideLike, zone: string, at: Date): Date | null {
  if (o.endedAt) return new Date(o.endedAt);
  if (!o.recurrence) return o.endAt ? new Date(o.endAt) : null;
  const occ = expandRecurrence(o, zone, new Date(at.getTime() - DAY_MS), new Date(at.getTime() + DAY_MS)).find((x) => x.start <= at && at < x.end);
  return occ ? occ.end : (o.endAt ? new Date(o.endAt) : null);
}

function windowsOverlap(a: OverrideLike, b: OverrideLike, zone: string, now: Date): boolean {
  const aS = a.startAt ? new Date(a.startAt).getTime() : -Infinity;
  const aE = (a.endedAt ?? a.endAt) ? new Date((a.endedAt ?? a.endAt) as Date).getTime() : Infinity;
  const bS = b.startAt ? new Date(b.startAt).getTime() : -Infinity;
  const bE = (b.endedAt ?? b.endAt) ? new Date((b.endedAt ?? b.endAt) as Date).getTime() : Infinity;
  if (aS >= bE || bS >= aE) return false;
  if (!a.recurrence && !b.recurrence) return true;
  // With a rule on either side, compare actual occurrences over the shared
  // window (bounded to the horizon).
  const lo = new Date(Math.max(aS, bS, now.getTime() - DAY_MS));
  const hi = new Date(Math.min(aE, bE, lo.getTime() + RECURRENCE_HORIZON_DAYS * DAY_MS));
  const occ = (o: OverrideLike) => (o.recurrence ? expandRecurrence(o, zone, lo, hi) : [{ start: lo, end: hi }]);
  for (const x of occ(a)) for (const y of occ(b)) if (x.start < y.end && y.start < x.end) return true;
  return false;
}

/** Overrides that clash with `candidate`: same priority, overlapping
 *  effect, a shared target. Different priorities never clash (the higher
 *  simply wins). */
export function conflictsWith<T extends OverrideLike>(candidate: OverrideLike, others: T[], zone: string, now: Date = new Date(), groups: GroupMap = {}): T[] {
  return others.filter((o) => {
    if (o.id === candidate.id || !o.active || !candidate.active) return false;
    if (o.priority !== candidate.priority) return false;
    // Targets may be display or group ids: expand both before comparing.
    if (!targetsOverlap(candidate.targetDisplays as string[], o.targetDisplays as string[], groups)) return false;
    return windowsOverlap(candidate, o, zone, now);
  });
}

/** A stable fingerprint of everything in the overrides that affects
 *  manifests; part of the version document. */
export function overridesFingerprint(all: Pick<Override, 'id' | 'updatedAt' | 'endedAt' | 'active'>[]): string {
  return all
    .map((o) => `${o.id}:${new Date(o.updatedAt).getTime()}:${o.endedAt ? new Date(o.endedAt).getTime() : 0}:${o.active ? 1 : 0}`)
    .sort()
    .join('|');
}
