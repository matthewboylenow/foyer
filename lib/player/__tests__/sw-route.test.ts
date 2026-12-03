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
  it('the worker leaves the player API and admin alone', () => {
    // Only these path families are handled; /api/display, /api/errors and
    // /admin never go through the worker.
    for (const p of ['/display/', '/_next/static/', '/api/manifest/', '/media/']) expect(SERVICE_WORKER_SOURCE).toContain(p);
    expect(SERVICE_WORKER_SOURCE).not.toContain("'/api/display");
    expect(SERVICE_WORKER_SOURCE).not.toContain('/admin');
  });
});
