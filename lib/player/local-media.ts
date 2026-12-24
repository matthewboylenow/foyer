/**
 * A Raspberry Pi keeps the playlist's media on disk and serves it from
 * 127.0.0.1:8787 (public/pi/foyer-media-server.py). The page asks that
 * server which hashes it has and plays those files locally; anything else
 * comes from the CDN through the service worker. Loopback is a secure
 * context, so the HTTPS page may use it. On any other device the probe
 * fails once and nothing changes.
 */
const LOCAL = 'http://127.0.0.1:8787';
const PROBE_TIMEOUT_MS = 1500;

export interface ManifestMediaEntry {
  url: string;
  sha256?: string;
  bytes?: number;
  ext?: string;
}

let present: boolean | null = null;
let probedAt = 0;
/** A missing store is re-probed after this long (the server may start after Chromium). */
const NEGATIVE_TTL_MS = 10 * 60_000;

async function probe(): Promise<boolean> {
  if (present === true) return true;
  if (present === false && Date.now() - probedAt < NEGATIVE_TTL_MS) return false;
  probedAt = Date.now();
  if (typeof window === 'undefined') return false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    const res = await fetch(`${LOCAL}/ready?sha=`, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(t);
    present = res.ok;
  } catch {
    present = false;
  }
  return present;
}

/** Is this a URL the Pi's own media server serves? Such a URL must reach
 *  the browser as is: never through next/image (the optimizer runs on
 *  Vercel, which cannot reach 127.0.0.1 on the Pi) and never through the
 *  service worker. */
export function isLocalMediaUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && url.startsWith(`${LOCAL}/`);
}

/** Did a failed resource request involve the local store, directly or
 *  wrapped by the image optimizer (`/_next/image?url=http%3A%2F%2F127.0.0.1…`)? */
export function isLocalMediaRequest(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  if (isLocalMediaUrl(url)) return true;
  try {
    const u = new URL(url, 'https://x.invalid');
    const inner = u.searchParams.get('url');
    return inner !== null && isLocalMediaUrl(inner);
  } catch {
    return false;
  }
}

/** A local file failed to load although the store said it was ready: stop
 *  using the store for NEGATIVE_TTL_MS so slides play from the CDN instead
 *  of being skipped. Returns false when the store was not in use. */
export function localMediaFailed(): boolean {
  if (present !== true) return false;
  present = false;
  probedAt = Date.now();
  return true;
}

/** For testing. */
export function _resetLocalMediaProbe(): void {
  present = null;
  probedAt = 0;
}

/** CDN URL → local URL for every hashed file the Pi has on disk. Empty
 *  when there is no local store. */
export async function localMediaMap(entries: ManifestMediaEntry[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const hashed = entries.filter((e) => e.sha256 && e.ext);
  if (hashed.length === 0 || !(await probe())) return out;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(`${LOCAL}/ready?sha=${hashed.map((e) => e.sha256).join(',')}`, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(t);
    if (!res.ok) return out;
    const { ready } = (await res.json()) as { ready: string[] };
    const have = new Set(ready);
    for (const e of hashed) if (have.has(e.sha256!)) out.set(e.url, `${LOCAL}/${e.sha256}.${e.ext}`);
  } catch {
    /* no local store after all */
  }
  return out;
}

/** Is the Pi's store answering right now (probed, with the negative TTL)? */
export async function localStorePresent(): Promise<boolean> {
  return probe();
}

/** Rewrite a slide's resolved media through the map. */
export function remapResolved<T extends { resolvedMedia?: Record<string, string> }>(slides: T[], map: Map<string, string>): T[] {
  if (map.size === 0) return slides;
  return slides.map((s) => {
    if (!s.resolvedMedia) return s;
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.resolvedMedia)) next[k] = map.get(v) ?? v;
    return { ...s, resolvedMedia: next };
  });
}
