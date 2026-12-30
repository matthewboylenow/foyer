# Signage App: Spec Documentation

This is the full spec for a Saint Helen Parish digital signage app, structured for Claude Code in GitHub Codespaces.

## Product Name

**Foyer.** Literal, friendly, works inside or outside the Catholic vertical. Travels well to Protestant churches, schools, and nonprofits if the product expands beyond Saint Helen.

Repo: `foyer`. Domain: TBD (likely `foyer.app` or similar). For Saint Helen's internal deployment: `signage.sainthelen.org`.

## Reading Order

For a first read, go in numeric order. For implementation, the suggested build order is in 12.

| File | What's In It |
|---|---|
| `00-overview.md` | What we're building, goals, scope, constraints, success criteria |
| `01-tech-stack.md` | Pinned versions (Next 15.x, not 16), rationale, what we're not using |
| `02-architecture.md` | Repo structure, route map, data flow |
| `03-database.md` | Drizzle schema, all tables, seeds |
| `04-design-system.md` | Brand tokens, type scale, layout, motion principles |
| `05-templates.md` | All seven slide templates with content shapes and visual treatment |
| `06-motion.md` | The six reusable motion primitives, composition rules, performance notes |
| `07-display-player.md` | The kiosk route, shuffle logic, offline cache, watchdog, nightly reload |
| `08-admin.md` | Admin UI: slide list, editor, displays page, settings, mobile considerations |
| `09-paste-to-parse.md` | Parsers for Mass intentions, weekly association, sanctuary candle |
| `10-auth.md` | Microsoft Entra ID plus email OTP via Resend |
| `11-deployment.md` | Vercel, Neon, Blob, Resend, OptiSigns configuration |
| `12-getting-started.md` | Codespaces setup, build order, smoke test |

## Key Architectural Decisions

1. **Separate repo** from the website rebuild. Keeps the door open for spinning this off as a product later.
2. **Next.js 15.x locked.** Do not upgrade to 16.
3. **No video in v1.** Schema has a video slot reserved, no upload pipeline yet. Focus is on motion typography that looks crafted, not stock backgrounds.
4. **Random shuffle with weighted pool.** Shuffle-don't-repeat algorithm. Reshuffle every loop.
5. **OptiSigns handles takeovers**, not the app. The app only worries about slide-level evergreen vs dated scheduling.
6. **Paste-to-parse** is the authoring pattern for Mass intentions. Vercel-style. Vital for keeping update time under 90 seconds.
7. **Tenant ID reserved in schema** from day one so a future multi-tenant SaaS is not a rewrite.

## Media & Blob Budget

Displays run 24/7, so every byte an asset weighs is paid for repeatedly in Vercel Blob
data transfer and per-request "simple operations." The guardrails, in order of where
they act:

1. **On upload (browser):** `lib/optimizeImage.ts` downscales backgrounds to ≤2560px
   and re-encodes to WebP before anything reaches Blob; logos are downscaled only,
   keeping their format. Videos are capped at 15 MB by the upload token
   (`app/api/upload/client/route.ts`).
2. **In storage:** blob URLs are immutable (random suffix), so uploads set a 1-year
   `Cache-Control` — browsers and the image optimizer never re-fetch unchanged files.
3. **On the player:** background images render through `next/image` (the optimizer's
   edge cache serves displays; Blob is only hit on a cache miss), the next-slide
   prewarm warms that same optimized URL — never the raw original — and bg videos are
   mounted once per page load by `BgVideoStack` instead of re-streaming per rotation.

Rules of thumb when authoring: background photos should land under ~1 MB after the
automatic compression; video loops ~10s at ≤15 MB; check the media library, which
shows the stored size of every asset, and delete unused files.

## Raspberry Pi players (no OptiSigns needed)

Any browser pointed at `/display/<id>` is a player, so OptiSigns keeps working
unchanged. To run a screen without a subscription, use a Raspberry Pi 4/5 with
the official power supply and a fan case (~$100 one time):

1. Flash **Raspberry Pi OS Lite (64-bit)** using Raspberry Pi Imager (set a
   user, Wi-Fi and SSH in the imager's settings). The Desktop edition works
   too; the installer detects which one it is on. Lite is leaner: the
   installer adds the labwc compositor and starts it from the console.
2. Boot it on the TV, open a terminal (or SSH in), and paste the command from
   **Displays → ⋯ → Set up a Raspberry Pi**. It looks like:

   ```
   curl -fsSL https://signage.sainthelen.org/pi/install.sh | sudo bash -s -- \
     --url https://signage.sainthelen.org --display <display-uuid> --rotate 90 --reboot
   ```

   `public/pi/install.sh` installs Chromium in kiosk mode, rotates the output,
   disables screen blanking, auto-logs into the desktop, and installs
   `public/pi/foyer-agent.sh` as a systemd timer.
3. Within a minute the display card shows a **Raspberry Pi** badge with the
   Pi's temperature, uptime and IP, and the **Reboot**, **Screenshot** and
   **Update agent** actions light up.

**How monitoring works.** The player heartbeats once a minute
(`POST /api/display/[id]/heartbeat`); the reply carries the playlist version,
so the player only refetches the playlist when something changed (with an
`If-None-Match` ETag as a safety net every 15 minutes). The Pi agent checks
in once a minute (`POST /api/display/[id]/agent`) with vitals and collects one
queued command. A cron (`/api/cron/display-check`, every 5 minutes, see
`vercel.json`; needs `CRON_SECRET`) opens outage rows in `display_events` and
emails the addresses in **Settings → Screen alerts** once a screen has been
silent past the threshold; the heartbeat route closes the outage and sends the
"back online" email. Uptime percentages and the 7-day strip on the Displays
page are computed from those outage rows — nothing is stored per heartbeat.

On the Vercel Hobby plan crons only run daily; point any external pinger
(UptimeKuma, a Pi cron) at `/api/cron/display-check` with
`Authorization: Bearer $CRON_SECRET` every 5 minutes instead.

## Weekly email import (paste-in)

**Admin → Email import.** Paste the sent HubSpot email's source (or its plain
text). `lib/import/html-to-text.ts` strips the layout and Claude
(`lib/import/parse-email.ts`, structured output) splits it into one slide per
announcement with the copy preserved word for word: heading = the section
heading, subtitle = date · time · place, body paragraphs as written, and the
call-to-action sentence on its own line (also encoded as a QR code when it has
a link). You review each proposal with a live preview, untick what shouldn't
run, and create them in a new "Email blast · <date>" collection; last week's
email slides are turned off in the same step. Needs `ANTHROPIC_API_KEY` on the
server. Headlines render at the small size only; the size picker is gone.

## Publish to screens (staged edits)

Edits on the Slides page and in the editor are staged. **Publish to screens**
(the bar at the top of Slides, or "Save & publish" in the editor) copies every
active slide into a `playlist_snapshots` row; the player serves the latest
snapshot, still filtering dated slides by their own dates at serve time, so
auto-expiry keeps working. Until the first publish there is no snapshot and
the player serves the live rows (the pre-v23 behavior). The bar lists what
differs between the admin and the screens. Takeover slides publish
automatically when saved or toggled; the email import has a "publish right
away" switch. Snapshot history is kept to the last 20.

**Roll back.** The bar's "Roll back" button steps the screens back to the
previous publish (the last ten are remembered, and each press consumes one);
staged edits are untouched, so publishing again moves forward. A publish
whose snapshot has since been pruned is skipped. The bar also says how many online
screens are on the current publish, so you can see a publish land.

**How a publish reaches a screen.** Publishing writes the snapshot, then
moves one small *publication pointer* per parish in the live store. A
screen's heartbeat answers with the version it should be on, a 16-character
hash of everything that affects its playlist (snapshot, display, orientation,
settings, and which dated slides are in their window right now). The player
then fetches `/api/manifest/<displayId>/<version>.json`, which never changes
for a given URL and is cached on the CDN for a year; the first request per
version builds it from the database, every later one is served from the edge.
Theme colours and fonts travel inside the manifest, so the display page
itself needs no database at all.

## Loop order: pins

Rotation is a weighted shuffle, except for pinned slides (`slides.pin`,
set under "Where in the loop" in the editor): 'start' slides play first
every loop and 'end' slides play last, each exactly once, in the drag order
of the Slides page. Saint Helen pins Welcome to the start and Mass
Intentions → Weekly Mass Association → Sanctuary Candle to the end, so the
loop always closes with the parish slides and reopens on Welcome.

## Takeover, QR codes, posters, event dates

- **Takeover** (a switch in the slide editor, `slides.priority`): while any
  eligible slide has it on, every TV shows only takeover slides. This is the
  emergency/funeral/closure override that OptiSigns used to provide. Combine
  with a dated schedule so it turns itself off.
- **QR codes**: the General and Poster templates take a sign-up link and
  render it as a scannable code with a caption (`components/templates/QrBadge.tsx`).
- **Poster / Flyer** template: a finished flyer full-screen, whole image over
  a blurred copy of itself (or cropped to fill), optional caption and QR.
- **Event date** on General slides: shown as "Sunday, October 12" when the
  free-text line is empty, and a one-click "turn off the morning after the
  event" sets the end date for you.

## Brand and Voice

This app does not generate content. The brand voice (warm, personal, Saint Helen) is enforced by the content authored in the admin, not by the templates. The templates enforce the visual brand: navy, rust, cream, gold, Libre Baskerville and Libre Franklin.

## Questions to Answer Before Implementation Starts

1. Microsoft Entra tenant and app registration details (for auth setup).
2. Resend account (existing parish account or new).
3. Neon project (existing parish account or new).
4. Subdomain choice (`signage.sainthelen.org` is the recommendation for Saint Helen).

## v1.5 Roadmap (Post-Launch)

Once v1 is live at Saint Helen and proven stable, these are the next moves to turn Foyer into a sellable product.

### Tenant Branding (the big one)
- Expose `primaryColor`, `accentColor`, `creamColor`, `goldColor` in the Settings page as color pickers. Schema already supports this.
- Logo upload per tenant (already in schema, just needs UI in Settings).
- Optional custom font upload (one serif, one sans). Templates already use CSS variables for fonts, so this is mostly a Settings UI change and a webfont loader.
- This is what stops every Foyer customer from looking identical. Catholic parishes will use cream and navy. Protestant churches might want black and gold or modern blue and white. Schools could go school-color.

### Pricing and Self-Serve Signup
- Single tier: $29/month per location, unlimited screens up to 10, then $5 per additional screen.
- Annual: $290/year (two months free).
- Free 60-day trial with full features, one screen.
- Position as content layer on top of OptiSigns, not a replacement. The comparison is "Foyer + OptiSigns vs Canva + OptiSigns," not "Foyer vs OptiSigns."

### Template Library Expansion
The moat. Each new template is 2-3 days of work and a piece of marketing content. Targets for v1.5:
- Prayer request slide
- Ministry highlight (recurring slot for spotlighting one ministry)
- Capital campaign progress thermometer
- Sermon series promo (Protestant-leaning)
- Liturgical season countdown (Advent, Lent)
- Baptism announcement
- Memorial / death notice
- Newcomer welcome with QR code

### Multi-Tenant Activation
- The `tenantId` column is already on every table. Activate it in queries (`WHERE tenant_id = ?` everywhere).
- Add a tenant signup flow on a marketing landing page.
- Billing via Stripe (subscription, not per-screen metering in v1.5).
- Tenant-scoped admin (a Saint Helen user only sees Saint Helen slides).

### Per-Slide Color Mood (v2 territory, not v1.5)
- Add a `colorMood` field on slides that can override the tenant default for that specific slide.
- Use case: a Christmas slide using red and gold while the rest of the year is navy and rust.
- Defer until the per-tenant palette work is proven.

### Other v1.5 Nice-to-Haves
- Per-screen content differentiation (use the existing `targetDisplays` array).
- Video upload pipeline (transcoding to two H.264 variants, audio stripped, capped at 15 seconds).
- Audit log UI for "who turned off the sanctuary candle slide last Sunday."
- Slack notification on slide publish (optional integration).

## Media: bundled vs uploaded

Backgrounds, the logo and the video loop ship with the app in
`public/media/` and are served by Vercel's CDN as ordinary (included)
data transfer. Their `media.blob_url` is a path like
`/media/advent-glow-joy-candle.jpg`. Files uploaded through the admin go
to Vercel Blob as before and are billed as Blob transfer when served, so
keep Blob for one-off posters and put anything permanent in `public/media`
(then point its media row at the new path). To replace a bundled file,
give it a new name: players cache `/media/*` for a day.

The Displays page shows how many times each screen's page was loaded in
the last 24 hours. A kiosk that reloads on its own schedule re-downloads
every background each time; that number is the first thing to check when
transfer looks high.

## Operations

**Release flow.** `main` is where work lands; `release` is what Vercel
deploys to foyer.sainthelen.org. GitHub Actions (`.github/workflows/ci.yml`)
runs type-check, lint, unit tests, the production build and the player
smoke test on every push to `main`, and fast-forwards `release` only when
all of it passes. Locally, `pnpm verify` runs the same checks. To roll back,
push the previous good commit to `release` (or use Vercel's instant rollback).

**Is it working?** Three signals, in order of truth:
1. Admin → Displays: green "no player errors in the last hour" under the
   heartbeat, or a red count with the last message on hover.
2. `GET /api/health`: 200 when the app and database answer, 503 otherwise.
   Point an uptime monitor at it. The TVs keep playing their cached
   playlist even when this is red.
3. Open the display URL from the Displays card in a browser: that is
   exactly what the TV renders, at any window size. The slide is laid out
   on a fixed 1080×1920 canvas and scaled to the screen, so text is the
   same size on every device. The Displays card shows what each TV's
   browser reports ("renders at 540×960 @2×"); if a screen ever looks
   wrong, save its playlist JSON and run `pnpm render-check` to see every
   slide the way that device does.

**Alerts.** With alert emails set under Settings → Screen alerts, you get
one email when a screen stops checking in, one when it is back, and one
when a screen's player reports three or more errors in fifteen minutes
(at most hourly per screen).

**Live store.** Heartbeats, agent vitals, queued commands and the
dashboard's live state are kept in Upstash Redis (Vercel Marketplace;
`UPSTASH_REDIS_REST_URL` and `_TOKEN`, or the `KV_REST_API_*` names the
integration sets). Without those variables production uses the `live_kv`
table in Neon, which works but keeps Neon awake; `LIVE_STORE=memory|neon|upstash`
overrides. If Redis is unreachable a circuit breaker serves from Neon with
hash writes budgeted to one per key per five minutes, the offline
threshold stretches by the same amount, and the Displays page shows
"live store degraded" until Redis is back. Order when first enabling:
apply migration 0015 (`live_kv`), set the Upstash variables on
production, then deploy.

**Raspberry Pi devices.** A Pi is enrolled with a one-time code from the
Displays page ("Set up a Raspberry Pi"); the installer exchanges it for a
device id, a player key (low privilege, lives in the kiosk URL) and an agent
token (privileged, `/etc/foyer/agent.token`, only ever sent as a bearer
header), plus the release signing public key. A Pi already running the v1
agent is enrolled with "Enrol this Pi" on its card: the code is handed over
on its next check-in and nobody touches the device. Agent commands (reload,
screenshot, reboot, update, rotate) are per device, expire if not picked up,
and are acknowledged step by step; the card shows the timeline. Software
updates install only a release whose manifest the server signed
(`RELEASE_SIGNING_KEY`, a base64 32-byte Ed25519 seed; generate one with
`node -e "const c=require('crypto');const k=c.generateKeyPairSync('ed25519').privateKey.export({format:'der',type:'pkcs8'});console.log(k.subarray(k.length-32).toString('base64'))"`
and set it only in Vercel). Device settings that must survive updates
(rotation, and later CEC and maintenance) live in `/etc/foyer/local.env`,
which the updater never writes. `PLAYER_KEY_SECRET` and `AGENT_KEY_SECRET`
are optional; without them both are derived from `AUTH_SECRET`.

**Offline playback.** The display page registers a service worker
(`/sw.js`, built per deploy) that keeps the page shell, the app's static
files, the manifests it has seen, media and fonts. With the network gone a
kiosk reloads from the cache and plays its last playlist; a brand-new Pi
with no cache yet shows a quiet navy "waiting for the network" page that
retries on its own, never a browser error page. A newly published playlist
goes on screen only once every media file it needs is cached
(last-known-good); if something cannot be fetched within 90 s the old
playlist keeps playing, one error report names the files, and it is tried
again ten minutes later. A slide whose image fails to load is skipped for
the session and reported once. If the player page crashes three times in
ten minutes it drops the service worker and caches before reloading, so a
bad cached build cannot loop. The kiosk launcher (installer v2.1, agent
2.1.0: use "Update Pi agent") starts Chromium after 20 s without network
once a service worker exists in the profile.

**Media on the Pi.** Agent 2.2 keeps every file the display's current
playlist needs in `/var/lib/foyer/media`, named by content hash and
verified before use, and serves it to the page from `127.0.0.1:8787`
(`foyer-media-server.py`, read-only, loopback only). The page plays local
files when it has them and the CDN otherwise, so a Pi plays through an
outage with nothing but power. Downloads run in their own transient unit
after each check-in, keep at least 1 GB or 10 % of the disk free, and files
no playlist has needed for a week are removed. The device line on the
Displays page shows "media n/m on device", what is being fetched, free
space and the cached version. The manifest carries each file's `sha256`,
`bytes` and `ext`; hashes are computed when a file is registered and the
hourly cron fills in any that are missing. The same agent run also keeps a
frame watchdog: a small screenshot every minute, and if the image is
identical fifteen times in a row while the playlist is dynamic (several
slides or a video) it restarts Chromium, at most once per half hour, and
the card says so; a single still slide is never judged. The media server
runs as `nobody`, ships in the signed release, and Chromium is allowed to
reach it from Foyer's origin by a managed policy the installer writes.
Rollout: "Update Pi agent" (2.2.1) on each Pi.

**Overrides.** Admin → Overrides puts other content on some screens for a
while: chosen slides, a collection, or a web page, on all screens or some,
at a priority (100 emergency, 75 important, 50 normal, 25 background), in
a window ("from … until …", either end open) and optionally only on
certain days and hours in the parish's time zone (Settings → Time zone).
The highest priority wins; two overrides at the same priority may not
overlap on the same screens (the save is refused and names the clash).
Overrides are live, not staged: a save, "End now" or a delete reaches the
screens within a minute, and when an override ends the usual content is
back on its own. "Emergency notice" is one form: headline, details,
how long; it is on every screen within a minute at priority 100. A
display can also have **default content** that is a web page rather than
the playlist (Displays → ⋯ → Show a web page by default; the Prayer Wall
on Church Left); overrides still take precedence and it comes back when
they end. A web page is also a slide type ("Web page") for use inside a
playlist. The site must allow being framed by this app
(Content-Security-Policy `frame-ancestors`). Before an override starts,
the cron checks every Raspberry Pi it targets 24 h and 2 h ahead and emails
the alert list if one is offline or still missing files.

**Display groups and bulk assignment.** Displays → Groups names a set of
screens ("Lobby TVs"). A slide or an override can then be aimed at the
group instead of ticking the same screens each time; a group follows its
members as they change, within a minute and without a publish. On the
Slides page, select several slides and "Show on…" puts them on the same
screens or groups in one step. In the editor, "side by side" shows the
vertical and horizontal versions together; on a display's card, "preview
at this size" opens the slide on screen in a window the size that TV
reports.

**Video overrides (a memorial scroll, a concert recording).** Overrides →
New → "A video, full screen": upload an MP4 of any length (up to 4 GB).
The browser checksums it, uploads it straight to storage in parts with a
progress bar, and registers it; the override then names it. Choose
whether its sound plays and whether to show the whole picture or fill the
screen, pick the screens, and the window (in your clock's time zone; the
page says the parish zone). Each Raspberry Pi downloads the file once to
its own disk, verifying it, resuming after a dropped connection, and only
then switches to the video, which loops full screen and keeps playing
through internet outages and reboots. Other screens stream it. The
override's screens list shows each one as scheduled, downloading (with
progress), ready, playing, expired or failed. When the window ends, every
screen goes back to its usual content on its own, even if it is offline
at that moment. A file carried to a Pi by hand (USB stick) goes into the
store with `sudo /usr/local/bin/foyer-agent.sh --import-media /path/to/file.mp4
<sha256>`; the checksum shown in the media library must match. Order of
operations for a new video override: update the Pi agents, make sure every
screen is on the current player build and its normal playlist (a Reload
from the Displays page does both), then create the override; the player
keeps that normal playlist aside so the screen can leave the video on
time even if the internet is down then. A Pi has no clock battery: after
a power cut with no internet its clock resumes from the last saved time,
so an offline end can run late by the time the power was off. Screens
without a Pi (a browser or TV app) stream the video and keep a copy in
the browser cache when it has room; the admin page says so. Smooth 1080p
video on a Raspberry Pi needs Chromium's hardware decoder, which Raspberry
Pi OS provides on the native Wayland path: the kiosk launcher tries that
first and falls back to XWayland if Chromium will not start on it (set
`FOYER_OZONE_WAYLAND=0` or `=1` in `/etc/foyer/local.env` to force one). It also runs the TV at
1080p 60 Hz when the TV offers that and is in another mode (a Pi 4 drives most
4K TVs at only 30 Hz); `FOYER_OUTPUT_MODE=native` in the same file keeps the
TV's own mode.

If the native path ever shows a frozen picture, the agent's frame
watchdog forces XWayland on that device after two stuck recoveries in a
row. A launcher change takes effect on the next reboot. Manual escape
hatch over SSH: `echo FOYER_OZONE_WAYLAND=0 | sudo tee -a /etc/foyer/local.env && sudo reboot`.

**Video player (off by default).** With `FOYER_PLAYER=1` in
`/etc/foyer/local.env`, a full-screen video override is played by mpv above
Chromium (`foyer-player.py`), and Chromium takes over if that fails. Restart
Chromium ("reload" on the dashboard) after changing it. It needs the `mpv`
package, which a full install adds and an agent update does not
(`sudo apt install mpv`). See what it is doing with
`curl 127.0.0.1:8788/status` and `/tmp/foyer-player.log`.

**Device management.** Each Raspberry Pi's line on the Displays page has
Maintenance (alerts for that screen are off while you work on it; a wrench
shows), CEC (optional: the TV is switched on and off by schedule over
HDMI-CEC from its own timer, never from the player; the line shows the last
result; it needs `cec-utils`, which new installs include and older Pis get
with `sudo apt install cec-utils`; try it on one Pi first, since some TVs
ignore CEC), the command timeline, and the previous UTC day's health
(uptime, maximum temperature, throttled minutes) from a daily rollup. A Wi-Fi screen losing
more than 5 % of pings is flagged. Offline alerts are debounced: the "back
online" email waits until a screen has stayed back for five minutes, and a
screen bouncing three or more times in an hour gets one summary email an
hour instead of one per bounce. Hourly health detail lives in the live
store for 48 hours; one row per device per day reaches Neon
(`device_health_days`), the only per-minute telemetry that does (error reports and agent-version changes are per event).

**Manifests and the pointer.** `t:<tenant>:pub` in the live store is the
only thing that says which snapshot the screens are on; if it is ever lost
it is rebuilt from the newest snapshot on the next request, and the hourly
cron checks it against Neon. `/api/manifest/...` responses are immutable by
construction: a change to anything they depend on changes the URL. If a
manifest looks wrong, publish again (new snapshot, new version); never try
to edit one in place.

**Quiet hours.** Between `QUIET_HOURS` (default `23-6`, Eastern) players
heartbeat every ten minutes instead of every minute and the outage cron
stands down, so the database can suspend overnight. Offline thresholds
stretch to match. Set `QUIET_HOURS=""` to disable.

**Retention.** Player error reports are kept 30 days and page-load events
14 days (pruned by the cron). Audit log and slides are never pruned.
