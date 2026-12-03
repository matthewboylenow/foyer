import { describe, it, expect } from 'vitest';
import { GET } from '@/app/sw.js/route';
import { SERVICE_WORKER_SOURCE } from '../sw-source';

describe('GET /sw.js', () => {
  it('serves the worker as JavaScript with the build baked in and no browser caching', async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234567890';
    const res = await GET();
    expect(res.headers.get('Content-Type')).toContain('javascript');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(res.headers.get('Service-Worker-Allowed')).toBe('/');
    const text = await res.text();
    expect(text).toContain("const BUILD = 'abcdef123456'");
    expect(text).not.toContain('__BUILD__');
    expect(text).toContain("addEventListener('fetch'");
  });
  it('falls back to a per-build id when no commit is known', async () => {
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    const text = await (await GET()).text();
    expect(text).toMatch(/const BUILD = 'b[0-9a-z]+'/);
    expect(SERVICE_WORKER_SOURCE).toContain('__BUILD__');
  });
});
