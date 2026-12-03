import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { localMediaMap, remapResolved, _resetLocalMediaProbe } from '../local-media';

const entries = [
  { url: '/media/a.mp4', sha256: 'a'.repeat(64), bytes: 10, ext: 'mp4' },
  { url: '/media/b.jpg', sha256: 'b'.repeat(64), bytes: 10, ext: 'jpg' },
  { url: '/media/c.jpg' },
];

describe('local media store', () => {
  beforeEach(() => _resetLocalMediaProbe());
  afterEach(() => vi.unstubAllGlobals());

  it('maps only the hashed files the store reports ready', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/ready?sha=')) return new Response('{"ready":[],"missing":[]}');
      return new Response(JSON.stringify({ ready: ['a'.repeat(64)], missing: ['b'.repeat(64)] }));
    }));
    const map = await localMediaMap(entries);
    expect([...map]).toEqual([['/media/a.mp4', `http://127.0.0.1:8787/${'a'.repeat(64)}.mp4`]]);
    const slides = remapResolved([{ id: 's', resolvedMedia: { bgVideoUrl: '/media/a.mp4', bgImageUrl: '/media/b.jpg' } }], map);
    expect(slides[0].resolvedMedia).toEqual({ bgVideoUrl: `http://127.0.0.1:8787/${'a'.repeat(64)}.mp4`, bgImageUrl: '/media/b.jpg' });
  });

  it('a device without the store probes once and leaves URLs alone', async () => {
    vi.stubGlobal('window', {});
    const f = vi.fn(async () => { throw new TypeError('refused'); });
    vi.stubGlobal('fetch', f);
    expect((await localMediaMap(entries)).size).toBe(0);
    expect((await localMediaMap(entries)).size).toBe(0);
    expect(f).toHaveBeenCalledTimes(1);
    const slides = [{ id: 's', resolvedMedia: { bgImageUrl: '/media/b.jpg' } }];
    expect(remapResolved(slides, new Map())).toBe(slides);
  });
});
