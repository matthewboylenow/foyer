import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Runs the real agent's minutely check-in against a fake Foyer and asserts
 * that the device settings in the reply reach local.env. (2.3.0 to 2.4.1
 * called set_local before bash had defined it, so they never did.)
 */
const DISPLAY = '11111111-1111-4111-8111-111111111111';

describe('foyer-agent.sh check-in settings', () => {
  let srv: Server;
  let base: string;
  let etc: string;
  let varDir: string;
  let bin: string;
  let config: unknown;

  beforeAll(async () => {
    etc = mkdtempSync(path.join(tmpdir(), 'foyer-etc-'));
    varDir = mkdtempSync(path.join(tmpdir(), 'foyer-var-'));
    // No media sync from the test: the unit runner is a stub.
    bin = path.join(mkdtempSync(path.join(tmpdir(), 'foyer-bin-')), 'bin');
    mkdirSync(bin);
    for (const name of ['systemd-run', 'systemctl']) {
      writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n');
      chmodSync(path.join(bin, name), 0o755);
    }
    srv = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const ok = req.method === 'POST' && req.url === '/api/agent/checkin' && req.headers.authorization === 'Bearer test-token';
        res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok, config, command: null }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=${base}\nFOYER_DISPLAY_ID=${DISPLAY}\nFOYER_USER=root\n`);
    writeFileSync(path.join(etc, 'agent.token'), 'test-token\n');
    writeFileSync(path.join(etc, 'local.env'), 'FOYER_ROTATE=270\n');
  });
  afterAll(() => new Promise((r) => srv.close(r)));

  const run = () =>
    new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        'bash',
        [path.join(process.cwd(), 'public/pi/foyer-agent.sh')],
        { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FOYER_ETC: etc, FOYER_VAR: varDir, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }, timeout: 45_000 },
        (err, _stdout, stderr) => resolve({ code: err ? Number(err.code ?? 1) : 0, stderr }),
      );
    });
  const local = () => readFileSync(path.join(etc, 'local.env'), 'utf8').trim().split('\n').sort();

  it('saves maintenance and the CEC schedule, keeps other settings, and turns them off again', async () => {
    config = { maintenance: true, cec: { enabled: true, on: '06:00', off: '23:00' } };
    const first = await run();
    expect(first.stderr).not.toContain('command not found');
    expect(first.code).toBe(0);
    expect(local()).toEqual(['FOYER_CEC_ENABLED=1', 'FOYER_CEC_OFF=23:00', 'FOYER_CEC_ON=06:00', 'FOYER_MAINTENANCE=1', 'FOYER_ROTATE=270']);

    config = { maintenance: false, cec: { enabled: false } };
    expect((await run()).code).toBe(0);
    expect(local()).toEqual(['FOYER_CEC_ENABLED=0', 'FOYER_CEC_OFF=23:00', 'FOYER_CEC_ON=06:00', 'FOYER_MAINTENANCE=0', 'FOYER_ROTATE=270']);
  }, 100_000);
});
