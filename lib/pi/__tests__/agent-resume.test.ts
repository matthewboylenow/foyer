import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/**
 * The agent against a server that drops the first transfer of a large file
 * part way: the partial must survive, the next run must resume (a Range
 * request, not a fresh download), the verified file must land atomically,
 * a third run must not download again, and a hand-carried copy must import
 * only when its checksum matches.
 */
const PORT = 9100 + Math.floor(Math.random() * 100);
const DISPLAY = '22222222-2222-4222-8222-222222222222';
const VERSION = 'fedcba9876543210';
let srv: ChildProcess | null = null;
const video = randomBytes(3 * 1024 * 1024);
const vsha = createHash('sha256').update(video).digest('hex');

async function up(base: string): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/api/display/${DISPLAY}`)).ok) return true;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return false;
}

describe('foyer-agent.sh --sync-media: interrupted downloads, resume, import', () => {
  let site: string;
  let etc: string;
  let varDir: string;
  let log: string;
  const base = `http://127.0.0.1:${PORT}`;
  const env = () => ({ ...process.env, FOYER_ETC: etc, FOYER_VAR: varDir, FOYER_URL: base, FOYER_DISPLAY_ID: DISPLAY });
  const run = (...args: string[]) => execFileSync('bash', [path.join(process.cwd(), 'public/pi/foyer-agent.sh'), ...args], { env: env(), stdio: 'pipe', timeout: 120_000 }).toString();
  const gets = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('/media/scroll.mp4')) : []);

  beforeAll(async () => {
    site = mkdtempSync(path.join(tmpdir(), 'foyer-site-'));
    etc = mkdtempSync(path.join(tmpdir(), 'foyer-etc-'));
    varDir = mkdtempSync(path.join(tmpdir(), 'foyer-var-'));
    log = path.join(site, 'requests.log');
    mkdirSync(path.join(site, 'api/display'), { recursive: true });
    mkdirSync(path.join(site, 'api/manifest', DISPLAY), { recursive: true });
    mkdirSync(path.join(site, 'media'), { recursive: true });
    writeFileSync(path.join(site, 'api/display', DISPLAY), JSON.stringify({ version: VERSION, url: `/api/manifest/${DISPLAY}/${VERSION}.json` }));
    writeFileSync(path.join(site, 'media/scroll.mp4'), video);
    writeFileSync(path.join(site, 'api/manifest', DISPLAY, `${VERSION}.json`), JSON.stringify({
      version: VERSION,
      slides: [{ id: 'v', templateType: 'video_loop', resolvedMedia: { bgVideoUrl: '/media/scroll.mp4' } }],
      media: [{ url: '/media/scroll.mp4', sha256: vsha, bytes: video.length, ext: 'mp4' }],
    }));
    writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=${base}\nFOYER_DISPLAY_ID=${DISPLAY}\n`);
    srv = spawn('python3', [path.join(process.cwd(), 'lib/pi/__tests__/flaky-server.py'), String(PORT), site, log, String(1024 * 1024)], { stdio: 'ignore' });
    expect(await up(base)).toBe(true);
  }, 30_000);
  afterAll(() => srv?.kill());

  it('keeps the partial when the transfer drops, resumes it, verifies, and never downloads twice', () => {
    const store = path.join(varDir, 'media');
    const final = path.join(store, `${vsha}.mp4`);
    // Run 1: the server drops the connection after 1 MB.
    run('--sync-media');
    expect(existsSync(final)).toBe(false);
    expect(existsSync(`${final}.part`)).toBe(true);
    expect(statSync(`${final}.part`).size).toBeGreaterThanOrEqual(1024 * 1024);
    expect(statSync(`${final}.part`).size).toBeLessThan(video.length);
    let state = JSON.parse(readFileSync(path.join(store, 'state.json'), 'utf8'));
    expect(state.mediaMissing).toEqual(['/media/scroll.mp4']);
    expect(state.cachedVersion).toBeNull();
    expect(gets().length).toBe(1);
    // Run 2: resumes with a Range request from where it stopped.
    run('--sync-media');
    expect(existsSync(final)).toBe(true);
    expect(existsSync(`${final}.part`)).toBe(false);
    expect(readFileSync(final).equals(video)).toBe(true);
    const second = gets();
    expect(second.length).toBe(2);
    expect(second[1]).toMatch(/bytes=\d+-/);
    state = JSON.parse(readFileSync(path.join(store, 'state.json'), 'utf8'));
    expect(state).toMatchObject({ cachedVersion: VERSION, mediaReady: 1, mediaTotal: 1, mediaMissing: [], mediaDownloading: null });
    // Run 3 (a reboot, an hourly sync): nothing to fetch.
    run('--sync-media');
    expect(gets().length).toBe(2);
  }, 120_000);

  it('imports a hand-carried file only when its checksum matches', () => {
    const carried = path.join(tmpdir(), `carried-${PORT}.mp4`);
    writeFileSync(carried, video);
    const other = path.join(varDir, 'media', `${'9'.repeat(64)}.mp4`);
    expect(existsSync(other)).toBe(false);
    // Wrong expected hash: refused, nothing written.
    let failed = false;
    try {
      run('--import-media', carried, '9'.repeat(64));
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(existsSync(other)).toBe(false);
    // Right hash (already in the store from the run above): reported as such.
    expect(run('--import-media', carried, vsha)).toMatch(/already in the store/);
    // A different file lands under its own hash, world-readable, atomically.
    const second = randomBytes(2048);
    const ssha = createHash('sha256').update(second).digest('hex');
    writeFileSync(carried, second);
    expect(run('--import-media', carried)).toMatch(/imported/);
    const dest = path.join(varDir, 'media', `${ssha}.mp4`);
    expect(readFileSync(dest).equals(second)).toBe(true);
    expect((statSync(dest).mode & 0o777).toString(8)).toBe('644');
    expect(existsSync(`${dest}.part`)).toBe(false);
  }, 60_000);
});
