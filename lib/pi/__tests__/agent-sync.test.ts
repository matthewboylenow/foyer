import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/**
 * Runs the real agent's `--sync-media` against a fake Foyer served by
 * python's http.server (the query string on ?resolve=1 is ignored by that
 * server, which is exactly what we want). Asserts the store and state.json.
 */
const PORT = 8900 + Math.floor(Math.random() * 100);
const DISPLAY = '11111111-1111-4111-8111-111111111111';
const VERSION = '0123456789abcdef';
let srv: ChildProcess | null = null;
const video = randomBytes(5000);
const vsha = createHash('sha256').update(video).digest('hex');
const badsha = 'c'.repeat(64);

async function up(base: string): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/api/display/${DISPLAY}`)).ok) return true;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return false;
}

describe('foyer-agent.sh --sync-media', () => {
  let site: string;
  let etc: string;
  let varDir: string;
  const base = `http://127.0.0.1:${PORT}`;
  beforeAll(async () => {
    site = mkdtempSync(path.join(tmpdir(), 'foyer-site-'));
    etc = mkdtempSync(path.join(tmpdir(), 'foyer-etc-'));
    varDir = mkdtempSync(path.join(tmpdir(), 'foyer-var-'));
    mkdirSync(path.join(site, 'api/display'), { recursive: true });
    mkdirSync(path.join(site, 'api/manifest', DISPLAY), { recursive: true });
    mkdirSync(path.join(site, 'media'), { recursive: true });
    writeFileSync(path.join(site, 'api/display', DISPLAY), JSON.stringify({ version: VERSION, url: `/api/manifest/${DISPLAY}/${VERSION}.json` }));
    writeFileSync(path.join(site, 'media/loop.mp4'), video);
    writeFileSync(path.join(site, 'media/bad.jpg'), 'not what the hash says');
    writeFileSync(path.join(site, 'api/manifest', DISPLAY, `${VERSION}.json`), JSON.stringify({
      version: VERSION,
      slides: [{ id: 'a', resolvedMedia: { bgVideoUrl: '/media/loop.mp4' } }, { id: 'b' }],
      media: [
        { url: '/media/loop.mp4', sha256: vsha, bytes: video.length, ext: 'mp4' },
        { url: '/media/bad.jpg', sha256: badsha, bytes: 10, ext: 'jpg' },
        { url: '/media/nohash.png' },
        { url: 'https://evil.example/x', sha256: 'd'.repeat(64), bytes: 1, ext: 'bin' },
        { url: '/media/odd.png', sha256: '../../../../tmp/pwn', bytes: 1, ext: 'png' },
      ],
    }));
    writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=${base}\nFOYER_DISPLAY_ID=${DISPLAY}\n`);
    // An orphan older than a week, and a recent orphan, in the store.
    const store = path.join(varDir, 'media');
    mkdirSync(store);
    writeFileSync(path.join(store, `${'e'.repeat(64)}.jpg`), 'old');
    const old = new Date(Date.now() - 40 * 86400_000);
    utimesSync(path.join(store, `${'e'.repeat(64)}.jpg`), old, old);
    writeFileSync(path.join(store, `${'f'.repeat(64)}.jpg`), 'new');
    srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', site], { stdio: 'ignore' });
    expect(await up(base)).toBe(true);
  }, 20_000);
  afterAll(() => srv?.kill());

  it('downloads and verifies hashed files from allowed hosts, records what failed, cleans old orphans', () => {
    execFileSync('bash', [path.join(process.cwd(), 'public/pi/foyer-agent.sh'), '--sync-media'], {
      env: { ...process.env, FOYER_ETC: etc, FOYER_VAR: varDir, FOYER_URL: base, FOYER_DISPLAY_ID: DISPLAY },
      stdio: 'pipe',
      timeout: 60_000,
    });
    const store = path.join(varDir, 'media');
    expect(readFileSync(path.join(store, `${vsha}.mp4`)).equals(video)).toBe(true);
    expect(existsSync(path.join(store, `${badsha}.jpg`))).toBe(false);
    expect(existsSync(path.join(store, `${badsha}.jpg.part`))).toBe(false);
    expect(existsSync(path.join(store, `${'e'.repeat(64)}.jpg`))).toBe(false);
    expect(existsSync(path.join(store, `${'f'.repeat(64)}.jpg`))).toBe(true);
    expect(existsSync('/tmp/pwn.part')).toBe(false);
    const state = JSON.parse(readFileSync(path.join(store, 'state.json'), 'utf8'));
    expect(state).toMatchObject({ version: VERSION, mediaTotal: 2, mediaReady: 1, mediaMissing: ['/media/bad.jpg (bad hash)'], dynamic: true, cachedVersion: null, mediaDownloading: null });
    expect(typeof state.mediaFreeMb).toBe('number');
  });
});
