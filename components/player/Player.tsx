'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { getImageProps } from 'next/image';
import { SlideFrame } from './SlideFrame';
import { SlideErrorBoundary } from './SlideErrorBoundary';
import { BgVideoStack } from './BgVideoStack';
import { FitCanvas } from './FitCanvas';
import { ManifestTheme } from './ManifestTheme';
import type { ManifestTheme as Theme } from '@/lib/manifest/build';
import { precacheMedia } from '@/lib/player/sw-client';
import { mediaUrlsOf } from '@/lib/player/media';
import { localMediaMap, remapResolved, isLocalMediaUrl, isLocalMediaRequest, localMediaFailed, localStorePresent, type ManifestMediaEntry } from '@/lib/player/local-media';
import { NativeVideoController, nativePlayerAvailable, shaOf, RETRY_MS as NATIVE_RETRY_MS, type NativeState } from '@/lib/player/native-video';
import { planReadiness, holdFor, msUntilOverrideEnd, usableDefault } from '@/lib/player/readiness';
import { buildShuffledPool, slidesHaveChanged } from './shuffle';
import { templates } from '@/components/templates';
import { reportError } from '@/lib/reportError';
import { reloadPlayer } from '@/lib/player-reload';
import type { SlideOrientation } from '@/lib/db/schema';

type PlayerSlide = {
  id: string;
  tenantId: string;
  templateType: keyof typeof templates;
  title: string;
  content: Record<string, unknown>;
  scheduleType: 'evergreen' | 'dated';
  startAt: string | Date | null;
  endAt: string | Date | null;
  targetDisplays: unknown;
  active: boolean;
  weight: number;
  durationOverrideSec: number | null;
  priority?: boolean;
  pin?: string | null;
  collectionId: string | null;
  displayOrder: number;
  createdAt: string | Date;
  updatedAt: string | Date;
  createdBy: string | null;
  updatedBy: string | null;
  resolvedMedia?: Record<string, string>;
};

type ApiResponse = {
  orientation: SlideOrientation;
  /** From the server: when to beat slowly (overnight). */
  quietHours?: { from: number; to: number; tz: string; heartbeatSec: number } | null;
  slides: PlayerSlide[];
  /** Every media URL the slides reference, with hashes when known (lib/manifest/build.ts). */
  media?: ManifestMediaEntry[] | null;
  /** Manifest version (lib/manifest/pointer.ts). */
  version?: string | null;
  /** Tenant theme shipped with the manifest (lib/manifest/build.ts). */
  theme?: Theme | null;
  /** The override this playlist is (lib/manifest/build.ts), for offline expiry. */
  override?: { id: string; name?: string; endsAt: string | null; empty?: boolean } | null;
  displayId?: string;
};

// The manifest shape ({ orientation, slides, version, theme?, quietHours? })
// is a superset of the v1 cache entry, so old entries still load (theme
// falls back to the defaults until the next fetch).
const CACHE_KEY_PREFIX = 'lastFetch.v1';
/** The last playlist with no override: what the screen goes back to if an
 *  override ends while the server cannot be reached. */
const DEFAULT_KEY_PREFIX = 'lastDefault.v1';
// The heartbeat (every HEARTBEAT_MS) carries the server's playlist version,
// so we only fetch the playlist when it changes. The poll below is a
// safety net for the case where heartbeats fail but GETs succeed; it asks
// only for the version (no database) and stops there when nothing moved.
/**
 * Load the playlist: ask which version this screen should be on (cheap, no
 * database), then fetch that immutable manifest through the browser's HTTP
 * cache (the CDN keeps it for a year). A server that answers the first
 * step with a playlist (before the first publish, or a test fixture) is
 * accepted as is. Returns null when nothing changed or nothing answered.
 */
async function fetchPlaylist(displayId: string, knownVersion: string | null, initial = false): Promise<ApiResponse | null> {
  // The plain URL is counted server-side as a page load and redirects
  // straight to the manifest; polls use ?resolve=1, which is not counted.
  const res = await fetch(`/api/display/${displayId}${initial ? '' : '?resolve=1'}`, { cache: 'no-store', redirect: 'follow' });
  if (!res.ok) return null;
  const data = (await res.json()) as ApiResponse & { url?: string };
  if (data?.slides) return data;
  if (typeof data?.url !== 'string') return null;
  if (data.version && data.version === knownVersion) return null;
  const m = await fetch(data.url, { redirect: 'follow' });
  if (!m.ok) return null;
  const manifest = (await m.json()) as ApiResponse;
  return manifest?.slides ? manifest : null;
}

/** The slides as they go on screen: media the Pi holds locally is played
 *  from 127.0.0.1, the rest from the CDN. */
async function forScreen(data: ApiResponse): Promise<PlayerSlide[]> {
  const map = await localMediaMap(data.media ?? []);
  return remapResolved(data.slides, map);
}

const HEARTBEAT_MS = 60_000;
const POLL_INTERVAL_MS = 15 * 60_000;
/** How long a new playlist may take to get its media cached before we give
 *  up on it for now and keep playing the one we have. */
const MEDIA_READY_MS = 90_000;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function loadFromCache(displayId: string): ApiResponse | null {
  try {
    const raw = localStorage.getItem(`${CACHE_KEY_PREFIX}:${displayId}`);
    if (!raw) return null;
    const { data, savedAt } = JSON.parse(raw) as { data: ApiResponse; savedAt: number };
    if (Date.now() - savedAt > CACHE_TTL_MS) return null;
    return data;
  } catch {
    return null;
  }
}

function loadDefault(displayId: string): ApiResponse | null {
  try {
    const raw = localStorage.getItem(`${DEFAULT_KEY_PREFIX}:${displayId}`);
    return raw ? (JSON.parse(raw) as { data: ApiResponse }).data : null;
  } catch {
    return null;
  }
}

/** Remember a playlist as the default when it carries no override; keep the
 *  previous default while an override is on. */
function noteDefault(displayId: string, data: ApiResponse) {
  if (data.override) return;
  try {
    localStorage.setItem(`${DEFAULT_KEY_PREFIX}:${displayId}`, JSON.stringify({ data, savedAt: Date.now() }));
  } catch {
    /* quota: the override simply will not expire offline */
  }
}

/** A screen whose first playlist on this build is already an override has
 *  no default to fall back to offline: fetch the display's no-override
 *  playlist once and keep it (its small media is cached in the background). */
let ensuringDefault = false;
async function ensureDefaultSaved(displayId: string, data: ApiResponse) {
  if (!data.override || loadDefault(displayId) || ensuringDefault) return;
  ensuringDefault = true;
  try {
    const res = await fetch(`/api/display/${displayId}?resolve=1&default=1`, { cache: 'no-store' });
    if (!res.ok) return;
    const { url } = (await res.json()) as { url?: string };
    if (!url) return;
    const m = await fetch(url);
    if (!m.ok) return;
    const def = (await m.json()) as ApiResponse;
    if (def.override || !Array.isArray(def.slides) || def.slides.length === 0) return;
    noteDefault(displayId, def);
    const local = await localMediaMap(def.media ?? []);
    void precacheMedia(planReadiness(mediaUrlsOf(def), def.media, new Set(local.keys()), true).precache, 10 * 60_000);
  } catch {
    /* next refetch tries again */
  } finally {
    ensuringDefault = false;
  }
}

function saveToCache(displayId: string, data: ApiResponse) {
  try {
    localStorage.setItem(
      `${CACHE_KEY_PREFIX}:${displayId}`,
      JSON.stringify({ data, savedAt: Date.now() }),
    );
  } catch {
    // localStorage unavailable or full — skip
  }
}

const FALLBACK_SLIDE: PlayerSlide = {
  id: '__fallback__',
  tenantId: '',
  templateType: 'parish_identity',
  title: 'Fallback',
  content: {
    templateType: 'parish_identity',
    headline: 'Welcome',
    subline: '',
  },
  scheduleType: 'evergreen',
  startAt: null,
  endAt: null,
  targetDisplays: [],
  active: true,
  weight: 1,
  durationOverrideSec: null,
  priority: false,
  pin: null,
  displayOrder: 0,
  collectionId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: null,
  updatedBy: null,
};

/** Nothing is drawn over a video override, and the Pi holds its file. */
function isNativeSlide(s: PlayerSlide | undefined): boolean {
  return s?.templateType === 'video_loop' && shaOf(s.resolvedMedia?.bgVideoUrl ?? '') !== null;
}

/**
 * Hands a full-screen video to the Pi's own player when there is one
 * (lib/player/native-video.ts). `covering`: that player has the screen, or
 * is about to. `browserUrl`: it could not, so the page plays this one.
 */
function useNativeVideo(pool: PlayerSlide[], index: number, displayId: string) {
  const [available, setAvailable] = useState(false);
  const [state, setState] = useState<{ url: string; state: NativeState } | null>(null);
  const controller = useRef<NativeVideoController | null>(null);

  // Asked only where it could matter, and again now and then: the player may
  // start after the page. Once it has answered, a later failure is the
  // controller's to handle.
  const eligible = pool.some(isNativeSlide);
  useEffect(() => {
    if (!eligible || available) return;
    let live = true;
    const ask = async () => {
      if ((await nativePlayerAvailable()) && live) setAvailable(true);
    };
    void ask();
    const t = setInterval(ask, NATIVE_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [eligible, available]);

  useEffect(() => {
    const c = new NativeVideoController(
      (url, s) => setState({ url, state: s }),
      (url, reason) => reportError({ source: 'player', message: `Video player failed (${reason}); playing the video in the browser`, displayId, context: { url } }),
    );
    controller.current = c;
    return () => {
      controller.current = null;
      c.dispose();
    };
  }, [displayId]);

  const slide = pool[index];
  const url = available && isNativeSlide(slide) ? (slide.resolvedMedia?.bgVideoUrl ?? null) : null;
  const content = slide?.content as { bgVideoFit?: 'cover' | 'contain'; audio?: boolean } | null | undefined;
  const fit = content?.bgVideoFit ?? 'cover';
  const audio = content?.audio === true;
  // Not before this page knows what it shows: a reloaded page must neither
  // interrupt the video it is about to ask for nor leave an old one up.
  const known = slide !== undefined && (available || !isNativeSlide(slide));
  useEffect(() => {
    if (!known) return;
    controller.current?.want(url ? { url, fit, audio } : null);
  }, [known, url, fit, audio, displayId]);

  const failed = url !== null && state?.url === url && state.state === 'browser';
  return { available, covering: url !== null && !failed, browserUrl: failed ? url : null };
}

interface PlayerProps {
  displayId: string;
  /** Enrolled device's player key (from the kiosk URL); sent on heartbeats. */
  playerKey?: string | null;
}

export function Player({ displayId, playerKey = null }: PlayerProps) {
  const [orientation, setOrientation] = useState<SlideOrientation>('portrait');
  const [slides, setSlides] = useState<PlayerSlide[]>([]);
  const [pool, setPool] = useState<PlayerSlide[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const queuedSlidesRef = useRef<PlayerSlide[] | null>(null);
  const [ready, setReady] = useState(false);
  // Slides whose templates have thrown during this session — filtered out
  // of the pool on next rebuild so we don't loop on a broken slide. A ban
  // for a failed image expires (a flaky CDN must not hide a slide all day);
  // a template crash bans for the session.
  const [bannedIds, setBannedIds] = useState<Set<string>>(() => new Set());
  const banExpiryRef = useRef<Map<string, number>>(new Map());
  // Last playlist version we loaded (also sent as If-None-Match).
  const versionRef = useRef<string | null>(null);
  const quietRef = useRef<ApiResponse['quietHours']>(null);
  const lastBeatRef = useRef(0);
  const [theme, setTheme] = useState<Theme | null>(null);
  // A playlist whose media could not be cached: held back until `until`
  // (last-known-good keeps playing). Reported once per version.
  const holdRef = useRef<{ version: string | null; until: number } | null>(null);
  const refetchingRef = useRef(false);
  const watchdogMissesRef = useRef(0);
  // The last playlist response shown (network or cache), so slides can be
  // re-mapped (local store ↔ CDN) without a fetch.
  const lastDataRef = useRef<ApiResponse | null>(null);
  // Mirror of `slides` for callbacks that shouldn't re-subscribe on change.
  const slidesRef = useRef<PlayerSlide[]>([]);
  slidesRef.current = slides;

  const banSlide = useCallback((id: string, ttlMs?: number) => {
    if (ttlMs) banExpiryRef.current.set(id, Date.now() + ttlMs);
    else banExpiryRef.current.delete(id);
    setBannedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);
  const liftExpiredBans = useCallback(() => {
    const now = Date.now();
    const expired = [...banExpiryRef.current].filter(([, until]) => until <= now).map(([id]) => id);
    if (expired.length === 0) return;
    for (const id of expired) banExpiryRef.current.delete(id);
    setBannedIds((prev) => {
      const next = new Set(prev);
      for (const id of expired) next.delete(id);
      return next;
    });
  }, []);

  // Global error capture for the player page — anything thrown outside the
  // template boundary (network, framework code, motion-react internals)
  // still gets reported with display context.
  useEffect(() => {
    function onError(e: ErrorEvent) {
      reportError({
        source: 'player',
        message: e.message || 'window.onerror (no message)',
        stack: e.error?.stack,
        displayId,
        context: { filename: e.filename, lineno: e.lineno, colno: e.colno },
      });
    }
    function onRejection(e: PromiseRejectionEvent) {
      const reason = e.reason as unknown;
      const message =
        reason instanceof Error
          ? reason.message
          : typeof reason === 'string'
            ? reason
            : 'Unhandled promise rejection';
      reportError({
        source: 'player',
        message,
        stack: reason instanceof Error ? reason.stack : undefined,
        displayId,
      });
    }
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [displayId]);

  // Initial load: try API then cache then fallback
  useEffect(() => {
    async function init() {
      try {
        const data = await fetchPlaylist(displayId, null, true);
        if (data) {
          if (data.slides.length > 0) {
            saveToCache(displayId, data);
            noteDefault(displayId, data);
            void ensureDefaultSaved(displayId, data);
            // Nothing to lose on a first load: show it now, cache its media
            // in the background so a later offline reload has everything.
            void precacheMedia(mediaUrlsOf(data), MEDIA_READY_MS);
            versionRef.current = data.version ?? null;
            quietRef.current = data.quietHours ?? null;
            setTheme(data.theme ?? null);
            setOrientation(data.orientation);
            lastDataRef.current = data;
            const shown = await forScreen(data);
            setSlides(shown);
            setPool(buildShuffledPool(shown));
            setReady(true);
            return;
          }
        }
      } catch {
        // network failed
      }

      const cached = loadFromCache(displayId);
      if (cached?.slides && cached.slides.length > 0) {
        versionRef.current = cached.version ?? null;
        quietRef.current = cached.quietHours ?? null;
        setTheme(cached.theme ?? null);
        setOrientation(cached.orientation);
        lastDataRef.current = cached;
        const shown = await forScreen(cached);
        setSlides(shown);
        setPool(buildShuffledPool(shown));
      } else {
        setSlides([FALLBACK_SLIDE]);
        setPool([FALLBACK_SLIDE]);
      }
      setReady(true);
    }
    init();
  }, [displayId]);

  // Fetch the playlist and queue any change for the next loop boundary.
  // `serverVersion` is what the heartbeat just said we should be on; a hold
  // on an older version is bypassed when a newer publish appears, so a
  // fixing publish is never delayed by the broken one before it.
  const refetch = useCallback(async (serverVersion?: string | null) => {
    if (refetchingRef.current) return;
    refetchingRef.current = true;
    try {
      const hold = holdRef.current;
      if (hold && Date.now() < hold.until && (!serverVersion || serverVersion === hold.version)) return;
      const data = await fetchPlaylist(displayId, versionRef.current);
      if (!data) return;
      // Last-known-good: a new playlist goes on screen only once every
      // media file its *current* slides need is in the cache. Upcoming
      // slides' media is fetched in the background and never holds a
      // publish back. If something cannot be fetched in time, keep playing
      // what we have, say so once, and try again later.
      if (slidesHaveChanged(slidesRef.current, data.slides)) {
        const current = mediaUrlsOf({ slides: data.slides });
        const all = mediaUrlsOf(data);
        // What the Pi's own store already has needs no caching; a large
        // file never goes into the browser cache (it waits for the store,
        // or streams where there is none).
        const local = await localMediaMap(data.media ?? []);
        const plan = planReadiness(current, data.media, new Set(local.keys()), local.size > 0 || (await localStorePresent()));
        const failed = (await precacheMedia(plan.precache, MEDIA_READY_MS)) ?? [];
        // Without a store (a browser screen) a large file is fetched into the
        // browser cache in the background so the loops after the first do
        // not stream it again; the first plays from the network meanwhile.
        if (plan.stream.length > 0) void precacheMedia(plan.stream, 30 * 60_000, { large: true });
        const upcoming = all.filter((u) => !current.includes(u));
        if (upcoming.length > 0) void precacheMedia(planReadiness(upcoming, data.media, new Set(local.keys()), true).precache, 10 * 60_000);
        const notReady = [...failed, ...plan.awaitLocal];
        if (notReady.length > 0) {
          const v = data.version ?? null;
          if (!hold || hold.version !== v) {
            reportError({
              source: 'player',
              message: plan.awaitLocal.length > 0 && failed.length === 0
                ? `Waiting for the device to finish downloading ${plan.awaitLocal.length} large file${plan.awaitLocal.length === 1 ? '' : 's'} for playlist ${v ?? '(unversioned)'}`
                : `Holding playlist ${v ?? '(unversioned)'}: ${notReady.length} media file${notReady.length === 1 ? '' : 's'} not ready`,
              displayId,
              context: { version: v, failed: notReady.slice(0, 10) },
            });
          }
          holdRef.current = { version: v, until: Date.now() + holdFor(plan, failed) };
          return;
        }
      }
      holdRef.current = null;
      versionRef.current = data.version ?? null;
      quietRef.current = data.quietHours ?? null;
      setTheme((prev) => (JSON.stringify(prev) === JSON.stringify(data.theme ?? null) ? prev : (data.theme ?? null)));
      // Orientation can change live if the admin flips a display; update
      // immediately so subsequent renders use the new aspect / templates.
      setOrientation((prev) => (data.orientation !== prev ? data.orientation : prev));
      const previous = lastDataRef.current;
      lastDataRef.current = data;
      if (slidesHaveChanged(slidesRef.current, data.slides)) {
        const shown = await forScreen(data);
        // An override starting or ending, or a screen on a single slide (a
        // looping video, a web page), cannot wait for a loop boundary that
        // may be an hour away or never come: swap now. Ordinary playlist
        // edits still wait for the boundary so a slide is never cut short.
        const overrideChanged = (data.override?.id ?? null) !== (previous?.override?.id ?? null);
        if (overrideChanged || slidesRef.current.length <= 1 || shown.length <= 1) {
          queuedSlidesRef.current = null;
          setSlides(shown);
          setPool(buildShuffledPool(shown));
          setCurrentIndex(0);
        } else {
          queuedSlidesRef.current = shown;
        }
      }
      // Theme and orientation changes count too: an offline reload must
      // come back with what is on screen now.
      saveToCache(displayId, data);
      noteDefault(displayId, data);
      void ensureDefaultSaved(displayId, data);
    } catch {
      // network blip — continue from current data
    } finally {
      refetchingRef.current = false;
    }
  }, [displayId]);

  // Safety-net poll. Real change detection happens on the heartbeat reply.
  useEffect(() => {
    if (!ready) return;
    const interval = setInterval(refetch, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [ready, refetch]);

  // Pre-decode the next slide's media during the current slide's hold so
  // image decode never blocks the cross-dissolve. Without this, the new
  // template mounts and Image decode hitches the GPU exactly when the
  // transition is supposed to be smooth — the "bloated cut" feeling.
  //
  // Background images must warm the SAME /_next/image URL that KenBurns
  // renders. The old code set img.src to the raw blob URL, which downloaded
  // the full-size original from Blob storage (pure egress) and then the
  // real render fetched the optimized variant anyway — the warm-up never
  // helped and doubled transfer. getImageProps with the same props KenBurns
  // uses yields an identical srcset/sizes pair, so the browser resolves the
  // exact candidate the upcoming <Image> will request.
  //
  // No video prewarm: BgVideoStack mounts every pool video once with
  // preload="auto" and never unmounts it, so the bytes are already
  // resident. The old per-rotation Range fetch couldn't be served from
  // the browser cache reliably (206 responses) and re-streamed the file
  // from Blob on every slide change.
  useEffect(() => {
    if (pool.length === 0) return;
    const next = pool[(currentIndex + 1) % pool.length];

    const warm = (p: { src: string; srcSet?: string; sizes?: string }) => {
      const img = new window.Image();
      if (p.srcSet) img.srcset = p.srcSet;
      if (p.sizes) img.sizes = p.sizes;
      img.src = p.src;
      // Hint to the browser to decode off the main thread when supported.
      if (typeof img.decode === 'function') {
        img.decode().catch(() => {
          // Decode can reject if the resource is replaced — safe to ignore.
        });
      }
    };

    const bgUrl = next?.resolvedMedia?.bgImageUrl;
    if (bgUrl) {
      // Must mirror KenBurns' <Image fill sizes="100vw"> exactly.
      const { props } = getImageProps({ src: bgUrl, alt: '', fill: true, sizes: '100vw', unoptimized: isLocalMediaUrl(bgUrl) });
      warm({ src: props.src, srcSet: props.srcSet, sizes: props.sizes });
    }

    // Logos / mockups render as plain <img> in their templates, so the raw
    // URL is the right one to warm.
    for (const url of [next?.resolvedMedia?.logoUrl, next?.resolvedMedia?.phoneMockupUrl, next?.resolvedMedia?.imageUrl]) {
      if (url) warm({ src: url });
    }
  }, [currentIndex, pool]);

  // Watchdog: a slide must hand over within 3× its expected duration. The
  // first miss forces the advance and reports; a second miss in a row
  // reloads the page. Single-slide (static) content has nothing to
  // advance, so the check is off there; the video stall check in
  // BgVideoStack still runs.
  useEffect(() => {
    if (pool.length <= 1) return;
    const current = pool[currentIndex];
    if (!current) return;
    const expected =
      (current.durationOverrideSec ?? templates[current.templateType]?.defaultDurationSec ?? 15) *
      3 *
      1000;
    const watchdog = setTimeout(() => {
      watchdogMissesRef.current += 1;
      const misses = watchdogMissesRef.current;
      console.warn(`Watchdog: slide did not advance (miss ${misses})`);
      reportError({
        source: 'player',
        message: misses >= 2 ? 'Watchdog reload — slides stopped advancing' : 'Watchdog — slide did not advance in 3× expected duration; forced the next slide',
        displayId,
        slideId: current.id,
        context: { templateType: current.templateType, expectedMs: expected, misses },
      });
      if (misses >= 2) reloadPlayer();
      else handleSlideDoneRef.current();
    }, expected);
    return () => clearTimeout(watchdog);
  }, [currentIndex, pool, displayId]);

  const handleSlideDoneRef = useRef<() => void>(() => {});

  const onVideoStuck = useCallback(
    (url: string) => {
      reportError({ source: 'player', message: 'Watchdog reload — background video stopped playing', displayId, context: { url } });
      reloadPlayer();
    },
    [displayId],
  );

  const onResourceError = useCallback(
    (url: string, slideId: string | null) => {
      const id = slideId ?? currentSlideIdRef.current;
      if (!id || id === FALLBACK_SLIDE.id) return;
      // A file from the Pi's own store failed: the CDN copy is still good,
      // so stop using the store for a while and re-map instead of skipping
      // the slide. Nothing is banned.
      if (isLocalMediaRequest(url)) {
        if (localMediaFailed()) {
          reportError({ source: 'player', message: 'Local media failed to load; playing from the CDN until the next playlist change or reload', displayId, slideId: id, context: { url } });
          const last = lastDataRef.current;
          if (last) {
            void forScreen(last).then((shown) => {
              // Patch in place, by id: order, length and the current index
              // are kept (no jump to another slide), bans stay filtered,
              // and a queued playlist is re-mapped rather than dropped.
              const byId = new Map(shown.map((s) => [s.id, s]));
              const remap = (list: PlayerSlide[]) => list.map((s) => byId.get(s.id) ?? s);
              setSlides((prev) => remap(prev));
              setPool((prev) => remap(prev));
              if (queuedSlidesRef.current) queuedSlidesRef.current = remap(queuedSlidesRef.current);
            });
          }
        }
        return;
      }
      reportError({ source: 'player', message: 'Slide media failed to load; slide skipped for 30 minutes', displayId, slideId: id, context: { url } });
      banSlide(id, 30 * 60_000);
    },
    [displayId, banSlide],
  );

  // Offline expiry: when the override this playlist is reaches its end and
  // the server cannot be asked for the next version, go back to the last
  // playlist that had no override (kept in localStorage). Online, the
  // heartbeat brings the new version within a minute anyway; this timer
  // only asks a little sooner.
  const [overrideEndTick, setOverrideEndTick] = useState(0);
  useEffect(() => {
    const data = lastDataRef.current;
    const wait = msUntilOverrideEnd(data?.override, Date.now());
    if (wait === null) return;
    // Browsers clamp timers past ~24.8 days to zero: re-arm instead.
    const MAX_DELAY = 2_000_000_000;
    const t = setTimeout(async () => {
      const ended = lastDataRef.current;
      if (!ended?.override || ended.override.id !== data?.override?.id) return;
      if ((msUntilOverrideEnd(ended.override, Date.now()) ?? 0) > 0) {
        setOverrideEndTick((n) => n + 1); // not yet: arm the next stretch
        return;
      }
      const fresh = await fetchPlaylist(displayId, null).catch(() => null);
      if (fresh && fresh.version && fresh.version !== versionRef.current) {
        void refetch(fresh.version);
        return;
      }
      if (fresh) return; // the server still says this version: trust it
      const saved = loadDefault(displayId);
      if (!usableDefault(saved, displayId)) return;
      reportError({ source: 'player', message: `Override "${ended.override.name ?? ended.override.id}" ended while offline; showing the last default playlist`, displayId, context: { override: ended.override.id } });
      lastDataRef.current = saved;
      saveToCache(displayId, saved);
      versionRef.current = saved.version ?? null;
      quietRef.current = saved.quietHours ?? null;
      setTheme(saved.theme ?? null);
      setOrientation(saved.orientation);
      const shown = await forScreen(saved);
      queuedSlidesRef.current = null;
      setSlides(shown);
      setPool(buildShuffledPool(shown));
      setCurrentIndex(0);
      setOverrideEndTick((n) => n + 1);
    }, Math.min(wait + 2000, MAX_DELAY));
    return () => clearTimeout(t);
    // Re-armed whenever the playlist on screen changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slides, displayId, overrideEndTick]);

  // Nightly reload at 3 AM Eastern
  useEffect(() => {
    const interval = setInterval(() => {
      const now = new Date();
      const ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
      if (ny.getHours() === 3 && ny.getMinutes() === 0) {
        reloadPlayer();
      }
    }, 60_000);
    return () => clearInterval(interval);
  }, []);

  // Heartbeat — once a minute, carrying whatever is on screen right now.
  // The reply tells us the server's playlist version (refetch if it moved)
  // and whether an admin asked this player to reload. One request per
  // minute per display instead of one per slide change.
  const currentSlideIdRef = useRef<string | null>(null);
  currentSlideIdRef.current = pool[currentIndex]?.id ?? null;

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;

    async function beat() {
      try {
        const res = await fetch(`/api/display/${displayId}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(playerKey ? { 'X-Foyer-Player': playerKey } : {}) },
          body: JSON.stringify({
            slideId: currentSlideIdRef.current,
            viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
            // What we are playing; the dashboard shows which screens have
            // picked up a publish.
            version: versionRef.current,
          }),
          cache: 'no-store',
          keepalive: true,
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { version?: string | null; reload?: boolean };
        if (data.reload) {
          reloadPlayer();
          return;
        }
        if (data.version && data.version !== versionRef.current) {
          void refetch(data.version);
        }
      } catch {
        /* network blip — next minute will retry */
      }
    }

    // Tick every minute, but overnight (quiet hours from the server) only
    // actually beat every quietHours.heartbeatSec so the database can
    // sleep. The server's offline threshold stretches to match.
    function due(): boolean {
      const q = quietRef.current;
      let interval = HEARTBEAT_MS;
      if (q) {
        const h = Number(new Date().toLocaleString('en-US', { timeZone: q.tz, hour: 'numeric', hour12: false }).replace(/^24$/, '0'));
        const quiet = q.from < q.to ? h >= q.from && h < q.to : h >= q.from || h < q.to;
        if (quiet) interval = q.heartbeatSec * 1000;
      }
      return Date.now() - lastBeatRef.current >= interval - 500;
    }
    const tick = () => {
      if (!due()) return;
      lastBeatRef.current = Date.now();
      void beat();
    };
    tick();
    const ping = setInterval(tick, HEARTBEAT_MS);
    return () => {
      cancelled = true;
      clearInterval(ping);
    };
  }, [ready, displayId, refetch, playerKey]);

  const handleSlideDone = useCallback(() => {
    liftExpiredBans();
    setCurrentIndex((prev) => {
      const next = prev + 1;
      if (next >= pool.length) {
        // Loop boundary — adopt any queued slide update and apply ban filter
        const source = queuedSlidesRef.current ?? slides;
        if (queuedSlidesRef.current) {
          queuedSlidesRef.current = null;
          setSlides(source);
        }
        const filtered = source.filter((s) => !bannedIds.has(s.id));
        setPool(buildShuffledPool(filtered.length > 0 ? filtered : source));
        return 0;
      }
      return next;
    });
  }, [pool.length, slides, bannedIds, liftExpiredBans]);

  handleSlideDoneRef.current = handleSlideDone;
  const onSlideDone = useCallback(() => {
    watchdogMissesRef.current = 0;
    handleSlideDone();
  }, [handleSlideDone]);

  // If a slide gets banned mid-cycle, drop it from the live pool too so the
  // rotation doesn't bring it back this cycle.
  useEffect(() => {
    if (bannedIds.size === 0) return;
    setPool((prev) => {
      const filtered = prev.filter((s) => !bannedIds.has(s.id));
      // Keep at least one slide on screen even if everything is banned.
      return filtered.length > 0 ? filtered : prev;
    });
  }, [bannedIds]);

  // A pool that shrank under the index (the last slide of the loop was
  // banned) would otherwise render nothing and never advance again: the
  // slide frame's timer dies with it and the screen stays black until the
  // nightly reload. Wrap to the start instead.
  useEffect(() => {
    if (pool.length > 0 && currentIndex >= pool.length) setCurrentIndex(0);
  }, [pool.length, currentIndex]);

  // Unique bg-video URLs across the pool — passed to BgVideoStack so each
  // is mounted exactly once and persists across slide rotations. Without
  // this, every cycle remounted a fresh <video> and Blob re-streamed the
  // file.
  //
  // A full-screen video the native player will show is left out: a hidden
  // <video> would decode it a second time.
  const native = useNativeVideo(pool, currentIndex, displayId);
  const poolVideoUrls = useMemo(() => {
    const urls = new Set<string>();
    for (const s of pool) {
      const u = s.resolvedMedia?.bgVideoUrl;
      if (!u || (native.available && isNativeSlide(s) && u !== native.browserUrl)) continue;
      urls.add(u);
    }
    return [...urls];
  }, [pool, native.available, native.browserUrl]);

  if (!ready || pool.length === 0) {
    return <div className="w-full h-full bg-navy-900" />;
  }

  const current = pool[currentIndex];
  if (!current) return null;

  const templateConfig = templates[current.templateType];
  if (!templateConfig) return null;

  const holdMs =
    (current.durationOverrideSec ?? templateConfig.defaultDurationSec) * 1000;

  // Pass content + resolved media URLs as extra props
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const SlideComponent = templateConfig.component as React.ComponentType<any>;
  const resolved = current.resolvedMedia ?? {};
  const currentVideoUrl = resolved.bgVideoUrl ?? null;
  const currentVideoFit =
    (current.content as { bgVideoFit?: 'cover' | 'contain' } | null)?.bgVideoFit ?? 'cover';
  // A video override may ask for its audio; every other background video is silent.
  const currentVideoAudio = (current.content as { audio?: boolean } | null)?.audio === true;

  // Everything on screen lives inside the design canvas (see FitCanvas),
  // so a TV that reports a 540×960 viewport shows exactly what the admin
  // preview shows. The navy outside is only visible if the panel's aspect
  // ratio differs from the canvas.
  return (
    <div className="relative w-full h-full bg-navy-900">
      <ManifestTheme theme={theme} />
      <FitCanvas orientation={orientation}>
        <BgVideoStack urls={poolVideoUrls} activeUrl={native.covering ? null : currentVideoUrl} fit={currentVideoFit} audio={currentVideoAudio} onStuck={onVideoStuck} />
        <SlideFrame
          slideId={`${current.id}-${currentIndex}`}
          holdMs={holdMs}
          contentId={current.id}
          onDone={onSlideDone}
          onResourceError={onResourceError}
        >
          <SlideErrorBoundary
            displayId={displayId}
            slideId={current.id}
            templateType={current.templateType}
            onBadSlide={banSlide}
          >
            <SlideComponent
              content={current.content}
              orientation={orientation}
              logoUrl={resolved.logoUrl}
              bgImageUrl={resolved.bgImageUrl}
              bgVideoUrl={resolved.bgVideoUrl}
              bgVideoExternal
              phoneMockupUrl={resolved.phoneMockupUrl}
              imageUrl={resolved.imageUrl}
            />
          </SlideErrorBoundary>
        </SlideFrame>
      </FitCanvas>
    </div>
  );
}
