import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore } from '@/lib/live';
import { boundariesOf, boundaryAt, nextBoundaryAfter, versionDocFor, versionOf, canonicalDoc, setPubRecord, getPubRecord, getPubHistory, rollbackPub, touchPubSettings, repairPubRecord, MANIFEST_SCHEMA, quietSpec, type PubRecord } from '../pointer';
import { live } from '@/lib/live';

const snapshots: Record<string, { id: string; tenantId: string; publishedAt: Date; publishedBy: string | null; reason: string; slides: unknown[] }> = {};
const neonCalls: string[] = [];
const settingsRow = { updatedAt: new Date('2026-12-01T00:00:00Z'), timezone: 'UTC' };
const groupRows: { id: string; displayIds: string[] }[] = [];
// The mock resolves the where clause the way pointer.ts builds it: an
// `eq(playlistSnapshots.id, X)` carries X as its only string param, an
// `eq(playlistSnapshots.tenantId, T)` carries T. We look at the params.
function paramsOf(where: unknown): string[] {
  const out: string[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    const o = n as Record<string, unknown>;
    if ('value' in o && typeof o.value === 'string' && 'encoder' in o) out.push(o.value);
    if ('queryChunks' in o) walk(o.queryChunks);
  };
  walk(where);
  return out;
}
vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      playlistSnapshots: {
        findFirst: async (q: { where?: unknown; orderBy?: unknown }) => {
          neonCalls.push('snapshots');
          const [param] = paramsOf(q.where);
          if (q.orderBy) return Object.values(snapshots).filter((s) => s.tenantId === param).sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())[0] ?? null;
          return snapshots[param] ?? null;
        },
      },
      settings: { findFirst: async () => { neonCalls.push('settings'); return settingsRow; } },
      overrides: { findMany: async () => [] },
      slides: { findMany: async () => [] },
      displayGroups: { findMany: async () => { neonCalls.push('groups'); return groupRows; } },
    },
  },
}));

const display = { id: '11111111-1111-4111-8111-111111111111', orientation: 'portrait', active: true };
const dec = (d: string) => new Date(`2026-12-${d}T00:00:00Z`).getTime();

describe('publication pointer', () => {
  beforeEach(() => {
    setLiveStore(new MemoryStore());
    for (const k of Object.keys(snapshots)) delete snapshots[k];
    neonCalls.length = 0;
    settingsRow.updatedAt = new Date('2026-12-01T00:00:00Z');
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
    expect(canonicalDoc(versionDocFor(display, pub, new Date()))).toBe(JSON.stringify({ schema: MANIFEST_SCHEMA, overrides: '', overrideId: '', groups: '', defaultContent: '', snapshotId: 's1', displayId: display.id, orientation: 'portrait', active: true, settingsUpdatedAt: 'a', boundary: 0, quiet: quietSpec() }));
    // Group membership is an input (slide targets may name a group); a group the display is not in is not.
    expect(versionOf(versionDocFor(display, { ...pub, groups: { g1: [display.id] } }, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor(display, { ...pub, groups: { g1: ['someone-else'] } }, new Date()))).toBe(base);
    expect(versionDocFor(display, { ...pub, groups: { g2: [display.id], g1: [display.id] } }, new Date()).groups).toBe('g1,g2');
    // The override winner is chosen through the display's groups.
    const ov = { id: 'o', priority: 50, targetDisplays: ['g1'], startAt: null, endAt: null, endedAt: null, recurrence: null, createdAt: '2026-12-01T00:00:00.000Z' };
    expect(versionDocFor(display, { ...pub, overrides: [ov], overridesVersion: 'v', groups: { g1: [display.id] } }, new Date()).overrideId).toBe('o');
    expect(versionDocFor(display, { ...pub, overrides: [ov], overridesVersion: 'v', groups: { g1: ['someone-else'] } }, new Date()).overrideId).toBe('');
    // Overrides and a display's default web page are inputs too.
    expect(versionOf(versionDocFor(display, { ...pub, overridesVersion: 'o1' }, new Date()))).not.toBe(base);
    expect(versionOf(versionDocFor({ ...display, defaultContent: { kind: 'url', url: 'https://x' } }, pub, new Date()))).not.toBe(base);
    // The builder's output shape and the quiet-hours policy are inputs too.
    expect(versionOf({ ...versionDocFor(display, pub, new Date()), schema: MANIFEST_SCHEMA + 1 })).not.toBe(base);
    expect(versionOf({ ...versionDocFor(display, pub, new Date()), quiet: '22-7' })).not.toBe(base);
  });

  const snapA = { id: 'a', tenantId: 't', publishedAt: new Date('2026-12-01T00:00:00Z'), publishedBy: 'matt', reason: 'manual', slides: [] };
  const snapB = { id: 'b', tenantId: 't', publishedAt: new Date('2026-12-02T00:00:00Z'), publishedBy: 'mcp', reason: 'mcp', slides: [{ active: true, scheduleType: 'dated', startAt: '2026-12-24T00:00:00Z', endAt: null }] };
  const ra: PubRecord = { snapshotId: 'a', publishedAt: '2026-12-01T00:00:00.000Z', publishedBy: 'matt', reason: 'manual', settingsUpdatedAt: '2026-12-01T00:00:00.000Z', boundaries: [] };
  const rb: PubRecord = { ...ra, snapshotId: 'b', publishedAt: '2026-12-02T00:00:00.000Z', publishedBy: 'mcp', reason: 'mcp', boundaries: [new Date('2026-12-24T00:00:00Z').getTime()] };

  it('the winning override is chosen at the time of hashing from the compact schedules, so versions move on time without boundaries', () => {
    const tue = { id: 'o1', priority: 50, targetDisplays: [], startAt: null, endAt: null, endedAt: null, recurrence: { days: [2], start: '19:00', end: '20:30' }, createdAt: '2026-12-01T00:00:00.000Z' };
    const emergency = { id: 'o2', priority: 100, targetDisplays: ['22222222-2222-4222-8222-222222222222'], startAt: '2026-12-09T00:00:00.000Z', endAt: null, endedAt: null, recurrence: null, createdAt: '2026-12-09T00:00:00.000Z' };
    const pub: PubRecord = { snapshotId: 's1', publishedAt: 'p', publishedBy: null, reason: 'manual', settingsUpdatedAt: 'a', boundaries: [], overridesVersion: 'fp', overrides: [tue, emergency], timezone: 'America/New_York' };
    const on = versionDocFor(display, pub, new Date('2026-12-09T00:30:00Z')); // Tue 19:30 New York
    const off = versionDocFor(display, pub, new Date('2026-12-09T02:00:00Z')); // Tue 21:00
    expect(on.overrideId).toBe('o1');
    expect(off.overrideId).toBe('');
    expect(versionOf(on)).not.toBe(versionOf(off));
    // Same instant, rebuilt pointer with the same data: same document.
    expect(versionOf(versionDocFor(display, { ...pub, boundaries: [1, 2, 3] }, new Date('2026-12-09T00:30:00Z')))).not.toBe(versionOf(on)); // boundary input differs (dated slides), as it should
    expect(versionOf(versionDocFor(display, { ...pub }, new Date('2026-12-09T00:30:00Z')))).toBe(versionOf(on));
    // A targeted emergency wins only on its display.
    expect(versionDocFor({ ...display, id: '22222222-2222-4222-8222-222222222222' }, pub, new Date('2026-12-09T00:30:00Z')).overrideId).toBe('o2');
  });

  it('set, get, history, settings touch; a missing pointer is rebuilt from the newest snapshot of that tenant', async () => {
    snapshots.a = snapA;
    snapshots.b = snapB;
    snapshots.z = { ...snapB, id: 'z', tenantId: 'other', publishedAt: new Date('2026-12-09T00:00:00Z') };
    await setPubRecord('t', ra);
    await setPubRecord('t', rb);
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');
    expect((await getPubHistory('t')).map((r) => r.snapshotId)).toEqual(['a']);
    await touchPubSettings('t', new Date('2026-12-03T00:00:00Z'));
    expect((await getPubRecord('t'))?.settingsUpdatedAt).toBe('2026-12-03T00:00:00.000Z');

    setLiveStore(new MemoryStore());
    const rebuilt = await getPubRecord('t');
    expect(rebuilt).toMatchObject({ snapshotId: 'b', boundaries: [new Date('2026-12-24T00:00:00Z').getTime()] });
    expect(await getPubRecord('t')).toMatchObject({ snapshotId: 'b' });
  });

  it('rollback steps back through history and consumes it; pruned entries are skipped', async () => {
    snapshots.a = snapA;
    snapshots.b = snapB;
    const rc: PubRecord = { ...rb, snapshotId: 'c', publishedAt: '2026-12-03T00:00:00.000Z' };
    await setPubRecord('t', ra);
    await setPubRecord('t', rb);
    await setPubRecord('t', rc); // c was pruned from Neon later; it is the pointer now
    expect((await getPubHistory('t')).map((r) => r.snapshotId)).toEqual(['b', 'a']);
    expect((await rollbackPub('t'))?.snapshotId).toBe('b');
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');
    expect((await getPubHistory('t')).map((r) => r.snapshotId)).toEqual(['a']);
    delete snapshots.a; // pruned
    expect(await rollbackPub('t')).toBeNull();
    expect(await getPubHistory('t')).toEqual([]);
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');
  });

  it('a never-published tenant is answered from a ten-minute negative cache, not Neon on every call', async () => {
    expect(await getPubRecord('t')).toBeNull();
    expect(await getPubRecord('t')).toBeNull();
    expect(neonCalls.filter((c) => c === 'snapshots')).toHaveLength(1);
    // The first publish overwrites the sentinel without pushing it to history.
    await setPubRecord('t', ra);
    expect((await getPubRecord('t'))?.snapshotId).toBe('a');
    expect(await getPubHistory('t')).toEqual([]);
    expect(await touchPubSettings('t', new Date())).toBeUndefined();
  });

  it('repair leaves a deliberate rollback alone, rebuilds from a pruned snapshot, and catches up a lost settings touch', async () => {
    snapshots.a = snapA;
    snapshots.b = snapB;
    await setPubRecord('t', ra);
    await setPubRecord('t', rb);
    await rollbackPub('t');
    expect(await repairPubRecord('t')).toBe('ok');
    expect((await getPubRecord('t'))?.snapshotId).toBe('a');

    settingsRow.updatedAt = new Date('2026-12-05T00:00:00Z');
    expect(await repairPubRecord('t')).toBe('settings');
    expect((await getPubRecord('t'))?.settingsUpdatedAt).toBe('2026-12-05T00:00:00.000Z');
    expect(await repairPubRecord('t')).toBe('ok');

    delete snapshots.a;
    expect(await repairPubRecord('t')).toBe('rebuilt');
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');

    // Another tenant's snapshot under our pointer is wrong too.
    await live().set('t:t:pub', JSON.stringify({ ...rb, snapshotId: 'z' }));
    snapshots.z = { ...snapB, id: 'z', tenantId: 'other' };
    expect(await repairPubRecord('t')).toBe('rebuilt');
    expect((await getPubRecord('t'))?.snapshotId).toBe('b');
    expect(await repairPubRecord('nobody')).toBe('ok');
  });

  it('boundary edges: a slide ending exactly at a boundary is excluded there; one that started before publish is in from the start', () => {
    const b = boundariesOf([
      { active: true, scheduleType: 'dated', startAt: '2026-11-20T00:00:00Z', endAt: '2026-12-05T00:00:00Z' },
    ]);
    const pub: PubRecord = { snapshotId: 's', publishedAt: '2026-12-01T00:00:00Z', publishedBy: null, reason: 'manual', settingsUpdatedAt: 'x', boundaries: b };
    expect(b).toEqual([new Date('2026-11-20T00:00:00Z').getTime(), dec('05')]);
    expect(boundaryAt(pub, new Date(dec('02')))).toBe(new Date('2026-11-20T00:00:00Z').getTime());
    expect(boundaryAt(pub, new Date(dec('05')))).toBe(dec('05'));
    expect(versionOf(versionDocFor(display, pub, new Date(dec('02'))))).not.toBe(versionOf(versionDocFor(display, pub, new Date(dec('05')))));
  });
});
