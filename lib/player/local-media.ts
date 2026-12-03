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
