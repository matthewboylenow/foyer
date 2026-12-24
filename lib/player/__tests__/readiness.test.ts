import { describe, it, expect } from 'vitest';
import { planReadiness, holdFor, msUntilOverrideEnd, usableDefault, LARGE_MEDIA_BYTES } from '../readiness';

const big = LARGE_MEDIA_BYTES + 1;
const media = [
  { url: '/media/a.jpg', sha256: 'a'.repeat(64), bytes: 1000, ext: 'jpg' },
  { url: 'https://x.public.blob.vercel-storage.com/scroll.mp4', sha256: 'b'.repeat(64), bytes: big, ext: 'mp4' },
  { url: '/media/c.png' },
];
const urls = media.map((m) => m.url);

describe('readiness plan', () => {
  it('a Pi: small files are precached, a large one waits for the store, what the store has needs nothing', () => {
    const plan = planReadiness(urls, media, new Set(['/media/a.jpg']), true);
    expect(plan).toEqual({ precache: ['/media/c.png'], awaitLocal: ['https://x.public.blob.vercel-storage.com/scroll.mp4'], stream: [] });
    expect(holdFor(plan, [])).toBe(60_000);
    expect(holdFor(plan, ['/media/c.png'])).toBe(600_000);
  });
  it('a browser device: the large file streams and nothing waits for it', () => {
    const plan = planReadiness(urls, media, new Set(), false);
    expect(plan.awaitLocal).toEqual([]);
    expect(plan.stream).toEqual(['https://x.public.blob.vercel-storage.com/scroll.mp4']);
    expect(plan.precache).toEqual(['/media/a.jpg', '/media/c.png']);
  });
  it('the store has the large file: nothing to wait for at all', () => {
    const plan = planReadiness(urls, media, new Set(urls), true);
    expect(plan).toEqual({ precache: [], awaitLocal: [], stream: [] });
  });
});

describe('offline expiry', () => {
  it('counts down to the override end and treats the past as due now', () => {
    const now = Date.parse('2027-01-03T23:59:00Z');
    expect(msUntilOverrideEnd({ id: 'o', endsAt: '2027-01-04T05:00:00Z' }, now)).toBe(5 * 3600_000 + 60_000);
    expect(msUntilOverrideEnd({ id: 'o', endsAt: '2027-01-01T00:00:00Z' }, now)).toBe(0);
    expect(msUntilOverrideEnd({ id: 'o', endsAt: null }, now)).toBeNull();
    expect(msUntilOverrideEnd(null, now)).toBeNull();
  });
  it('a saved default is usable only for the same display and with slides', () => {
    expect(usableDefault({ displayId: 'd', slides: [{}] }, 'd')).toBe(true);
    expect(usableDefault({ displayId: 'x', slides: [{}] }, 'd')).toBe(false);
    expect(usableDefault({ slides: [] }, 'd')).toBe(false);
    expect(usableDefault(null, 'd')).toBe(false);
  });
});
