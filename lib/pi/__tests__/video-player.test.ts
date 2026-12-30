import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Runs public/pi/foyer-player.py for real, with a stand-in for mpv. */
const ORIGIN = 'https://foyer.example';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('foyer-player.py', () => {
  let dir: string;
  let base: string;
  let port: number;
  let proc: ChildProcess;

  const start = async () => {
    proc = spawn('python3', [path.join(process.cwd(), 'public/pi/foyer-player.py')], {
      env: {
        ...process.env, FOYER_URL: `${ORIGIN}/`, FOYER_MEDIA_DIR: dir, FOYER_PLAYER_PORT: String(port), XDG_RUNTIME_DIR: dir,
        FOYER_MPV: path.join(process.cwd(), 'lib/pi/__tests__/fake-mpv.py'), FAKE_MPV: dir,
        FOYER_PLAYER_START_S: '1', FOYER_PLAYER_STUCK_S: '1.5', FOYER_PLAYER_LEASE_S: '6',
      },
      stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${base}/status`).then((r) => r.ok, () => false)) return;
      await sleep(100);
    }
    throw new Error('the player did not start');
  };
  const post = async (route: string, body: object, origin = ORIGIN) => {
    const r = await fetch(`${base}${route}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, ...((await r.json()) as { playing?: boolean; reason?: string }) };
  };
  const status = async () => (await (await fetch(`${base}/status`)).json()) as { available: boolean; playing: boolean; reason: string };
  const mpvPid = () => Number(readFileSync(path.join(dir, 'foyer-player-mpv.pid'), 'utf8'));
  const alive = (pid: number) => {
    try {
      // A killed child nobody has collected yet still answers kill(0).
      return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return false;
    }
  };
  const log = () => readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => l.trim());

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'foyer-player-'));
    writeFileSync(path.join(dir, `${A}.mp4`), 'a');
    writeFileSync(path.join(dir, `${B}.mp4`), 'b');
    port = 8900 + Math.floor(Math.random() * 1000);
    base = `http://127.0.0.1:${port}`;
    await start();
  }, 20_000);
  afterEach(async () => {
    proc.kill();
    await sleep(100);
  });

  it('plays only stored files, and only for Foyer', async () => {
    expect((await post('/play', { session: 's', sha: A }, 'https://evil.example')).status).toBe(403);
    expect((await post('/play', { session: 's', sha: '../../etc/passwd' })).status).toBe(400);
    expect(await post('/play', { session: 's', sha: 'c'.repeat(64) })).toMatchObject({ playing: false, reason: 'file is not in the store' });
    expect(await post('/play', { session: 's', sha: A })).toMatchObject({ playing: true });
    // One video straight over another: no gap in which the page shows.
    expect(await post('/play', { session: 's', sha: B })).toMatchObject({ playing: true });
    expect(log()).toEqual(['start', 'loadfile', 'loadfile']);
    // Another page's stop is not ours to obey.
    await post('/stop', { session: 'other' });
    expect((await status()).playing).toBe(true);
    await post('/stop', { session: 's' });
    expect((await status()).playing).toBe(false);
  }, 20_000);

  it('a restarted browser gets the video back on top, where it was', async () => {
    await post('/play', { session: 'one', sha: A });
    await sleep(1200);
    expect(await post('/play', { session: 'two', sha: A })).toMatchObject({ playing: true });
    expect(log()).toEqual(['start', 'loadfile', 'stop', 'loadfile resumed']);
    expect((await post('/keep', { session: 'one' })).playing).toBe(false);
  }, 20_000);

  it('brings a crashed or frozen mpv back, and closes the video when the page is gone', async () => {
    await post('/play', { session: 's', sha: A });
    const first = mpvPid();
    process.kill(first, 'SIGKILL');
    await sleep(1800);
    expect(await post('/keep', { session: 's' })).toMatchObject({ playing: true });
    const second = mpvPid();
    expect(second).not.toBe(first);
    process.kill(second, 'SIGSTOP');
    await sleep(5500);
    expect(alive(second)).toBe(false);
    expect(await post('/keep', { session: 's' })).toMatchObject({ playing: true });
    await sleep(7500);
    expect((await status()).playing).toBe(false);
  }, 30_000);

  it('leaves video to the browser after repeated failures', async () => {
    writeFileSync(path.join(dir, 'broken'), '');
    expect(await post('/play', { session: 's', sha: A })).toMatchObject({ playing: false, reason: 'mpv did not start' });
    expect(await status()).toMatchObject({ available: false, playing: false });
    expect(log()).toEqual(['start', 'start', 'start']);
    rmSync(path.join(dir, 'broken'));
    expect((await post('/play', { session: 's', sha: A })).playing).toBe(false);
  }, 20_000);

  it('never leaves mpv covering the page: gone on exit, and cleared after a hard kill', async () => {
    await post('/play', { session: 's', sha: A });
    const orphan = mpvPid();
    // The fake leaves when its socket closes; a stopped one cannot, like a hung mpv.
    process.kill(orphan, 'SIGSTOP');
    proc.kill('SIGKILL');
    await sleep(200);
    expect(alive(orphan)).toBe(true);
    await start();
    await sleep(200);
    expect(alive(orphan)).toBe(false);
    await post('/play', { session: 's', sha: A });
    const last = mpvPid();
    proc.kill('SIGTERM');
    await sleep(500);
    expect(alive(last)).toBe(false);
  }, 20_000);
});
