import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * The kiosk launcher is a heredoc inside install.sh. Extract it, point it at
 * a temp /etc and a fake Chromium that records its arguments and exits at
 * once, and watch the native-Wayland attempts give way to XWayland.
 */
function launcherSource(): string {
  const install = readFileSync(path.join(process.cwd(), 'public/pi/install.sh'), 'utf8');
  const start = install.indexOf("cat > /usr/local/bin/.foyer-kiosk.sh.new <<'EOF'\n");
  const end = install.indexOf('\nEOF\n', start);
  expect(start).toBeGreaterThan(0);
  return install.slice(start + "cat > /usr/local/bin/.foyer-kiosk.sh.new <<'EOF'\n".length, end + 1);
}

/** A curl that always succeeds, so wait_for_foyer returns at once. */
function fakeCurl(dir: string): string {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'curl'), '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(path.join(bin, 'curl'), 0o755);
  return bin;
}

describe('foyer-kiosk.sh', () => {
  it('a native run that lasted resets the quick-exit count; local.env is re-read each start', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'foyer-kiosk-'));
    const etc = path.join(dir, 'etc');
    const home = path.join(dir, 'home');
    mkdirSync(etc, { recursive: true });
    mkdirSync(path.join(home, '.config/foyer-chromium/Default/Service Worker/Database'), { recursive: true });
    const fake = path.join(dir, 'chromium');
    // Exits at once, except the second start, which "runs" long enough to count as healthy.
    writeFileSync(fake, `#!/usr/bin/env bash\necho "ARGS $*" >> "$FAKE_LOG"\nn=$(wc -l < "$FAKE_LOG")\nif [[ $n -eq 2 ]]; then sleep 1.2; fi\nif [[ $n -eq 4 ]]; then echo FOYER_OZONE_WAYLAND=0 >> "${etc}/local.env"; fi\nexit 1\n`);
    chmodSync(fake, 0o755);
    writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=http://127.0.0.1:9\nFOYER_DISPLAY_ID=11111111-1111-4111-8111-111111111111\nFOYER_CHROMIUM=${fake}\n`);
    const script = launcherSource().replaceAll('/etc/foyer', etc).replace('sleep 3\nrotate', 'rotate').replaceAll('sleep 5', 'sleep 0.05').replaceAll('sleep 2', 'sleep 0.05')
      // "quick" means under 1 s in the test instead of 20 s.
      .replace('$ran -lt 20', '$ran -lt 1')
      .replace('LOG=/tmp/foyer-kiosk.log', `LOG=${path.join(dir, 'kiosk.log')}`);
    writeFileSync(path.join(dir, 'k.sh'), script);
    const log = path.join(dir, 'fake.log');
    spawnSync('timeout', ['5', 'bash', path.join(dir, 'k.sh')], { env: { ...process.env, HOME: home, WAYLAND_DISPLAY: 'wayland-0', FAKE_LOG: log, PATH: `${fakeCurl(dir)}:${process.env.PATH ?? ''}` }, stdio: 'pipe' });
    const runs = readFileSync(log, 'utf8').trim().split('\n');
    expect(runs.length).toBeGreaterThanOrEqual(6);
    // 1 quick (fail 1), 2 long (reset), 3 quick (fail 1), 4 quick (fail 2, and local.env now forces 0), 5+ XWayland by local.env.
    expect(runs[0]).toContain('--ozone-platform=wayland');
    expect(runs[1]).toContain('--ozone-platform=wayland');
    expect(runs[2]).toContain('--ozone-platform=wayland');
    expect(runs[3]).toContain('--ozone-platform=wayland');
    expect(runs[4]).not.toContain('--ozone-platform=wayland');
    expect(runs[5]).not.toContain('--ozone-platform=wayland');
  }, 20_000);

  it('tries native Wayland twice, then falls back to XWayland for the session', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'foyer-kiosk-'));
    const etc = path.join(dir, 'etc');
    const home = path.join(dir, 'home');
    mkdirSync(etc, { recursive: true });
    mkdirSync(path.join(home, '.config/foyer-chromium/Default/Service Worker/Database'), { recursive: true });
    const fake = path.join(dir, 'chromium');
    writeFileSync(fake, '#!/usr/bin/env bash\necho "ARGS $*" >> "$FAKE_LOG"\nexit 1\n');
    chmodSync(fake, 0o755);
    writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=http://127.0.0.1:9\nFOYER_DISPLAY_ID=11111111-1111-4111-8111-111111111111\nFOYER_CHROMIUM=${fake}\n`);
    const bin = fakeCurl(dir);
    const script = launcherSource()
      .replaceAll('/etc/foyer', etc)
      .replace('sleep 3\nrotate', 'rotate')
      .replaceAll('sleep 5', 'sleep 0.05')
      .replaceAll('sleep 2', 'sleep 0.05')
      .replace('LOG=/tmp/foyer-kiosk.log', `LOG=${path.join(dir, 'kiosk.log')}`);
    const file = path.join(dir, 'foyer-kiosk.sh');
    writeFileSync(file, script);
    const log = path.join(dir, 'fake.log');
    spawnSync('timeout', ['4', 'bash', file], { env: { ...process.env, HOME: home, WAYLAND_DISPLAY: 'wayland-0', FAKE_LOG: log, PATH: `${bin}:${process.env.PATH ?? ''}` }, stdio: 'pipe' });
    const runs = readFileSync(log, 'utf8').trim().split('\n');
    expect(runs.length).toBeGreaterThanOrEqual(4);
    expect(runs[0]).toContain('--ozone-platform=wayland');
    expect(runs[1]).toContain('--ozone-platform=wayland');
    expect(runs[2]).not.toContain('--ozone-platform=wayland');
    expect(runs[3]).not.toContain('--ozone-platform=wayland');
    expect(runs[0]).toContain('--kiosk');
    const klog = readFileSync(path.join(dir, 'kiosk.log'), 'utf8');
    expect(klog).toMatch(/falling back to XWayland/);
  }, 20_000);

  it('FOYER_OZONE_WAYLAND=0 never tries native Wayland; no WAYLAND_DISPLAY means plain X11', () => {
    for (const [mode, wayland, expectFlag] of [['0', 'wayland-0', false], ['1', 'wayland-0', true], ['auto', '', false]] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), 'foyer-kiosk-'));
      const etc = path.join(dir, 'etc');
      const home = path.join(dir, 'home');
      mkdirSync(etc, { recursive: true });
      mkdirSync(path.join(home, '.config/foyer-chromium/Default/Service Worker/Database'), { recursive: true });
      const fake = path.join(dir, 'chromium');
      writeFileSync(fake, '#!/usr/bin/env bash\necho "ARGS $*" >> "$FAKE_LOG"\nexit 1\n');
      chmodSync(fake, 0o755);
      writeFileSync(path.join(etc, 'foyer.env'), `FOYER_URL=http://127.0.0.1:9\nFOYER_DISPLAY_ID=11111111-1111-4111-8111-111111111111\nFOYER_CHROMIUM=${fake}\n`);
      writeFileSync(path.join(etc, 'local.env'), mode === 'auto' ? '' : `FOYER_OZONE_WAYLAND=${mode}\n`);
      const script = launcherSource().replaceAll('/etc/foyer', etc).replace('sleep 3\nrotate', 'rotate').replaceAll('sleep 5', 'sleep 0.05').replaceAll('sleep 2', 'sleep 0.05').replace('LOG=/tmp/foyer-kiosk.log', `LOG=${path.join(dir, 'kiosk.log')}`);
      writeFileSync(path.join(dir, 'k.sh'), script);
      const log = path.join(dir, 'fake.log');
      const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, FAKE_LOG: log, PATH: `${fakeCurl(dir)}:${process.env.PATH ?? ''}` };
      if (wayland) env.WAYLAND_DISPLAY = wayland; else delete env.WAYLAND_DISPLAY;
      spawnSync('timeout', ['3', 'bash', path.join(dir, 'k.sh')], { env, stdio: 'pipe' });
      const runs = readFileSync(log, 'utf8').trim().split('\n');
      expect(runs.length).toBeGreaterThanOrEqual(3);
      for (const r of runs.slice(0, 3)) expect(r.includes('--ozone-platform=wayland')).toBe(expectFlag);
    }
  }, 20_000);

  /** Runs only the launcher's rotate() against a fake wlr-randr that prints `modes` for HDMI-A-2. */
  function randrCalls(modes: string[], env = '', failMode = false): string[] {
    const dir = mkdtempSync(path.join(tmpdir(), 'foyer-kiosk-'));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const log = path.join(dir, 'randr.log');
    writeFileSync(log, '');
    writeFileSync(path.join(dir, 'modes'), `HDMI-A-2 "Hisense HISENSE (HDMI-A-2)"\n  Enabled: yes\n  Modes:\n${modes.map((m) => `    ${m}\n`).join('')}  Position: 0,0\n`);
    writeFileSync(path.join(bin, 'wlr-randr'), `#!/usr/bin/env bash\nif [[ $# -eq 0 ]]; then cat "${dir}/modes"; exit 0; fi\necho "$*" >> "${log}"\n${failMode ? '[[ "$*" == *--mode* ]] && exit 1\n' : ''}exit 0\n`);
    chmodSync(path.join(bin, 'wlr-randr'), 0o755);
    writeFileSync(path.join(dir, 'foyer.env'), `FOYER_URL=http://127.0.0.1:9\nFOYER_DISPLAY_ID=x\nFOYER_ROTATE=270\n${env}`);
    const source = launcherSource();
    const script = `${source.slice(0, source.indexOf('\nsleep 3\nrotate')).replaceAll('/etc/foyer', dir).replace('LOG=/tmp/foyer-kiosk.log', `LOG=${path.join(dir, 'kiosk.log')}`)}\nrotate\n`;
    const run = spawnSync('bash', ['-c', script], { env: { ...process.env, WAYLAND_DISPLAY: 'wayland-0', PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    return readFileSync(log, 'utf8').trim().split('\n');
  }
  const ROTATE = '--output HDMI-A-2 --transform 270';

  it('a 4K TV on the second port is rotated, then run at 1080p 60 Hz', () => {
    const tv = ['3840x2160 px, 30.000000 Hz (preferred, current)', '1920x1080 px, 59.939999 Hz', '1920x1080 px, 60.000000 Hz', '1920x1080 px, 60.000000 Hz', '1920x1080 px, 30.000000 Hz'];
    expect(randrCalls(tv)).toEqual([ROTATE, '--output HDMI-A-2 --mode 1920x1080@60.000000Hz --transform 270']);
    // A TV that refuses the mode is still rotated and the launcher carries on.
    expect(randrCalls(tv, '', true)[0]).toBe(ROTATE);
    expect(randrCalls(tv, 'FOYER_OUTPUT_MODE=native\n')).toEqual([ROTATE]);
  });

  it('uses the refresh rate the TV lists, and leaves the mode alone when there is nothing to gain', () => {
    expect(randrCalls(['3840x2160 px, 30.000000 Hz (preferred, current)', '1920x1080 px, 59.939999 Hz'])).toEqual([ROTATE, '--output HDMI-A-2 --mode 1920x1080@59.939999Hz --transform 270']);
    expect(randrCalls(['1920x1080 px, 60.000000 Hz (preferred, current)', '1920x1080 px, 59.939999 Hz'])).toEqual([ROTATE]);
    expect(randrCalls(['1360x768 px, 60.000000 Hz (preferred, current)', '1920x1080 px, 30.000000 Hz'])).toEqual([ROTATE]);
  });

  /** The launcher with a fake player, for two starts of a Chromium that first turns `then` on in local.env. */
  function playerRun(first: string, then: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'foyer-kiosk-'));
    const bin = fakeCurl(dir);
    const log = path.join(dir, 'log');
    const player = path.join(dir, 'foyer-player.py');
    const exec = (f: string, body: string) => {
      writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(f, 0o755);
    };
    exec(path.join(bin, 'mpv'), 'exit 0');
    exec(path.join(bin, 'wlr-randr'), 'exit 0');
    exec(player, `echo "PLAYER $FOYER_URL" >> "${log}"; exec sleep 30`);
    exec(path.join(dir, 'chromium'), `echo "ARGS $*" >> "${log}"; sleep 0.5; echo ${then} > "${dir}/local.env"; exit 1`);
    writeFileSync(path.join(dir, 'foyer.env'), `FOYER_URL=http://127.0.0.1:9\nFOYER_DISPLAY_ID=x\nFOYER_CHROMIUM=${dir}/chromium\n`);
    writeFileSync(path.join(dir, 'local.env'), `${first}\n`);
    const file = path.join(dir, 'k.sh');
    writeFileSync(file, launcherSource().replaceAll('/tmp/foyer-', `${dir}/`).replaceAll('/etc/foyer', dir).replaceAll('/usr/local/bin/foyer-player.py', player)
      .replace('sleep 3\nrotate', 'rotate').replace(/sleep 2\ndone/, 'sleep 0.05\ndone'));
    spawnSync('timeout', ['2', 'bash', file], { env: { ...process.env, HOME: dir, WAYLAND_DISPLAY: 'wayland-0', PATH: `${bin}:${process.env.PATH ?? ''}` }, stdio: 'ignore' });
    const running = spawnSync('pgrep', ['-f', player], { encoding: 'utf8' }).stdout.trim();
    spawnSync('pkill', ['-f', player]);
    return { lines: readFileSync(log, 'utf8').trim().split('\n'), running };
  }
  const TIMERS = '--disable-background-timer-throttling';

  it('the video player is off by default; switched on, it starts once with the next Chromium', () => {
    const off = playerRun('FOYER_ROTATE=0', 'FOYER_ROTATE=0');
    expect(off.lines.join('\n')).not.toMatch(/PLAYER|disable-background/);
    const on = playerRun('FOYER_ROTATE=0', 'FOYER_PLAYER=1');
    expect(on.lines[0]).not.toContain(TIMERS);
    expect(on.lines.filter((l) => l.startsWith('ARGS')).at(-1)).toContain(TIMERS);
    expect(on.lines.filter((l) => l.startsWith('PLAYER'))).toEqual(['PLAYER http://127.0.0.1:9']);
  }, 20_000);

  it('switched off, the running video player is stopped at the next Chromium start', () => {
    const r = playerRun('FOYER_PLAYER=1', 'FOYER_PLAYER=0');
    expect(r.lines).toContain('PLAYER http://127.0.0.1:9');
    expect(r.lines.at(-1)).not.toContain(TIMERS);
    expect(r.running).toBe('');
  }, 20_000);
});
