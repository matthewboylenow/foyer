import { describe, it, expect } from 'vitest';
import { mediaUrlsOf } from '../media';

describe('mediaUrlsOf', () => {
  it('prefers the manifest list, sorted and unique', () => {
    expect(mediaUrlsOf({ media: [{ url: '/media/b.jpg' }, { url: '/media/a.mp4' }, { url: '/media/b.jpg' }], slides: [{ resolvedMedia: { logoUrl: '/media/zzz.png' } }] })).toEqual(['/media/a.mp4', '/media/b.jpg']);
  });
  it('falls back to the slides (older cached playlists and fixtures)', () => {
    expect(mediaUrlsOf({ slides: [{ resolvedMedia: { bgImageUrl: '/media/x.jpg', logoUrl: '/media/l.png' } }, { resolvedMedia: { bgImageUrl: '/media/x.jpg' } }, { resolvedMedia: undefined }] })).toEqual(['/media/l.png', '/media/x.jpg']);
    expect(mediaUrlsOf({})).toEqual([]);
  });
});
