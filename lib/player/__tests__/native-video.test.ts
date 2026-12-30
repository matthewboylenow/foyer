import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NativeVideoController, RETRY_MS, shaOf } from '../native-video';

const url = (c: string) => `http://127.0.0.1:8787/${c.repeat(64)}.mp4`;
const video = (c: string) => ({ url: url(c), fit: 'cover' as const, audio: false });

describe('shaOf', () => {
  it('accepts only files of the local store', () => {
    expect(shaOf(url('a'))).toBe('a'.repeat(64));
    expect(shaOf('https://blob.example/scroll.mp4')).toBeNull();
    expect(shaOf('http://127.0.0.1:8787/state')).toBeNull();
  });
});

describe('NativeVideoController', () => {
  let calls: string[];
  let states: string[];
  let failures: string[];
  /** What the Pi answers, by route; null means nothing is listening. */
  let answer: Record<string, { playing: boolean; reason?: string } | null>;
  let c: NativeVideoController;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    calls = [];
    states = [];
    failures = [];
    answer = { '/play': { playing: true }, '/keep': { playing: true }, '/stop': { playing: false } };
    vi.stubGlobal('fetch', vi.fn(async (u: string, init: { body: string }) => {
      const route = new URL(u).pathname;
      const { sha } = JSON.parse(init.body) as { sha?: string };
      calls.push(sha ? `${route} ${sha[0]}` : route);
      const a = answer[route];
      if (!a) throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => a };
    }));
    c = new NativeVideoController((u, s) => states.push(`${u.at(-5)} ${s}`), (_u, reason) => failures.push(reason));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('plays, renews, goes straight to the next video, and stops', async () => {
    c.want(video('a'));
    await settle();
    expect(states).toEqual(['a asking', 'a native']);
    c.want(video('a')); // a re-render changes nothing
    await vi.advanceTimersByTimeAsync(5_000);
    c.want(video('b'));
    await settle();
    c.want(null);
    await settle();
    expect(calls).toEqual(['/play a', '/keep', '/play b', '/stop']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(4);
  });

  it('a slide that ends while the player is still starting is stopped', async () => {
    c.want(video('a'));
    await Promise.resolve();
    c.want(null);
    await settle();
    expect(calls).toEqual(['/play a', '/stop']);
    expect(states).toEqual(['a asking']);
  });

  it('a reloaded page closes a video it no longer wants, and keeps one it does', async () => {
    const reload = () => (c = new NativeVideoController((u, s) => states.push(`${u.at(-5)} ${s}`), (_u, r) => failures.push(r)));
    c.want(null); // nothing was ever on: nothing to say
    await settle();
    expect(calls).toEqual([]);
    c.want(video('a'));
    await settle();
    reload().want(video('a'));
    await settle();
    expect(calls).toEqual(['/play a', '/play a']);
    reload().want(null);
    await settle();
    expect(calls.at(-1)).toBe('/stop');
    const n = calls.filter((x) => x === '/stop').length;
    reload().want(null);
    await settle();
    expect(calls.filter((x) => x === '/stop')).toHaveLength(n);
  });

  it('a restarted player is asked again before the browser takes over', async () => {
    c.want(video('a'));
    await settle();
    answer['/keep'] = { playing: false };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(['/play a', '/keep', '/play a']);
    expect(failures).toEqual([]);
  });

  it('falls back to the browser, tells it once, and tries the player again later', async () => {
    answer = { '/play': null, '/keep': null, '/stop': null };
    c.want(video('a'));
    await settle();
    expect(states).toEqual(['a asking', 'a browser']);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(failures).toEqual(['no answer']);
    answer = { '/play': { playing: true }, '/keep': { playing: true }, '/stop': { playing: false } };
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(states.at(-1)).toBe('a native');
  });
});
