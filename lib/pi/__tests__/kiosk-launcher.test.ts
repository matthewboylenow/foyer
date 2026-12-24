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

describe('foyer-kiosk.sh', () => {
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
    const script = launcherSource()
      .replaceAll('/etc/foyer', etc)
      .replace('sleep 3\nrotate', 'rotate')
      .replaceAll('sleep 5', 'sleep 0.05')
      .replaceAll('sleep 2', 'sleep 0.05')
      .replace('LOG=/tmp/foyer-kiosk.log', `LOG=${path.join(dir, 'kiosk.log')}`);
    const file = path.join(dir, 'foyer-kiosk.sh');
    writeFileSync(file, script);
    const log = path.join(dir, 'fake.log');
    spawnSync('timeout', ['4', 'bash', file], { env: { ...process.env, HOME: home, WAYLAND_DISPLAY: 'wayland-0', FAKE_LOG: log, PATH: process.env.PATH ?? '' }, stdio: 'pipe' });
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
      const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, FAKE_LOG: log };
      if (wayland) env.WAYLAND_DISPLAY = wayland; else delete env.WAYLAND_DISPLAY;
      spawnSync('timeout', ['1.5', 'bash', path.join(dir, 'k.sh')], { env, stdio: 'pipe' });
      const runs = readFileSync(log, 'utf8').trim().split('\n');
      expect(runs.length).toBeGreaterThanOrEqual(3);
      for (const r of runs.slice(0, 3)) expect(r.includes('--ozone-platform=wayland')).toBe(expectFlag);
    }
  }, 20_000);
});
