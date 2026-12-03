import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

vi.mock('@/lib/db/client', () => ({ db: {} }));
const { hashUrl, extOf } = await import('../hash');

describe('media hashes', () => {
  it('hashes a bundled file from public/media and refuses traversal', async () => {
    const files = readdirSync(path.join(process.cwd(), 'public', 'media')).filter((f) => /\.(png|jpg|mp4)$/.test(f));
    const f = files[0];
    const h = await hashUrl(`/media/${f}`);
    const buf = readFileSync(path.join(process.cwd(), 'public', 'media', f));
    expect(h).toEqual({ sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
    expect(await hashUrl('/media/../../package.json')).toBeNull();
    expect(await hashUrl('https://example.com/x.jpg')).toBeNull();
  });
  it('extracts an extension for the hash-named copy', () => {
    expect(extOf('/media/hero-2026-landscape.mp4')).toBe('mp4');
    expect(extOf('https://x.public.blob.vercel-storage.com/t/Logo-AbC123.PNG?x=1')).toBe('png');
    expect(extOf('/media/noext')).toBe('bin');
  });
});
