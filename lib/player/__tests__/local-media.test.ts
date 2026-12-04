import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { localMediaMap, remapResolved, _resetLocalMediaProbe, isLocalMediaUrl, isLocalMediaRequest, localMediaFailed } from '../local-media';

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

  it('recognises local URLs, also wrapped by the image optimizer', () => {
    const local = 'http://127.0.0.1:8787/' + 'b'.repeat(64) + '.jpg';
    expect(isLocalMediaUrl(local)).toBe(true);
    expect(isLocalMediaUrl('/media/b.jpg')).toBe(false);
    expect(isLocalMediaUrl('http://127.0.0.1:9999/x.jpg')).toBe(false);
    expect(isLocalMediaRequest(`/_next/image?url=${encodeURIComponent(local)}&w=1080&q=75`)).toBe(true);
    expect(isLocalMediaRequest(`https://foyer.example/_next/image?url=${encodeURIComponent('/media/b.jpg')}&w=1080&q=75`)).toBe(false);
    expect(isLocalMediaRequest(undefined)).toBe(false);
  });

  it('a failed local file turns the store off for a while; URLs go back to the CDN', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ready: ['b'.repeat(64)], missing: [] }), { status: 200 })));
    expect((await localMediaMap(entries)).size).toBe(1);
    expect(localMediaFailed()).toBe(true);
    expect((await localMediaMap(entries)).size).toBe(0); // negative TTL: no probe, no map
    expect(localMediaFailed()).toBe(false); // already off
  });

  it('after the negative TTL the store is probed again', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ready: ['b'.repeat(64)], missing: [] }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      expect((await localMediaMap(entries)).size).toBe(1);
      localMediaFailed();
      vi.setSystemTime(new Date('2026-12-04T12:05:00Z'));
      expect((await localMediaMap(entries)).size).toBe(0);
      vi.setSystemTime(new Date('2026-12-04T12:11:00Z'));
      expect((await localMediaMap(entries)).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
