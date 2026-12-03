/**
 * Source of the player's service worker (served by app/sw.js/route.ts
 * with `__BUILD__` replaced). Kept as a string so it is part of the
 * server bundle and versioned with the deploy. Plain JavaScript: this
 * runs in the worker, not in Node.
 *
 * What it does, and only this:
 *  - Navigations under /display/*: network first (8 s), then the cached
 *    copy of that page, then any cached shell for the same display, then
 *    /display/offline. A kiosk never sees a browser error page.
 *  - /_next/static/*, /api/manifest/*: immutable, cache first.
 *  - Media (/media/*, Blob storage, /_next/image) and Google Fonts: cache
 *    first, filled on miss; range requests for video are answered from
 *    the cached full body when the network is away.
 *  - Everything else (/api/display, heartbeat, errors, admin): untouched.
 *  - Messages: {type:'precache', urls, id} fetches media into the cache
 *    and answers {type:'precached', id, failed:[...]} so the player can
 *    hold a new playlist until its media is ready; {type:'clear'} drops
 *    every cache (PlayerBoundary, after repeated crashes).
 */
export const SERVICE_WORKER_SOURCE = String.raw`
'use strict';
const BUILD = '__BUILD__';
const SHELL = 'foyer-shell-' + BUILD;
const MANIFESTS = 'foyer-manifests';
const MEDIA = 'foyer-media';
const FONTS = 'foyer-fonts';
const KEEP = new Set([SHELL, MANIFESTS, MEDIA, FONTS]);
const OFFLINE_URL = '/display/offline';
const NETWORK_TIMEOUT_MS = 8000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((c) => c.add(new Request(OFFLINE_URL, { cache: 'reload' })).catch(() => {})).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith('foyer-') && !KEEP.has(n)).map((n) => caches.delete(n)))).then(() => self.clients.claim()),
  );
});

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

function isMedia(url) {
  return url.origin === self.location.origin
    ? url.pathname.startsWith('/media/') || url.pathname.startsWith('/_next/image')
    : /\.public\.blob\.vercel-storage\.com$/.test(url.hostname);
}
function isFont(url) {
  return url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
}

async function cacheFirst(cacheName, request) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok || res.type === 'opaque') cache.put(request, res.clone()).catch(() => {});
  return res;
}

// A <video> asks for byte ranges. Online, pass through (the CDN answers
// 206). Offline, slice the cached full body ourselves.
async function mediaResponse(request) {
  const url = new URL(request.url);
  const range = request.headers.get('range');
  const cache = await caches.open(MEDIA);
  const key = new Request(url.href, { method: 'GET' });
  if (!range) {
    const hit = await cache.match(key, { ignoreVary: true });
    if (hit) return hit;
    const res = await fetch(request);
    if (res.ok && res.status === 200) cache.put(key, res.clone()).catch(() => {});
    return res;
  }
  try {
    return await fetch(request);
  } catch (e) {
    const hit = await cache.match(key, { ignoreVary: true });
    if (!hit) throw e;
    const buf = await hit.arrayBuffer();
    const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(Number(m[2]), buf.byteLength - 1) : buf.byteLength - 1;
    if (start >= buf.byteLength) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + buf.byteLength } });
    const h = new Headers();
    h.set('Content-Type', hit.headers.get('Content-Type') || 'application/octet-stream');
    h.set('Content-Range', 'bytes ' + start + '-' + end + '/' + buf.byteLength);
    h.set('Content-Length', String(end - start + 1));
    h.set('Accept-Ranges', 'bytes');
    return new Response(buf.slice(start, end + 1), { status: 206, headers: h });
  }
}

async function shellResponse(request) {
  const cache = await caches.open(SHELL);
  const url = new URL(request.url);
  try {
    const res = await withTimeout(fetch(request), NETWORK_TIMEOUT_MS);
    if (res.ok) cache.put(url.href, res.clone()).catch(() => {});
    if (res.ok || res.status === 404) return res;
    throw new Error('status ' + res.status);
  } catch (e) {
    const exact = await cache.match(url.href, { ignoreSearch: true });
    if (exact) return exact;
    // Same display, another address (keyed vs plain URL).
    const m = /^\/display\/([^/]+)/.exec(url.pathname);
    if (m) {
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname.startsWith('/display/' + m[1])) {
          const r = await cache.match(req);
          if (r) return r;
        }
      }
    }
    const offline = await cache.match(OFFLINE_URL);
    if (offline) return offline;
    return new Response('<!doctype html><html><body style="margin:0;background:#101c3a"></body></html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate') {
    if (url.origin === self.location.origin && url.pathname.startsWith('/display/')) event.respondWith(shellResponse(req));
    return;
  }
  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith('/_next/static/')) return event.respondWith(cacheFirst(SHELL, req));
    if (url.pathname.startsWith('/api/manifest/')) return event.respondWith(cacheFirst(MANIFESTS, req));
  }
  if (isMedia(url)) return event.respondWith(mediaResponse(req));
  if (isFont(url)) return event.respondWith(cacheFirst(FONTS, req));
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const reply = (msg) => { if (event.source) event.source.postMessage(msg); };
  if (data.type === 'precache' && Array.isArray(data.urls)) {
    event.waitUntil((async () => {
      const cache = await caches.open(MEDIA);
      const failed = [];
      await Promise.all(data.urls.map(async (u) => {
        try {
          const key = new Request(u, { method: 'GET' });
          if (await cache.match(key, { ignoreVary: true })) return;
          const res = await fetch(key);
          if (!res.ok) throw new Error('status ' + res.status);
          await cache.put(key, res);
        } catch (e) {
          failed.push(u);
        }
      }));
      reply({ type: 'precached', id: data.id, failed });
    })());
  } else if (data.type === 'clear') {
    event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith('foyer-')).map((n) => caches.delete(n)))).then(() => reply({ type: 'cleared', id: data.id })));
  } else if (data.type === 'cached?' && Array.isArray(data.urls)) {
    event.waitUntil((async () => {
      const cache = await caches.open(MEDIA);
      const missing = [];
      for (const u of data.urls) if (!(await cache.match(new Request(u, { method: 'GET' }), { ignoreVary: true }))) missing.push(u);
      reply({ type: 'cached', id: data.id, missing });
    })());
  }
});
`;
