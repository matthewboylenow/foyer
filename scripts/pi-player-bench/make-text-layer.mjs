// Renders the opening ("Welcome!") slide through the real player page and saves
// only what sits on top of the background video, as a transparent PNG. This is
// how the proposed Foyer player would get its text layer. Needs a running app
// (see scripts/smoke.sh for the environment):
//
//   BASE_URL=http://localhost:3999 node scripts/pi-player-bench/make-text-layer.mjs OUT.png [slide-content.json]
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const [out, contentFile] = process.argv.slice(2);
if (!out) throw new Error('usage: make-text-layer.mjs OUT.png [slide-content.json]');
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3999';
const ID = '33333333-3333-4333-8333-333333333333';
const content = contentFile
  ? JSON.parse(readFileSync(contentFile, 'utf8'))
  : { headline: 'Welcome!', headlineSize: 'small', subline: '<p>Worshipping God.</p><p>Serving Others.</p><p>Making Disciples.</p>', logoSize: 100 };

const playlist = {
  orientation: 'portrait',
  version: 'bench',
  slides: [{
    id: 'bench', tenantId: 't', templateType: 'parish_identity', title: 'bench',
    content: { ...content, templateType: 'parish_identity', bgVideoFit: 'cover', bgVideoMediaId: 'v', logoMediaId: 'l' },
    contentLandscape: null, scheduleType: 'evergreen', startAt: null, endAt: null, targetDisplays: [], active: true,
    priority: false, pin: null, weight: 1, durationOverrideSec: 600, collectionId: null, displayOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdBy: null, updatedBy: null, sourceId: null,
    resolvedMedia: { logoUrl: '/media/saint-helen-logo-submark-vector-white.png', bgVideoUrl: '/media/hero-2026-portrait.mp4' },
  }],
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
const json = (body) => (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
await page.route((u) => u.pathname === `/api/display/${ID}`, json(playlist));
await page.route(`**/api/display/${ID}/heartbeat`, json({ ok: true, version: 'bench', reload: false }));
await page.route('**/api/errors', json({ ok: true }));
await page.goto(`${BASE_URL}/display/${ID}`, { waitUntil: 'load', timeout: 90_000 });
await page.waitForSelector('[data-canvas] h1', { timeout: 60_000 });
await page.waitForTimeout(8000); // entrance animations finish
await page.evaluate(async () => {
  await document.fonts.ready;
  // The video and everything painted behind it go; the slide layer stays.
  document.querySelectorAll('video').forEach((v) => { v.style.display = 'none'; });
  for (let el = document.querySelector('[data-canvas]'); el; el = el.parentElement) el.style.setProperty('background', 'transparent', 'important');
  // Development-server overlay, never part of a slide.
  document.querySelectorAll('nextjs-portal').forEach((n) => n.remove());
});
await page.screenshot({ path: out, omitBackground: true, animations: 'disabled' });
await browser.close();
