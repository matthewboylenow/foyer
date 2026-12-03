import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MemoryStore } from '@/lib/live/store';
import { setLiveStore, live } from '@/lib/live';

vi.mock('@/lib/db/client', () => ({ db: { query: { displays: { findFirst: async () => null }, playlistSnapshots: { findFirst: async () => null }, settings: { findFirst: async () => null }, media: { findMany: async () => [] } } } }));

const { GET } = await import('@/app/api/manifest/[displayId]/[file]/route');
const DISPLAY = '11111111-1111-4111-8111-111111111111';
const call = (displayId: string, file: string) => GET(new Request('http://x/'), { params: Promise.resolve({ displayId, file }) });

describe('GET /api/manifest/<display>/<version>.json', () => {
  beforeEach(() => setLiveStore(new MemoryStore()));

  it('rejects non-version names and unknown versions without caching the miss', async () => {
    expect((await call(DISPLAY, '../etc/passwd')).status).toBe(404);
    expect((await call(DISPLAY, 'latest.json')).status).toBe(404);
    const unknown = await call(DISPLAY, '0123456789abcdef.json');
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('Cache-Control')).toBe('no-store');
  });

  it('serves a known manifest immutably, only under its own display', async () => {
    await live().set('manifest:0123456789abcdef', JSON.stringify({ version: '0123456789abcdef', displayId: DISPLAY, slides: [] }));
    const res = await call(DISPLAY, '0123456789abcdef.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect((await res.json()).displayId).toBe(DISPLAY);
    expect((await call('22222222-2222-4222-8222-222222222222', '0123456789abcdef.json')).status).toBe(404);
  });
});
