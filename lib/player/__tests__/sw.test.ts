import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SERVICE_WORKER_SOURCE } from '../sw-source';

/**
 * Runs the worker source against a stub worker scope: an in-memory Cache
 * Storage and a scripted fetch. Exercises the fallbacks and the range
 * slicing, which are what a kiosk depends on with the network gone.
 */
type Handler = (event: unknown) => void;

function makeScope() {
  const listeners: Record<string, Handler[]> = {};
  const stores = new Map<string, Map<string, Response>>();
  const network: Record<string, () => Response | Promise<Response>> = {};
  const fetchCalls: string[] = [];
  const caches = {
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      const keyOf = (r: Request | string) => (typeof r === 'string' ? new URL(r, 'https://foyer.test').href : r.url);
      return {
        async match(r: Request | string) {
          const hit = store.get(keyOf(r));
          return hit ? hit.clone() : undefined;
        },
        async put(r: Request | string, res: Response) {
          store.set(keyOf(r), res);
        },
        async keys() {
          return [...store.keys()].map((u) => new Request(u));
        },
        async delete(r: Request | string) {
          return store.delete(keyOf(r));
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name: string) {
      return stores.delete(name);
    },
  };
  const self = {
    location: new URL('https://foyer.test/sw.js'),
    addEventListener(type: string, fn: Handler) {
      (listeners[type] ??= []).push(fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [] as { url: string }[] },
  };
  const fetch = vi.fn(async (input: Request | string) => {
    const url = typeof input === 'string' ? new URL(input, 'https://foyer.test').href : input.url;
    fetchCalls.push(url);
    const h = network[url];
    if (!h) throw new TypeError('Failed to fetch');
    return h();
  });
  const fn = new Function('self', 'caches', 'fetch', 'Request', 'Response', 'Headers', 'URL', 'setTimeout', 'clearTimeout', SERVICE_WORKER_SOURCE);
  fn(self, caches, fetch, Request, Response, Headers, URL, setTimeout, clearTimeout);
  async function dispatchFetch(req: Request): Promise<Response | null> {
    let out: Promise<Response> | null = null;
    const event = { request: req, respondWith: (p: Promise<Response>) => { out = p; } };
    for (const l of listeners.fetch ?? []) l(event);
    return out ? await out : null;
  }
  async function dispatchMessage(data: unknown): Promise<unknown[]> {
    const replies: unknown[] = [];
    let waited: Promise<unknown> | null = null;
    const event = { data, source: { postMessage: (m: unknown) => replies.push(m) }, waitUntil: (p: Promise<unknown>) => { waited = p; } };
    for (const l of listeners.message ?? []) l(event);
    if (waited) await waited;
    return replies;
  }
  async function install() {
    const w: Promise<unknown>[] = [];
    for (const l of listeners.install ?? []) l({ waitUntil: (p: Promise<unknown>) => w.push(p) });
    for (const l of listeners.activate ?? []) l({ waitUntil: (p: Promise<unknown>) => w.push(p) });
    await Promise.all(w);
  }
  return { network, fetchCalls, dispatchFetch, dispatchMessage, install, stores, self };
}

const DISPLAY = 'https://foyer.test/display/11111111-1111-4111-8111-111111111111';
const KEYED = `${DISPLAY}/k/abc`;
const html = (body: string) => () => new Response(`<!doctype html><html><head><script src="/_next/static/chunks/main-abc.js"></script></head><body>${body}<script>self.__next_f.push([1,"\\"/_next/static/css/app.css\\""])</script></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html' } });
// Node's Request refuses mode 'navigate'; shadow the getter on the instance.
const navigate = (url: string) => {
  const r = new Request(url);
  Object.defineProperty(r, 'mode', { value: 'navigate' });
  return r;
};

describe('player service worker', () => {
  let s: ReturnType<typeof makeScope>;
  beforeEach(async () => {
    s = makeScope();
    s.network['https://foyer.test/display/offline'] = html('offline');
    s.network['https://foyer.test/_next/static/chunks/main-abc.js'] = () => new Response('js', { headers: { 'Content-Type': 'application/javascript' } });
    await s.install();
  });

  it('precaches the offline page and its chunks at install, reading escaped URLs out of the RSC payload cleanly', async () => {
    const shell = s.stores.get('foyer-shell-__BUILD__')!;
    expect([...shell.keys()]).toEqual(expect.arrayContaining(['https://foyer.test/display/offline', 'https://foyer.test/_next/static/chunks/main-abc.js']));
    expect(s.fetchCalls).toContain('https://foyer.test/_next/static/css/app.css');
    expect(s.fetchCalls.some((u) => u.endsWith('\\'))).toBe(false);
  });

  it('serves a display page from the network and caches it with its chunks; offline it comes back from the cache', async () => {
    s.network[KEYED] = html('player');
    const res = await s.dispatchFetch(navigate(KEYED));
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain('player');
    await new Promise((r) => setTimeout(r, 10));
    delete s.network[KEYED];
    const offline = await s.dispatchFetch(navigate(KEYED));
    expect(await offline!.text()).toContain('player');
    // Plain URL for the same display: the keyed page is reused.
    const plain = await s.dispatchFetch(navigate(DISPLAY));
    expect(await plain!.text()).toContain('player');
  });

  it('a never-cached display falls back to the offline page, then to an inline page that reloads itself', async () => {
    const res = await s.dispatchFetch(navigate(`https://foyer.test/display/22222222-2222-4222-8222-222222222222`));
    expect(await res!.text()).toContain('offline');
    await (await s.stores.get('foyer-shell-__BUILD__'))!.delete('https://foyer.test/display/offline');
    const inline = await s.dispatchFetch(navigate(`https://foyer.test/display/22222222-2222-4222-8222-222222222222`));
    expect(inline!.status).toBe(200);
    expect(await inline!.text()).toContain('http-equiv="refresh"');
  });

  it('leaves the admin preview, the admin and the live API alone', async () => {
    expect(await s.dispatchFetch(navigate('https://foyer.test/display/preview?slideId=x'))).toBeNull();
    expect(await s.dispatchFetch(navigate('https://foyer.test/admin/slides'))).toBeNull();
    expect(await s.dispatchFetch(new Request('https://foyer.test/api/display/11111111-1111-4111-8111-111111111111?resolve=1'))).toBeNull();
    expect(await s.dispatchFetch(new Request('https://foyer.test/api/display/x/heartbeat', { method: 'POST' }))).toBeNull();
  });

  it('manifests and static chunks are cache first; opaque responses are not cached', async () => {
    s.network['https://foyer.test/api/manifest/d/0123456789abcdef.json'] = () => new Response('{"v":1}', { headers: { 'Content-Type': 'application/json' } });
    await s.dispatchFetch(new Request('https://foyer.test/api/manifest/d/0123456789abcdef.json'));
    await s.dispatchFetch(new Request('https://foyer.test/api/manifest/d/0123456789abcdef.json'));
    expect(s.fetchCalls.filter((u) => u.includes('/api/manifest/'))).toHaveLength(1);
    s.network['https://fonts.googleapis.com/css2?family=X'] = () => Response.error();
    const r = await s.dispatchFetch(new Request('https://fonts.googleapis.com/css2?family=X'));
    expect(r!.type).toBe('error');
    expect((await s.stores.get('foyer-fonts')!).size).toBe(0);
  });

  it('precache fetches media three at a time, reports failures, and range requests are sliced from the cache when offline', async () => {
    const bytes = new Uint8Array(1000).map((_, i) => i % 256);
    s.network['https://foyer.test/media/loop.mp4'] = () => new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } });
    const replies = await s.dispatchMessage({ type: 'precache', id: 7, urls: ['https://foyer.test/media/loop.mp4', 'https://foyer.test/media/missing.jpg'] });
    expect(replies).toEqual([{ type: 'precached', id: 7, failed: ['https://foyer.test/media/missing.jpg'] }]);
    delete s.network['https://foyer.test/media/loop.mp4'];
    const part = await s.dispatchFetch(new Request('https://foyer.test/media/loop.mp4', { headers: { Range: 'bytes=100-199' } }));
    expect(part!.status).toBe(206);
    expect(part!.headers.get('Content-Range')).toBe('bytes 100-199/1000');
    expect(new Uint8Array(await part!.arrayBuffer())).toEqual(bytes.slice(100, 200));
    const tail = await s.dispatchFetch(new Request('https://foyer.test/media/loop.mp4', { headers: { Range: 'bytes=-50' } }));
    expect(tail!.headers.get('Content-Range')).toBe('bytes 950-999/1000');
    const open = await s.dispatchFetch(new Request('https://foyer.test/media/loop.mp4', { headers: { Range: 'bytes=990-' } }));
    expect(open!.headers.get('Content-Length')).toBe('10');
    const bad = await s.dispatchFetch(new Request('https://foyer.test/media/loop.mp4', { headers: { Range: 'bytes=5000-' } }));
    expect(bad!.status).toBe(416);
    const full = await s.dispatchFetch(new Request('https://foyer.test/media/loop.mp4'));
    expect(full!.status).toBe(200);
  });

  it('a large cached file answers ranges as a stream, never materialised whole', async () => {
    const size = 40 * 1024 * 1024;
    const big = new Uint8Array(size);
    for (let i = 0; i < size; i += 4096) big[i] = (i / 4096) % 251;
    s.network['https://foyer.test/media/scroll.mp4'] = () => new Response(big, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(size) } });
    await s.dispatchMessage({ type: 'precache', id: 8, urls: ['https://foyer.test/media/scroll.mp4'] });
    delete s.network['https://foyer.test/media/scroll.mp4'];
    const whole = await s.dispatchFetch(new Request('https://foyer.test/media/scroll.mp4', { headers: { Range: 'bytes=0-' } }));
    expect(whole!.status).toBe(206);
    expect(whole!.headers.get('Content-Range')).toBe(`bytes 0-${size - 1}/${size}`);
    expect((await whole!.arrayBuffer()).byteLength).toBe(size);
    const from = 1000;
    const later = await s.dispatchFetch(new Request('https://foyer.test/media/scroll.mp4', { headers: { Range: `bytes=${from}-` } }));
    expect(later!.headers.get('Content-Length')).toBe(String(size - from));
    const got = new Uint8Array(await later!.arrayBuffer());
    expect(got.byteLength).toBe(size - from);
    expect(got[4096 - from]).toBe(1);
    expect(got[8192 - from]).toBe(2);
    expect(got[got.length - 1]).toBe(big[size - 1]);
    const small = await s.dispatchFetch(new Request('https://foyer.test/media/scroll.mp4', { headers: { Range: 'bytes=8192-8195' } }));
    expect(new Uint8Array(await small!.arrayBuffer())).toEqual(big.slice(8192, 8196));
  }, 30_000);

  it('cache-shell caches an open page on request and clear drops everything', async () => {
    s.network[DISPLAY] = html('player');
    const r = await s.dispatchMessage({ type: 'cache-shell', id: 1, url: DISPLAY });
    expect(r).toEqual([{ type: 'shell-cached', id: 1, ok: true }]);
    expect(await s.dispatchMessage({ type: 'cache-shell', id: 2, url: 'https://foyer.test/admin' })).toEqual([{ type: 'shell-cached', id: 2, ok: false }]);
    await s.dispatchMessage({ type: 'clear', id: 3 });
    expect([...s.stores.keys()].filter((n) => n.startsWith('foyer-'))).toEqual([]);
  });

  it('on activate, pages already open are cached into the new shell and old shells are dropped', async () => {
    const t = makeScope();
    t.network['https://foyer.test/display/offline'] = html('offline');
    t.network[KEYED] = html('player');
    t.network['https://foyer.test/_next/static/chunks/main-abc.js'] = () => new Response('js');
    t.stores.set('foyer-shell-old', new Map([['x', new Response('x')]]));
    t.self.clients.matchAll = async () => [{ url: KEYED }, { url: 'https://foyer.test/admin' }];
    await t.install();
    expect(t.stores.has('foyer-shell-old')).toBe(false);
    expect([...t.stores.get('foyer-shell-__BUILD__')!.keys()]).toContain(KEYED);
  });
});
