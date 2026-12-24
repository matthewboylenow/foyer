/**
 * Source of the player's service worker (served by app/sw.js/route.ts
 * with `__BUILD__` replaced). Kept as a string so it is part of the
 * server bundle and versioned with the deploy. Plain JavaScript: this
 * runs in the worker, not in Node. Tested in lib/player/__tests__/sw.test.ts
 * by evaluating it against a stub worker scope.
 *
 * What it does, and only this:
 *  - Navigations to a display page (/display/<uuid>, keyed or plain):
 *    network first (8 s), then the cached copy of that page, then any
 *    cached page for the same display, then /display/offline. A kiosk
 *    never sees a browser error page. /display/preview (the admin's) and
 *    everything else are untouched.
 *  - /_next/static/* and /api/manifest/*: immutable, cache first.
 *  - Media (/media/*, Blob storage, /_next/image) and Google Fonts: cache
 *    first, filled on miss; range requests for video are sliced from the
 *    cached full body when the network is away. Opaque (no-cors)
 *    responses are never cached: their status is invisible.
 *  - A page is cached when it is served through the worker AND when the
 *    worker takes over an already open page (activate) or is asked to
 *    ({type:'cache-shell', url}); the page's /_next/static chunks are
 *    cached with it, so an offline start has everything it needs.
 *  - Messages: {type:'precache', urls, id} fetches media into the cache
 *    (3 at a time) and answers {type:'precached', id, failed:[...]};
 *    {type:'clear', id} drops every cache (PlayerBoundary, after repeated
 *    crashes).
 *  - Everything else (/api/display, heartbeat, errors, admin): untouched.
 */
export const SERVICE_WORKER_SOURCE = String.raw`
'use strict';
const BUILD = '__BUILD__';
const SHELL = 'foyer-shell-' + BUILD;
const MANIFESTS = 'foyer-manifests';
const MEDIA = 'foyer-media';
const FONTS = 'foyer-fonts';
const KEEP = new Set([SHELL, MANIFESTS, MEDIA, FONTS]);
const OFFLINE_URL = new URL('/display/offline', self.location.origin).href;
const NETWORK_TIMEOUT_MS = 8000;
const MANIFESTS_MAX = 12;
const PRECACHE_CONCURRENCY = 3;
const DISPLAY_PATH = /^\/display\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/k\/[^/]+)?\/?$/i;

function isDisplayPage(url) {
  return url.origin === self.location.origin && DISPLAY_PATH.test(url.pathname);
}
function isMedia(url) {
  return url.origin === self.location.origin
    ? url.pathname.startsWith('/media/') || url.pathname.startsWith('/_next/image')
    : /\.public\.blob\.vercel-storage\.com$/.test(url.hostname);
}
function isFont(url) {
  return url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// Cache a page's HTML and the /_next/static files it references, so the
// page can start with no network at all.
async function cachePage(url, response) {
  const cache = await caches.open(SHELL);
  const res = response || await fetch(new Request(url, { cache: 'reload' }));
  if (!res || !res.ok) return false;
  const html = await res.clone().text();
  await cache.put(url, res);
  const assets = new Set();
  // Stops at a backslash too: the RSC payload holds URLs as escaped strings.
  const re = /\/_next\/static\/[^"'\s)>\\]+/g;
  let m;
  while ((m = re.exec(html))) assets.add(m[0].replace(/\\u0026/g, '&').replace(/&amp;/g, '&'));
  await Promise.all([...assets].map(async (a) => {
    try {
      if (await cache.match(a)) return;
      const r = await fetch(a);
      if (r.ok) await cache.put(a, r);
    } catch (e) { /* offline: the chunk is fetched when the network is back */ }
  }));
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(cachePage(OFFLINE_URL).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Pages already open when this build takes over: cache them into the
    // new shell before the old shell is dropped, or a deploy would leave a
    // kiosk unprotected until its next reload.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await Promise.all(clients.map(async (c) => {
      try {
        const u = new URL(c.url);
        // Bounded: a half-up network must not stall activation (and so the
        // claim) for ever; the page asks again with cache-shell.
        if (isDisplayPage(u)) await withTimeout(cachePage(u.href), NETWORK_TIMEOUT_MS * 2);
      } catch (e) { /* offline right now; the page asks again when it can */ }
    }));
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('foyer-') && !KEEP.has(n)).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

async function cacheFirst(cacheName, request) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) {
    cache.put(request, res.clone()).catch(() => {});
    if (cacheName === MANIFESTS) pruneManifests(cache).catch(() => {});
  }
  return res;
}

async function pruneManifests(cache) {
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - MANIFESTS_MAX))) await cache.delete(k);
}

function parseRange(header, size) {
  const m = /bytes=(\d*)-(\d*)/.exec(header || '');
  if (!m) return null;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const n = Math.min(Number(m[2]), size);
    return { start: size - n, end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { start, end };
}

// A <video> asks for byte ranges. Online, pass through (the CDN answers
// 206). Offline, slice the cached full body ourselves (a Blob slice is
// lazy: no copy of a large file in memory).
// A full-screen feature video is not for the browser cache (it would be
// stored twice on a Pi, and may not fit at all elsewhere); it plays from
// the Pi's store or streams.
const MAX_CACHE_BYTES = 150 * 1024 * 1024;
function cacheable(res) {
  const len = Number(res.headers.get('Content-Length') || 0);
  return res.ok && res.status === 200 && !(len > MAX_CACHE_BYTES);
}
// A screen with no local store (a browser, a TV) may keep a large file in
// the cache so a looping video is not streamed again every loop, if the
// browser has the room.
async function roomFor(bytes) {
  try {
    if (!navigator.storage || !navigator.storage.estimate) return false;
    const { quota, usage } = await navigator.storage.estimate();
    return (quota || 0) - (usage || 0) > bytes * 1.2;
  } catch (e) {
    return false;
  }
}

async function mediaResponse(request) {
  const url = new URL(request.url);
  const range = request.headers.get('range');
  const cache = await caches.open(MEDIA);
  const key = new Request(url.href, { method: 'GET' });
  if (!range) {
    const hit = await cache.match(key, { ignoreVary: true });
    if (hit) return hit;
    const res = await fetch(request);
    if (cacheable(res)) cache.put(key, res.clone()).catch(() => {});
    return res;
  }
  // Media URLs are immutable: a full copy in the cache answers ranges
  // directly (offline, and without streaming a large file again per loop).
  let hit = await cache.match(key, { ignoreVary: true });
  if (!hit) {
    try {
      // Headers must arrive within the timeout; a server that accepts the
      // connection but never answers (a router up before the uplink) counts
      // as away.
      return await withTimeout(fetch(request), NETWORK_TIMEOUT_MS);
    } catch (e) {
      hit = await cache.match(key, { ignoreVary: true });
      if (!hit) throw e;
    }
  }
  return rangeFromCached(hit, range);
}

// Bytes of a cached 200 response to serve a Range request. Small spans are
// sliced from a Blob; anything else is streamed (a span from byte 0 is the
// body itself; a later start skips bytes as they flow), so a gigabyte-scale
// cached video is never materialised whole for every request a <video>
// makes.
const SLICE_MAX = 32 * 1024 * 1024;
async function rangeFromCached(hit, range) {
  let size = Number(hit.headers.get('Content-Length') || 0);
  let blob = null;
  if (!(size > 0)) {
    blob = await hit.blob();
    size = blob.size;
  }
  const r = parseRange(range, size);
  if (!r || r.start >= size || r.start > r.end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  }
  const h = new Headers();
  h.set('Content-Type', hit.headers.get('Content-Type') || (blob && blob.type) || 'application/octet-stream');
  h.set('Content-Range', 'bytes ' + r.start + '-' + r.end + '/' + size);
  h.set('Content-Length', String(r.end - r.start + 1));
  h.set('Accept-Ranges', 'bytes');
  const span = r.end - r.start + 1;
  if (blob || span <= SLICE_MAX || !hit.body) {
    if (!blob) blob = await hit.blob();
    return new Response(blob.slice(r.start, r.end + 1), { status: 206, headers: h });
  }
  return new Response(hit.body.pipeThrough(byteWindow(r.start, r.end)), { status: 206, headers: h });
}

// Pass bytes [start, end] of a stream through, dropping the rest.
function byteWindow(start, end) {
  let pos = 0;
  return new TransformStream({
    transform(chunk, controller) {
      const from = pos;
      pos += chunk.byteLength;
      if (pos <= start || from > end) return;
      const a = Math.max(0, start - from);
      const b = Math.min(chunk.byteLength, end + 1 - from);
      controller.enqueue(a === 0 && b === chunk.byteLength ? chunk : chunk.subarray(a, b));
      if (pos > end) controller.terminate();
    },
  });
}


async function shellResponse(request) {
  const cache = await caches.open(SHELL);
  const url = new URL(request.url);
  try {
    const res = await withTimeout(fetch(request), NETWORK_TIMEOUT_MS);
    if (res.ok) cachePage(url.href, res.clone()).catch(() => {});
    if (res.ok || res.status === 404) return res;
    throw new Error('status ' + res.status);
  } catch (e) {
    const exact = await cache.match(url.href);
    if (exact) return exact;
    // Same display, another address (keyed vs plain URL); prefer the keyed
    // page, which carries the device's player key.
    const m = /^\/display\/([^/]+)/.exec(url.pathname);
    if (m) {
      const same = (await cache.keys()).filter((req) => new URL(req.url).pathname.startsWith('/display/' + m[1]));
      same.sort((a, b) => (b.url.includes('/k/') ? 1 : 0) - (a.url.includes('/k/') ? 1 : 0));
      for (const req of same) {
        const r = await cache.match(req);
        if (r) return r;
      }
    }
    const offline = await cache.match(OFFLINE_URL);
    if (offline) return offline;
    return new Response('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="30"><style>html,body{margin:0;height:100%;background:#101c3a;cursor:none}</style></head><body></body></html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate') {
    if (isDisplayPage(url)) event.respondWith(shellResponse(req));
    return;
  }
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/_next/static/')) return event.respondWith(cacheFirst(SHELL, req));
    if (url.pathname.startsWith('/api/manifest/')) return event.respondWith(cacheFirst(MANIFESTS, req));
  }
  if (isMedia(url)) return event.respondWith(mediaResponse(req));
  if (isFont(url)) return event.respondWith(cacheFirst(FONTS, req));
});

// Blob storage answers with CORS headers; should a host ever not, fall back
// to an opaque fetch so a publish is not held for ever (an opaque body
// cannot be range-sliced offline, so that video needs the network).
async function fetchFull(u) {
  const key = new Request(u, { method: 'GET' });
  try {
    const res = await fetch(key);
    if (!res.ok) throw new Error('status ' + res.status);
    return res;
  } catch (e) {
    const url = new URL(u, self.location.origin);
    if (url.origin === self.location.origin || !isMedia(url)) throw e;
    const opaque = await fetch(new Request(u, { method: 'GET', mode: 'no-cors' }));
    if (opaque.type !== 'opaque') throw e;
    return opaque;
  }
}

async function precache(urls, large) {
  const cache = await caches.open(MEDIA);
  const failed = [];
  const queue = [...urls];
  async function worker() {
    for (;;) {
      const u = queue.shift();
      if (u === undefined) return;
      try {
        const key = new Request(u, { method: 'GET' });
        if (await cache.match(key, { ignoreVary: true })) continue;
        const res = await fetchFull(u);
        if (!cacheable(res)) {
          const len = Number(res.headers.get('Content-Length') || 0);
          if (!(large && res.ok && res.status === 200 && (await roomFor(len)))) {
            if (res.body) res.body.cancel().catch(() => {});
            continue; // too large for this device: it streams, nothing to wait for
          }
        }
        await cache.put(key, res);
      } catch (e) {
        failed.push(u);
      }
    }
  }
  await Promise.all(Array.from({ length: PRECACHE_CONCURRENCY }, worker));
  return failed;
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const reply = (msg) => { if (event.source) event.source.postMessage(msg); };
  if (data.type === 'precache' && Array.isArray(data.urls)) {
    event.waitUntil(precache(data.urls, data.large === true).then((failed) => reply({ type: 'precached', id: data.id, failed })));
  } else if (data.type === 'cache-shell' && typeof data.url === 'string') {
    event.waitUntil((async () => {
      let ok = false;
      try { ok = isDisplayPage(new URL(data.url)) && await cachePage(data.url); } catch (e) { ok = false; }
      reply({ type: 'shell-cached', id: data.id, ok });
    })());
  } else if (data.type === 'clear') {
    event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith('foyer-')).map((n) => caches.delete(n)))).then(() => reply({ type: 'cleared', id: data.id })));
  }
});
`;
