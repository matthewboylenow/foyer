import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore, live } from '@/lib/live';

const DISPLAY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const neonCalls: string[] = [];
const state: { display: Record<string, unknown> | null; snap: Record<string, unknown> | null } = { display: null, snap: null };

vi.mock('@/lib/db/client', () => ({
  db: {
    query: {
      displays: { findFirst: async () => { neonCalls.push('displays'); return state.display; } },
      playlistSnapshots: { findFirst: async () => { neonCalls.push('snapshots'); return state.snap; } },
      settings: {
        findFirst: async () => {
          neonCalls.push('settings');
          return { tenantId: 't', logoMediaId: 'm-logo', primaryColor: '#123456', accentColor: '#654321', creamColor: '#FFFFF0', goldColor: '#D4AF37', fontPair: 'classic-sans' };
        },
      },
      media: {
        findMany: async () => {
          neonCalls.push('media');
          return [
            { id: 'm-logo', blobUrl: '/media/logo.png', sha256: null, bytes: null },
            { id: 'm-bg', blobUrl: '/media/bg.jpg', sha256: 'b'.repeat(64), bytes: 1234 },
            { id: 'm-later', blobUrl: '/media/later.mp4', sha256: 'c'.repeat(64), bytes: 99 },
          ];
        },
      },
    },
  },
}));

const slide = (over: Record<string, unknown>) => ({
  id: 'x', title: 'T', templateType: 'announcement', orientation: 'portrait', active: true, priority: false,
  scheduleType: 'evergreen', startAt: null, endAt: null, durationSec: 10, sortOrder: 0, targetDisplays: null,
  content: { headline: 'hi', bgImageMediaId: 'm-bg' }, contentLandscape: {},
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
});

const { buildManifestFromNeon, getManifestText, rememberVersionDoc } = await import('../build');
const { versionOf, MANIFEST_SCHEMA, quietSpec } = await import('../pointer');

describe('manifest builder', () => {
  beforeEach(() => {
    setLiveStore(new MemoryStore());
    neonCalls.length = 0;
    state.display = { id: DISPLAY, tenantId: 't', orientation: 'portrait', active: true };
    state.snap = {
      id: 'snap', tenantId: 't', publishedAt: new Date('2026-12-01T00:00:00Z'),
      slides: [
        slide({ id: 'a' }),
        slide({ id: 'b', scheduleType: 'dated', startAt: '2026-12-24T00:00:00.000Z', endAt: '2026-12-26T00:00:00.000Z', content: { headline: 'Christmas', bgVideoMediaId: 'm-later' } }),
        slide({ id: 'c', targetDisplays: [OTHER] }),
        slide({ id: 'd', active: false }),
        slide({ id: 'e', templateType: 'parish_identity', content: { headline: 'who' } }),
      ],
    };
  });

  const doc = (over: Record<string, unknown> = {}) => ({ snapshotId: 'snap', displayId: DISPLAY, orientation: 'portrait' as const, active: true, settingsUpdatedAt: 's', boundary: 0, schema: MANIFEST_SCHEMA, quiet: quietSpec(), ...over });

  it('filters by target, activity and schedule at the boundary; resolves media; lists upcoming', async () => {
    const m = await buildManifestFromNeon(doc());
    expect(m).not.toBeNull();
    expect(m!.slides.map((s) => s.id)).toEqual(['a', 'e']);
    expect(m!.upcoming.map((s) => s.id)).toEqual(['b']);
    expect(m!.slides[0].resolvedMedia).toEqual({ bgImageUrl: '/media/bg.jpg' });
    expect(m!.slides[1].resolvedMedia).toEqual({ logoUrl: '/media/logo.png' });
    expect(m!.media).toEqual([
      { url: '/media/bg.jpg', sha256: 'b'.repeat(64), bytes: 1234, ext: 'jpg' },
      { url: '/media/later.mp4', sha256: 'c'.repeat(64), bytes: 99, ext: 'mp4' },
      { url: '/media/logo.png' },
    ]);
    expect(m!.theme).toMatchObject({ navy: '#123456', rust: '#654321', logoUrl: '/media/logo.png' });
    expect(m!.version).toBe(versionOf(doc()));
    expect(m!.slides[0].startAt).toBeNull();
    expect(m!.slides[0].createdAt).toBeInstanceOf(Date);
  });

  it('at the Christmas boundary the dated slide plays and is no longer upcoming', async () => {
    const m = await buildManifestFromNeon(doc({ boundary: new Date('2026-12-24T00:00:00Z').getTime() }));
    expect(m!.slides.map((s) => s.id)).toEqual(['a', 'b', 'e']);
    expect(m!.upcoming).toEqual([]);
  });

  it('an inactive display gets an empty manifest; a missing snapshot gets null', async () => {
    expect((await buildManifestFromNeon(doc({ active: false })))!.slides).toEqual([]);
    state.snap = null;
    expect(await buildManifestFromNeon(doc())).toBeNull();
  });

  it('a snapshot from another tenant is refused', async () => {
    state.snap = { ...(state.snap as object), tenantId: 'u' } as typeof state.snap;
    expect(await buildManifestFromNeon(doc())).toBeNull();
  });

  it('getManifestText: unknown version is null; a remembered document rebuilds once, then the store serves it', async () => {
    expect(await getManifestText('0123456789abcdef')).toBeNull();
    const d = doc();
    await rememberVersionDoc(d);
    const v = versionOf(d);
    const first = await getManifestText(v);
    expect(first).not.toBeNull();
    expect(JSON.parse(first!).version).toBe(v);
    const neonAfterFirst = neonCalls.length;
    expect(neonAfterFirst).toBeGreaterThan(0);
    const second = await getManifestText(v);
    expect(second).toBe(first);
    expect(neonCalls.length).toBe(neonAfterFirst);
    expect(await live().get(`manifest:${v}`)).toBe(first);
  });

  it('a document from another builder schema is refused; quiet hours come from the document', async () => {
    expect(await buildManifestFromNeon(doc({ schema: MANIFEST_SCHEMA + 1 }))).toBeNull();
    const m = await buildManifestFromNeon(doc({ quiet: '22-7' }));
    expect(m!.quietHours).toMatchObject({ from: 22, to: 7 });
    expect((await buildManifestFromNeon(doc({ quiet: '' })))!.quietHours).toBeNull();
  });

  it('a tampered version document is not served under a version it does not hash to', async () => {
    await live().set('vdoc:0123456789abcdef', JSON.stringify(doc()));
    expect(await getManifestText('0123456789abcdef')).toBeNull();
  });
});
