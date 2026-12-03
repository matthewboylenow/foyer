import { desc, eq, inArray, or } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { overrides, playlistSnapshots, settings, slides } from '@/lib/db/schema';
import { overrideBoundaries, overridesFingerprint } from '@/lib/overrides/schedule';
import { live } from '@/lib/live';
import { sha256Hex } from './sha256';

/**
 * The publication pointer.
 *
 * Everything a player needs to know *which* playlist it should be on is
 * in one small record per tenant in the live store, written last by every
 * publish: the snapshot id, when it was published, the settings version
 * (theme), and every schedule boundary inside the snapshot (each dated
 * slide's start and end). From that record and the display's own row the
 * heartbeat computes the manifest version with no database involvement,
 * and a dated slide entering or leaving its window changes the version on
 * its own, because the boundary that is "current" moves.
 *
 *   version = sha256({ snapshotId, displayId, orientation, active,
 *                      settingsUpdatedAt, boundary })[0..16]
 *
 * Every input that changes the manifest's content is in the hash; nothing
 * else is, so the same version always names the same bytes (see
 * lib/manifest/build.ts). The record is rebuilt from Neon if missing
 * (self-heal), and the last ten records are kept for rollback.
 */

export interface PubRecord {
  snapshotId: string;
  publishedAt: string;
  publishedBy: string | null;
  reason: string;
  /** settings.updatedAt ISO, or '' when the tenant has no settings row. */
  settingsUpdatedAt: string;
  /** Epoch ms of every dated slide start/end in the snapshot, sorted ascending. */
  boundaries: number[];
  /** Fingerprint of the tenant's overrides (lib/overrides/schedule.ts); '' when none. */
  overridesVersion?: string;
  /** The tenant's IANA time zone at the time the record was built. */
  timezone?: string;
}

/**
 * Bump when the builder's output shape changes (a new field, a renamed
 * one, a fix in how slides are resolved). The manifest URL is immutable
 * and cached for a year, so the bytes may only change when the URL does.
 */
export const MANIFEST_SCHEMA = 3;

/** The quiet-hours policy ships inside the manifest, so its spec is an
 *  input to the version. Read from the environment until it moves to settings. */
export function quietSpec(): string {
  return `${process.env.QUIET_HOURS ?? '23-6'}`;
}

export interface VersionDoc {
  snapshotId: string;
  displayId: string;
  orientation: 'portrait' | 'landscape';
  active: boolean;
  settingsUpdatedAt: string;
  /** The most recent boundary at or before "now" (0 = none yet). */
  boundary: number;
  /** MANIFEST_SCHEMA at the time of hashing. */
  schema: number;
  /** quietSpec() at the time of hashing. */
  quiet: string;
  /** PubRecord.overridesVersion. */
  overrides: string;
  /** The display's default content (canonical JSON) or ''. */
  defaultContent: string;
}

const HISTORY_MAX = 10;
const pubKey = (tenantId: string) => `t:${tenantId}:pub`;
const historyKey = (tenantId: string) => `t:${tenantId}:pub:history`;

export function boundariesOf(slides: { scheduleType: string; startAt: string | null; endAt: string | null; active: boolean }[]): number[] {
  const set = new Set<number>();
  for (const s of slides) {
    if (!s.active || s.scheduleType !== 'dated') continue;
    for (const v of [s.startAt, s.endAt]) {
      if (!v) continue;
      const t = new Date(v).getTime();
      if (Number.isFinite(t)) set.add(t);
    }
  }
  return [...set].sort((a, b) => a - b);
}

export function boundaryAt(pub: Pick<PubRecord, 'boundaries'>, now: Date): number {
  let b = 0;
  const t = now.getTime();
  for (const x of pub.boundaries) {
    if (x <= t) b = x;
    else break;
  }
  return b;
}

/** The next boundary after "now", if any: when this version stops being current. */
export function nextBoundaryAfter(pub: Pick<PubRecord, 'boundaries'>, now: Date): number | null {
  const t = now.getTime();
  for (const x of pub.boundaries) if (x > t) return x;
  return null;
}

export function versionDocFor(
  display: { id: string; orientation: string; active: boolean; defaultContent?: unknown },
  pub: PubRecord,
  now: Date,
): VersionDoc {
  return {
    overrides: pub.overridesVersion ?? '',
    defaultContent: display.defaultContent ? JSON.stringify(display.defaultContent) : '',
    snapshotId: pub.snapshotId,
    displayId: display.id,
    orientation: display.orientation === 'landscape' ? 'landscape' : 'portrait',
    active: display.active,
    settingsUpdatedAt: pub.settingsUpdatedAt,
    boundary: boundaryAt(pub, now),
    schema: MANIFEST_SCHEMA,
    quiet: quietSpec(),
  };
}

/** Canonical JSON (fixed key order) so the hash is stable everywhere. */
export function canonicalDoc(doc: VersionDoc): string {
  return JSON.stringify({
    schema: doc.schema,
    overrides: doc.overrides,
    defaultContent: doc.defaultContent,
    snapshotId: doc.snapshotId,
    displayId: doc.displayId,
    orientation: doc.orientation,
    active: doc.active,
    settingsUpdatedAt: doc.settingsUpdatedAt,
    boundary: doc.boundary,
    quiet: doc.quiet,
  });
}

export function versionOf(doc: VersionDoc): string {
  return sha256Hex(canonicalDoc(doc)).slice(0, 16);
}

/** Negative cache for a tenant that has never published: stops every beat
 *  from asking Neon "is there a snapshot yet?". Publishing overwrites it. */
const NONE_SENTINEL = '{"none":true}';
const NONE_TTL_SEC = 600;

export function parsePubRecord(raw: string | null): PubRecord | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PubRecord;
    if (!p || typeof p.snapshotId !== 'string' || !Array.isArray(p.boundaries)) return null;
    return p;
  } catch {
    return null;
  }
}

export function pubRecordKey(tenantId: string): string {
  return pubKey(tenantId);
}

/** Build the record from Neon: the given snapshot (or the latest) and the
 *  tenant's settings version. */
export async function buildPubRecord(tenantId: string, snapshotId?: string): Promise<PubRecord | null> {
  const snap = snapshotId
    ? await db.query.playlistSnapshots.findFirst({ where: eq(playlistSnapshots.id, snapshotId) })
    : await db.query.playlistSnapshots.findFirst({ where: eq(playlistSnapshots.tenantId, tenantId), orderBy: [desc(playlistSnapshots.publishedAt)] });
  if (!snap || snap.tenantId !== tenantId) return null;
  const [s, ov] = await Promise.all([
    db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId), columns: { updatedAt: true, timezone: true } }),
    db.query.overrides.findMany({ where: eq(overrides.tenantId, tenantId) }),
  ]);
  const zone = s?.timezone || 'UTC';
  const live = ov.filter((o) => o.active);
  // Slide overrides read live slide rows, so those rows are inputs too.
  const slideIds = live.flatMap((o) => (o.content.kind === 'slides' ? o.content.slideIds : []));
  const collectionIds = live.flatMap((o) => (o.content.kind === 'collection' ? [o.content.collectionId] : []));
  const refs = slideIds.length || collectionIds.length
    ? await db.query.slides.findMany({
        where: or(slideIds.length ? inArray(slides.id, slideIds) : undefined, collectionIds.length ? inArray(slides.collectionId, collectionIds) : undefined),
        columns: { id: true, updatedAt: true, active: true },
      })
    : [];
  const fingerprint = [overridesFingerprint(live), ...refs.map((r) => `s:${r.id}:${new Date(r.updatedAt).getTime()}:${r.active ? 1 : 0}`).sort()].join('|');
  return {
    snapshotId: snap.id,
    publishedAt: new Date(snap.publishedAt).toISOString(),
    publishedBy: snap.publishedBy,
    reason: snap.reason,
    settingsUpdatedAt: s?.updatedAt ? new Date(s.updatedAt).toISOString() : '',
    boundaries: [...new Set([...boundariesOf(snap.slides), ...overrideBoundaries(live, zone, new Date())])].sort((a, b) => a - b),
    overridesVersion: live.length ? fingerprint : '',
    timezone: zone,
  };
}

/**
 * Overrides changed (saved, ended, deleted): rebuild the record for the
 * current snapshot so the fingerprint and boundaries move and every
 * display's version with them. Overrides are live, not staged.
 */
export async function touchPubOverrides(tenantId: string): Promise<void> {
  const cur = await getPubRecord(tenantId);
  const fresh = await buildPubRecord(tenantId, cur?.snapshotId);
  if (!fresh) return;
  await live().set(pubKey(tenantId), JSON.stringify(fresh));
}

/** Write the pointer (last step of a publish). Pushes the previous record
 *  onto the history for rollback. */
export async function setPubRecord(tenantId: string, record: PubRecord): Promise<void> {
  const prevRaw = await live().get(pubKey(tenantId));
  const prev = parsePubRecord(prevRaw);
  if (prevRaw && prev && prev.snapshotId !== record.snapshotId) {
    await live().listAppend(historyKey(tenantId), prevRaw, HISTORY_MAX, 365 * 24 * 3600);
  }
  // Not atomic with the read above: two publishes in the same instant can
  // both push the same previous record (a duplicate history entry) and the
  // later SET wins. Publishes are human-paced; the hourly check and the
  // next publish put things right. Noted in docs/PLATFORM-PLAN.md §7.
  await live().set(pubKey(tenantId), JSON.stringify(record));
}

/** Current pointer; rebuilt from Neon (and written) if the store lost it.
 *  Null only before the tenant's first publish, and that answer is cached
 *  for ten minutes so a never-published tenant does not keep Neon awake. */
export async function getPubRecord(tenantId: string, preRead?: string | null): Promise<PubRecord | null> {
  const raw = preRead === undefined ? await live().get(pubKey(tenantId)) : preRead;
  if (raw === NONE_SENTINEL) return null;
  const parsed = parsePubRecord(raw);
  if (parsed) return parsed;
  const rebuilt = await buildPubRecord(tenantId);
  if (rebuilt) await live().set(pubKey(tenantId), JSON.stringify(rebuilt));
  else await live().set(pubKey(tenantId), NONE_SENTINEL, NONE_TTL_SEC);
  return rebuilt;
}

/**
 * Hourly repair, from the cron. Fixes only what is provably wrong, never a
 * deliberate choice: a missing pointer, a pointer at a snapshot that no
 * longer exists (pruned) or is not this tenant's, or a settings version
 * behind Neon's (a lost touch). A pointer at an older snapshot is left
 * alone: that is what a rollback looks like. Returns what it did.
 */
export async function repairPubRecord(tenantId: string): Promise<'ok' | 'rebuilt' | 'settings'> {
  const cur = await getPubRecord(tenantId);
  if (!cur) return 'ok';
  const [snap, s] = await Promise.all([
    db.query.playlistSnapshots.findFirst({ where: eq(playlistSnapshots.id, cur.snapshotId), columns: { id: true, tenantId: true } }),
    db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId), columns: { updatedAt: true } }),
  ]);
  if (!snap || snap.tenantId !== tenantId) {
    const latest = await buildPubRecord(tenantId);
    if (latest) await setPubRecord(tenantId, latest);
    else await live().set(pubKey(tenantId), NONE_SENTINEL, NONE_TTL_SEC);
    return 'rebuilt';
  }
  const neonSettings = s?.updatedAt ? new Date(s.updatedAt).toISOString() : '';
  if (neonSettings && neonSettings > cur.settingsUpdatedAt) {
    await live().set(pubKey(tenantId), JSON.stringify({ ...cur, settingsUpdatedAt: neonSettings }));
    return 'settings';
  }
  // Overrides: a lost touch, or a recurring rule whose 90-day horizon has
  // moved on, shows up as a different fingerprint or boundary list.
  const fresh = await buildPubRecord(tenantId, cur.snapshotId);
  if (fresh && (fresh.overridesVersion !== (cur.overridesVersion ?? '') || fresh.boundaries.join() !== cur.boundaries.join())) {
    await live().set(pubKey(tenantId), JSON.stringify({ ...cur, overridesVersion: fresh.overridesVersion, boundaries: fresh.boundaries, timezone: fresh.timezone }));
    return 'settings';
  }
  return 'ok';
}

/** The tenant's settings row changed (theme): bump the pointer's settings version. */
export async function touchPubSettings(tenantId: string, updatedAt: Date): Promise<void> {
  const cur = parsePubRecord(await live().get(pubKey(tenantId)));
  if (!cur) return;
  await live().set(pubKey(tenantId), JSON.stringify({ ...cur, settingsUpdatedAt: updatedAt.toISOString() }));
}

export async function getPubHistory(tenantId: string): Promise<PubRecord[]> {
  const rows = await live().listAll(historyKey(tenantId));
  return rows.map(parsePubRecord).filter((p): p is PubRecord => p !== null).reverse();
}

async function replaceHistory(tenantId: string, newestFirst: PubRecord[]): Promise<void> {
  await live().del(historyKey(tenantId));
  for (const r of [...newestFirst].reverse()) {
    await live().listAppend(historyKey(tenantId), JSON.stringify(r), HISTORY_MAX, 365 * 24 * 3600);
  }
}

/**
 * Step the pointer back to the previous publish: the newest history entry
 * is taken off the history and becomes the pointer (the publish being
 * left is not kept; publish again to go forward). Entries whose snapshot
 * has since been pruned are skipped and dropped. Players switch within a
 * heartbeat. Returns the record now live, or null when there is nothing
 * left to roll back to.
 */
export async function rollbackPub(tenantId: string): Promise<PubRecord | null> {
  const history = await getPubHistory(tenantId);
  let i = 0;
  let fresh: PubRecord | null = null;
  for (; i < history.length && !fresh; i++) fresh = await buildPubRecord(tenantId, history[i].snapshotId);
  const remaining = history.slice(i);
  // Pointer first, history second: a publish that lands during the history
  // rewrite then sees the rolled-back pointer as "previous" and wins, rather
  // than being overwritten by our SET.
  if (fresh) await live().set(pubKey(tenantId), JSON.stringify(fresh));
  if (remaining.length !== history.length) await replaceHistory(tenantId, remaining);
  return fresh;
}
