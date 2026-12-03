import type { Override, OverrideRecurrence } from '@/lib/db/schema';

/**
 * Pure scheduling logic for overrides: when is one in effect, which one
 * wins, where do the version boundaries fall, and do two of them clash.
 * No database here, so every rule is unit-tested in isolation.
 */

export type OverrideLike = Pick<Override, 'id' | 'name' | 'priority' | 'startAt' | 'endAt' | 'recurrence' | 'active' | 'endedAt' | 'targetDisplays' | 'createdAt'>;

/** How far ahead recurring rules are expanded into boundaries. */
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
    const s = start > lo ? start : lo;
    const e = end < hi ? end : hi;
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

export function targetsDisplay(o: Pick<OverrideLike, 'targetDisplays'>, displayId: string): boolean {
  const t = (o.targetDisplays as string[] | null) ?? [];
  return t.length === 0 || t.includes(displayId);
}

/** The override that wins on a display at `at`: highest priority, then the
 *  most recently created. Null when none applies. */
export function activeOverrideFor<T extends OverrideLike>(all: T[], displayId: string, zone: string, at: Date): T | null {
  const live = all.filter((o) => targetsDisplay(o, displayId) && overrideInEffect(o, zone, at));
  live.sort((a, b) => b.priority - a.priority || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return live[0] ?? null;
}

/** Instants at which some override's effect may start or stop, within the
 *  horizon: these become version boundaries (lib/manifest/pointer.ts). */
export function overrideBoundaries(all: OverrideLike[], zone: string, from: Date): number[] {
  const to = new Date(from.getTime() + RECURRENCE_HORIZON_DAYS * DAY_MS);
  const out = new Set<number>();
  for (const o of all) {
    if (!o.active) continue;
    if (o.endedAt) out.add(new Date(o.endedAt).getTime());
    if (o.recurrence) {
      for (const x of expandRecurrence(o, zone, new Date(from.getTime() - DAY_MS), to)) {
        out.add(x.start.getTime());
        out.add(x.end.getTime());
      }
    } else {
      if (o.startAt) out.add(new Date(o.startAt).getTime());
      if (o.endAt) out.add(new Date(o.endAt).getTime());
    }
  }
  return [...out].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
}

function windowsOverlap(a: OverrideLike, b: OverrideLike, zone: string): boolean {
  const aS = a.startAt ? new Date(a.startAt).getTime() : -Infinity;
  const aE = (a.endedAt ?? a.endAt) ? new Date((a.endedAt ?? a.endAt) as Date).getTime() : Infinity;
  const bS = b.startAt ? new Date(b.startAt).getTime() : -Infinity;
  const bE = (b.endedAt ?? b.endAt) ? new Date((b.endedAt ?? b.endAt) as Date).getTime() : Infinity;
  if (aS >= bE || bS >= aE) return false;
  if (!a.recurrence && !b.recurrence) return true;
  // With a rule on either side, compare actual occurrences over the shared
  // window (bounded to the horizon).
  const lo = new Date(Math.max(aS, bS, Date.now() - DAY_MS));
  const hi = new Date(Math.min(aE, bE, lo.getTime() + RECURRENCE_HORIZON_DAYS * DAY_MS));
  const occ = (o: OverrideLike) => (o.recurrence ? expandRecurrence(o, zone, lo, hi) : [{ start: lo, end: hi }]);
  for (const x of occ(a)) for (const y of occ(b)) if (x.start < y.end && y.start < x.end) return true;
  return false;
}

/** Overrides that clash with `candidate`: same priority, overlapping
 *  effect, a shared target. Different priorities never clash (the higher
 *  simply wins). */
export function conflictsWith<T extends OverrideLike>(candidate: OverrideLike, others: T[], zone: string): T[] {
  return others.filter((o) => {
    if (o.id === candidate.id || !o.active || !candidate.active) return false;
    if (o.priority !== candidate.priority) return false;
    const ta = (candidate.targetDisplays as string[]) ?? [];
    const tb = (o.targetDisplays as string[]) ?? [];
    const shared = ta.length === 0 || tb.length === 0 || ta.some((d) => tb.includes(d));
    if (!shared) return false;
    return windowsOverlap(candidate, o, zone);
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
