import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore } from '@/lib/live';
import { boundariesOf, boundaryAt, nextBoundaryAfter, versionDocFor, versionOf, canonicalDoc, setPubRecord, getPubRecord, getPubHistory, rollbackPub, touchPubSettings, type PubRecord } from '../pointer';

const snapshots: Record<string, { id: string; tenantId: string; publishedAt: Date; publishedBy: string | null; reason: string; slides: unknown[] }> = {};
vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      playlistSnapshots: {
        findFirst: async () => {
          // The mock cannot see the where clause; return the newest unless a specific id was asked via our side channel.
          const want = (globalThis as { __wantSnap?: string }).__wantSnap;
          if (want) return snapshots[want];
          return Object.values(snapshots).sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())[0];
        },
      },
      settings: { findFirst: async () => ({ updatedAt: new Date('2026-12-01T00:00:00Z') }) },
    },
  },
}));

const display = { id: '11111111-1111-4111-8111-111111111111', orientation: 'portrait', active: true };
const dec = (d: string) => new Date(`2026-12-${d}T00:00:00Z`).getTime();

describe('publication pointer', () => {
  beforeEach(() => {
    setLiveStore(new MemoryStore());
    for (const k of Object.keys(snapshots)) delete snapshots[k];
    (globalThis as { __wantSnap?: string }).__wantSnap = undefined;
  });

  it('collects boundaries from active dated slides only, sorted and unique', () => {
    const b = boundariesOf([
      { active: true, scheduleType: 'dated', startAt: '2026-12-10T00:00:00Z', endAt: '2026-12-05T00:00:00Z' },
      { active: true, scheduleType: 'dated', startAt: null, endAt: '2026-12-05T00:00:00Z' },
      { active: false, scheduleType: 'dated', startAt: '2026-12-01T00:00:00Z', endAt: null },
      { active: true, scheduleType: 'evergreen', startAt: '2026-12-02T00:00:00Z', endAt: null },
    ]);
    expect(b).toEqual([dec('05'), dec('10')]);
  });

  it('the current boundary moves as time passes, and so does the version', () => {
    const pub: PubRecord = { snapshotId: 's1', publishedAt: '2026-12-01T00:00:00Z', publishedBy: null, reason: 'manual', settingsUpdatedAt: 'x', boundaries: [dec('05'), dec('10')] };
    expect(boundaryAt(pub, new Date(dec('03')))).toBe(0);
    expect(boundaryAt(pub, new Date(dec('05')))).toBe(dec('05'));
    expect(boundaryAt(pub, new Date(dec('12')))).toBe(dec('10'));
    expect(nextBoundaryAfter(pub, new Date(dec('03')))).toBe(dec('05'));
    expect(nextBoundaryAfter(pub, new Date(dec('12')))).toBeNull();
    const v3 = versionOf(versionDocFor(display, pub, new Date(dec('03'))));
    const v4 = versionOf(versionDocFor(display, pub, new Date(dec('04'))));
    const v6 = versionOf(versionDocFor(display, pub, new Date(dec('06'))));
    expect(v3).toBe(v4);
    expect(v6).not.toBe(v3);
    expect(v3).toMatch(/^[0-9a-f]{16}$/);
  });

  it('every input changes the version; the document is canonical', () => {
    const pub: PubRecord = { snapshotId: 's1', publishedAt: 'p', publishedBy: null, reason: 'manual', settingsUpdatedAt: 'a', boundaries: [] };
    const base = versionOf(versionDocFor(display, pub, new Date()));
    expect(versionOf(versionDocFor({ ...display, orientation: 'landscape' }, pub, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor({ ...display, active: false }, pub, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor({ ...display, id: '22222222-2222-4222-8222-222222222222' }, pub, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor(display, { ...pub, settingsUpdatedAt: 'b' }, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor(display, { ...pub, snapshotId: 's2' }, new Date()))).not.toBe(base);
    expect(canonicalDoc(versionDocFor(display, pub, new Date()))).toBe(JSON.stringify({ snapshotId: 's1', displayId: display.id, orientation: 'portrait', active: true, settingsUpdatedAt: 'a', boundary: 0 }));
  });

  it('set, get, history and rollback; a missing pointer is rebuilt from Neon', async () => {
    snapshots.a = { id: 'a', tenantId: 't', publishedAt: new Date('2026-12-01T00:00:00Z'), publishedBy: 'matt', reason: 'manual', slides: [] };
    snapshots.b = { id: 'b', tenantId: 't', publishedAt: new Date('2026-12-02T00:00:00Z'), publishedBy: 'mcp', reason: 'mcp', slides: [{ active: true, scheduleType: 'dated', startAt: '2026-12-24T00:00:00Z', endAt: null }] };
    const ra: PubRecord = { snapshotId: 'a', publishedAt: '2026-12-01T00:00:00.000Z', publishedBy: 'matt', reason: 'manual', settingsUpdatedAt: '2026-12-01T00:00:00.000Z', boundaries: [] };
    const rb: PubRecord = { ...ra, snapshotId: 'b', publishedAt: '2026-12-02T00:00:00.000Z', publishedBy: 'mcp', reason: 'mcp', boundaries: [new Date('2026-12-24T00:00:00Z').getTime()] };
    await setPubRecord('t', ra);
    await setPubRecord('t', rb);
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');
    expect((await getPubHistory('t')).map((r) => r.snapshotId)).toEqual(['a']);
    await touchPubSettings('t', new Date('2026-12-03T00:00:00Z'));
    expect((await getPubRecord('t'))?.settingsUpdatedAt).toBe('2026-12-03T00:00:00.000Z');

    (globalThis as { __wantSnap?: string }).__wantSnap = 'a';
    const back = await rollbackPub('t');
    expect(back?.snapshotId).toBe('a');
    expect((await getPubRecord('t'))?.snapshotId).toBe('a');
    expect((await getPubHistory('t')).map((r) => r.snapshotId)).toEqual(['b', 'a']);

    // Lost pointer: rebuilt from the newest snapshot.
    (globalThis as { __wantSnap?: string }).__wantSnap = undefined;
    setLiveStore(new MemoryStore());
    const rebuilt = await getPubRecord('t');
    expect(rebuilt).toMatchObject({ snapshotId: 'b', boundaries: [new Date('2026-12-24T00:00:00Z').getTime()] });
  });
});
