/**
 * Full-screen video on a Raspberry Pi can be played by a native player
 * (public/pi/foyer-player.py on 127.0.0.1:8788) in a window above Chromium.
 * This is the page's side: it says which video should be on, renews that
 * while the slide is up, and reports when it has to play the file itself.
 *
 * The page stays in charge and every failure ends in the browser's own
 * <video>. On a device without the player (all of them unless it is
 * switched on in local.env) one refused request is the whole cost.
 */
import { isLocalMediaUrl } from './local-media';

const PLAYER = 'http://127.0.0.1:8788';
const KEEP_MS = 5_000;
/** The player answers once the picture moves, after its own retries. */
const PLAY_TIMEOUT_MS = 30_000;
const SHORT_TIMEOUT_MS = 5_000;
/** After a failure, how long the browser plays before the player is asked again. */
export const RETRY_MS = 5 * 60_000;

export interface NativeVideo {
  url: string;
  fit: 'cover' | 'contain';
  audio: boolean;
}

/** asking: nothing on screen yet; native: the player shows it; browser: the page must. */
export type NativeState = 'asking' | 'native' | 'browser';

/** The hash in a local store URL: the only thing the player accepts. */
export function shaOf(url: string): string | null {
  return isLocalMediaUrl(url) ? (/\/([0-9a-f]{64})\.[a-z0-9]{2,5}$/.exec(url)?.[1] ?? null) : null;
}

async function call(path: string, body: object | null, timeoutMs: number): Promise<{ available?: boolean; playing?: boolean; reason?: string } | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${PLAYER}${path}`, {
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
      cache: 'no-store',
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Resolves once this window has been painted, so that a video window opened
 *  next lands on top of it. Capped: behind a video nothing is painted. */
function painted(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 2000);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

export async function nativePlayerAvailable(): Promise<boolean> {
  await painted();
  return (await call('/status', null, SHORT_TIMEOUT_MS))?.available === true;
}

/** Survives a page reload (our window is still behind the video) but not a
 *  browser restart (a new window covers it, and the player must know). */
function sessionId(): string {
  const KEY = 'foyer:nativeSession';
  const fresh = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    const id = sessionStorage.getItem(KEY) ?? fresh;
    sessionStorage.setItem(KEY, id);
    return id;
  } catch {
    return fresh;
  }
}

/** Set while the player may have a video up, so that a reloaded page knows
 *  about one its predecessor started and can close it. */
const SHOWN_KEY = 'foyer:nativeShown';
function rememberShown(shown: boolean): void {
  try {
    if (shown) sessionStorage.setItem(SHOWN_KEY, '1');
    else sessionStorage.removeItem(SHOWN_KEY);
  } catch {
    /* the player closes the video itself when nobody renews it */
  }
}
function inheritedShown(): boolean {
  try {
    return sessionStorage.getItem(SHOWN_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Keeps the player on whatever `want` was last called with. Requests go one
 * at a time, so a stop can never overtake the play it follows; a video
 * replaced by another goes straight over, without the page showing between.
 */
export class NativeVideoController {
  /** undefined until the page has said what it wants. */
  private wanted: NativeVideo | null | undefined;
  private shown = inheritedShown();
  private renewing = false;
  /** Failures already told, so a player that stays broken is reported once. */
  private reported = false;
  private chain: Promise<void> = Promise.resolve();
  private keep: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly session = sessionId();

  constructor(
    private readonly onState: (url: string, state: NativeState) => void,
    private readonly onFailure: (url: string, reason: string) => void,
  ) {}

  want(video: NativeVideo | null): void {
    const w = this.wanted;
    if (w === video || (w && video && w.url === video.url && w.fit === video.fit && w.audio === video.audio)) return;
    this.wanted = video;
    clearInterval(this.keep);
    clearTimeout(this.retry);
    if (video) this.onState(video.url, 'asking');
    this.enqueue(video);
  }

  private enqueue(video: NativeVideo | null): void {
    this.chain = this.chain.then(() => this.apply(video));
  }

  private async apply(video: NativeVideo | null): Promise<void> {
    if (video !== this.wanted) return; // superseded while it waited
    if (!video) {
      if (this.shown) await call('/stop', { session: this.session }, SHORT_TIMEOUT_MS);
      this.shown = false;
      rememberShown(false);
      return;
    }
    this.shown = true; // even a play that times out may still come up
    rememberShown(true);
    const r = await call('/play', { session: this.session, sha: shaOf(video.url), fit: video.fit, audio: video.audio }, PLAY_TIMEOUT_MS);
    if (video !== this.wanted) return; // what replaced it is next in the chain
    if (r?.playing) {
      this.reported = false;
      this.onState(video.url, 'native');
      this.keep = setInterval(() => void this.renew(video), KEEP_MS);
    } else {
      await this.fallBack(video, r?.reason || 'no answer');
    }
  }

  private async renew(video: NativeVideo): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    let r = await call('/keep', { session: this.session }, SHORT_TIMEOUT_MS);
    // It may be busy bringing the video back after a crash: ask once more.
    if (!r && video === this.wanted) r = await call('/keep', { session: this.session }, PLAY_TIMEOUT_MS);
    this.renewing = false;
    if (video !== this.wanted || r?.playing) return;
    // The player itself may have been restarted and know nothing of this
    // video: ask from the start, and only then give up on it.
    clearInterval(this.keep);
    this.enqueue(video);
  }

  private async fallBack(video: NativeVideo, reason: string): Promise<void> {
    this.onState(video.url, 'browser');
    if (!this.reported) this.onFailure(video.url, reason);
    this.reported = true;
    // Whatever it was doing, it must not cover the page now.
    await call('/stop', { session: this.session }, SHORT_TIMEOUT_MS);
    if (video !== this.wanted) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.enqueue(video), RETRY_MS);
  }

  /** The page is going away for good (not a reload: the next page takes over). */
  dispose(): void {
    this.want(null);
  }
}
