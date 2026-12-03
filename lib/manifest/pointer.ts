import { desc, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { playlistSnapshots, settings } from '@/lib/db/schema';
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
}

export interface VersionDoc {
  snapshotId: string;
  displayId: string;
  orientation: 'portrait' | 'landscape';
  active: boolean;
  settingsUpdatedAt: string;
  /** The most recent boundary at or before "now" (0 = none yet). */
  boundary: number;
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
  display: { id: string; orientation: string; active: boolean },
  pub: PubRecord,
  now: Date,
): VersionDoc {
  return {
    snapshotId: pub.snapshotId,
    displayId: display.id,
    orientation: display.orientation === 'landscape' ? 'landscape' : 'portrait',
    active: display.active,
    settingsUpdatedAt: pub.settingsUpdatedAt,
    boundary: boundaryAt(pub, now),
  };
}

/** Canonical JSON (fixed key order) so the hash is stable everywhere. */
export function canonicalDoc(doc: VersionDoc): string {
  return JSON.stringify({
    snapshotId: doc.snapshotId,
    displayId: doc.displayId,
    orientation: doc.orientation,
    active: doc.active,
    settingsUpdatedAt: doc.settingsUpdatedAt,
    boundary: doc.boundary,
  });
}

export function versionOf(doc: VersionDoc): string {
  return sha256Hex(canonicalDoc(doc)).slice(0, 16);
}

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
  const s = await db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId), columns: { updatedAt: true } });
  return {
    snapshotId: snap.id,
    publishedAt: new Date(snap.publishedAt).toISOString(),
    publishedBy: snap.publishedBy,
    reason: snap.reason,
    settingsUpdatedAt: s?.updatedAt ? new Date(s.updatedAt).toISOString() : '',
    boundaries: boundariesOf(snap.slides),
  };
}

/** Write the pointer (last step of a publish). Pushes the previous record
 *  onto the history for rollback. */
export async function setPubRecord(tenantId: string, record: PubRecord): Promise<void> {
  const prev = await live().get(pubKey(tenantId));
  if (prev && parsePubRecord(prev)?.snapshotId !== record.snapshotId) {
    await live().listAppend(historyKey(tenantId), prev, HISTORY_MAX, 365 * 24 * 3600);
  }
  await live().set(pubKey(tenantId), JSON.stringify(record));
}

/** Current pointer; rebuilt from Neon (and written) if the store lost it.
 *  Null only before the tenant's first publish. */
export async function getPubRecord(tenantId: string, preRead?: string | null): Promise<PubRecord | null> {
  const raw = preRead === undefined ? await live().get(pubKey(tenantId)) : preRead;
  const parsed = parsePubRecord(raw);
  if (parsed) return parsed;
  const rebuilt = await buildPubRecord(tenantId);
  if (rebuilt) await live().set(pubKey(tenantId), JSON.stringify(rebuilt));
  return rebuilt;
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

/** Roll the pointer back to the previous publish (the snapshot still
 *  exists in Neon; players switch within a heartbeat). Returns the record
 *  now live, or null when there is nothing to roll back to. */
export async function rollbackPub(tenantId: string): Promise<PubRecord | null> {
  const history = await getPubHistory(tenantId);
  const target = history[0];
  if (!target) return null;
  // Verify the snapshot still exists before pointing at it.
  const fresh = await buildPubRecord(tenantId, target.snapshotId);
  if (!fresh) return null;
  await setPubRecord(tenantId, fresh);
  return fresh;
}
