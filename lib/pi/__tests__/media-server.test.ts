import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/** Runs public/pi/foyer-media-server.py for real against a temp store. */
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
let proc: ChildProcess | null = null;
const bytes = randomBytes(1000);
const sha = createHash('sha256').update(bytes).digest('hex');

async function up(): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/ready?sha=`);
      if (r.ok) return true;
    } catch {
      await new Promise((res) => setTimeout(res, 100));
    }
  }
  return false;
}

describe('foyer-media-server.py', () => {
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'foyer-media-'));
    writeFileSync(path.join(dir, `${sha}.mp4`), bytes);
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 'abc', dynamic: true }));
    proc = spawn('python3', [path.join(process.cwd(), 'public/pi/foyer-media-server.py')], { env: { ...process.env, FOYER_MEDIA_DIR: dir, FOYER_MEDIA_PORT: String(PORT) }, stdio: 'ignore' });
    expect(await up()).toBe(true);
  }, 20_000);
  afterAll(() => {
    proc?.kill();
  });

  it('serves a hash-named file whole and by range', async () => {
    const full = await fetch(`${BASE}/${sha}.mp4`);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true);
    const part = await fetch(`${BASE}/${sha}.mp4`, { headers: { Range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(part.headers.get('content-length')).toBe('100');
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200))).toBe(true);
    const tail = await fetch(`${BASE}/${sha}.mp4`, { headers: { Range: 'bytes=-50' } });
    expect(tail.headers.get('content-range')).toBe('bytes 950-999/1000');
    const first = await fetch(`${BASE}/${sha}.mp4`, { headers: { Range: 'bytes=0-0' } });
    expect(first.headers.get('content-length')).toBe('1');
    expect((await fetch(`${BASE}/${sha}.mp4`, { headers: { Range: 'bytes=5000-' } })).status).toBe(416);
    expect((await fetch(`${BASE}/${sha}.mp4`, { headers: { Range: 'bytes=5-3' } })).status).toBe(416);
    const head = await fetch(`${BASE}/${sha}.mp4`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('1000');
  });

  it('answers readiness and state, and serves nothing else', async () => {
    const other = 'a'.repeat(64);
    expect(await (await fetch(`${BASE}/ready?sha=${sha},${other},junk`)).json()).toEqual({ ready: [sha], missing: [other] });
    expect(await (await fetch(`${BASE}/state`)).json()).toEqual({ version: 'abc', dynamic: true });
    expect((await fetch(`${BASE}/state.json`)).status).toBe(404);
    expect((await fetch(`${BASE}/${sha}.MP4`)).status).toBe(404);
    expect((await fetch(`${BASE}/..%2f..%2fetc%2fpasswd`)).status).toBe(404);
    expect((await fetch(`${BASE}/${'b'.repeat(64)}.mp4`)).status).toBe(404);
    expect((await fetch(`${BASE}/ready?sha=`)).headers.get('access-control-allow-origin')).toBe('*');
  });
});
