<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# Foyer: working rules

Foyer runs the lobby TVs at Saint Helen. A bad deploy is visible on a wall
within minutes, so the bar is: nothing reaches `release` that has not run
in a real browser.

## Before every push to main

Run `pnpm verify` (type-check, lint, unit tests, production build, and the
player smoke test in Chromium). CI runs the same and only then
fast-forwards `release`, which is Vercel's production branch. If `verify`
is red, do not push.

The smoke test (`scripts/smoke-player.mjs`) boots `/display/<id>` with a
mocked playlist against a database that cannot answer, in a browser that
pretends to be a kiosk (540×960 at device-pixel-ratio 2, what the Android
WebViews on the TVs report), and fails on any page error, console error,
error report, missing video, a player that does not advance, a canvas that
does not fill the viewport, clipped body text, or a headline outside the
canvas. Any change to `components/player/*`, the templates, the display
page or `middleware.ts` must keep it green; extend the fixture when you
add a template or a media path.

Before pushing anything that changes how a slide looks, also run
`pnpm render-check --playlist <saved GET /api/display/<id> JSON>` against
a local server and look at the PNGs. That is the only way to see what the
wall will show; a unit test cannot.

## The canvas rule

Templates are drawn in absolute pixels on a 1080×1920 (or 1920×1080)
canvas and `FitCanvas` scales that canvas to the real viewport. Never
render a template outside `FitCanvas` (player, preview page) or outside a
scaled wrapper (admin thumbnails); never use `vw`/`vh` or viewport media
queries inside a template. The TVs do not report 1080×1920: the Displays
card shows what each one reports ("renders at 540×960 @2×").

## The service worker

`lib/player/sw-source.ts` is the player's service worker, served by
`app/sw.js/route.ts` with the build id baked into the shell cache name. It
handles only: navigations under `/display/*`, `/_next/static/*`,
`/api/manifest/*`, media (`/media/*`, Blob, `/_next/image`) and Google
Fonts. It must never touch `/api/display/*`, the heartbeat, `/api/errors`
or anything under `/admin`: those are live, and the smoke test mocks them
at the page level. Media cached by the worker is keyed by full URL, so a
changed file must get a new name (already the rule for `public/media`).

## Overrides and default content

Overrides (`lib/overrides`) are live: the pointer record carries their
compact schedules and a fingerprint of their content (rows plus the
slides they show), never the snapshot. The heartbeat picks the winner
for a display *at that instant* (`versionDocFor` → `overrideId`), so an
override starts and stops within a minute whatever the boundaries say;
boundaries are only for dated slides. Anything that changes what an
override shows (its row, a slide it references, the tenant time zone)
must end with `touchPubOverrides(tenantId)` (slide writes go through
`afterSlideWrite`). The builder applies the override named by the
document and falls back to the default content if it resolves to nothing.
Recurring rules are evaluated in the tenant's `settings.timezone`; never
in the server's zone. A web page a screen shows is https and never this
app itself (`checkWebPageUrl`).

**Video overrides** (`kind: 'video'`): one media row (type video, with a
`sha256`) becomes a synthetic `video_loop` slide; the file rides in the
manifest's `media` list like any other, so the Pis download and verify it
and the player plays it from the local store. Large files (over
`LARGE_MEDIA_BYTES`, `lib/player/readiness.ts`) never enter the browser
cache: on a Pi the playlist waits until the store has the file (one-minute
retries), elsewhere it streams; the service worker refuses to cache them.
A large upload is hashed in the browser (`lib/media/hash-file.ts`) and the
hash is accepted by `POST /api/media` once the stored size matches; the Pi
is the integrity gate. The player keeps the last playlist without an
override (`lastDefault.v1`) and, when an override's `endsAt` passes while
the server cannot be reached, goes back to it on its own. The media row's
hash is part of the override fingerprint (`overrideFields`).

**Display groups** (`display_groups`, `lib/displays`): a slide's or
override's `targetDisplays` may hold group ids as well as display ids
(UUIDs never collide). Membership is never copied into slides: the pointer
record carries the tenant's group map, `versionDocFor` puts the display's
group ids into the version document (`groups`), and the builder and the
override winner resolve targets through them, so a membership change
changes what a screen shows within a heartbeat. Any group write ends with
`touchPubOverrides(tenantId)` (which refreshes the live fields: overrides,
time zone, groups). Deleting a group or a display strips its id from every
target that keeps another one (`forgetTargetId`); a slide or override aimed
only at the deleted id keeps the dangling id and so shows nowhere, because
an empty list means every screen and a delete must never widen reach.
Pure resolution helpers are in `lib/displays/targets.ts` (edge-safe); the
Neon reads in `lib/displays/groups.ts`.

## Media files

Media rows carry `sha256` and `bytes`; the manifest lists them with an
`ext`, and Raspberry Pis store and verify files by hash
(`public/pi/foyer-agent.sh --sync-media`, served by
`public/pi/foyer-media-server.py`). Downloads resume (`curl -C -`; a
dropped transfer keeps its `.part`), only a complete file with the wrong
hash is discarded, and a file is never in place until verified; files no
manifest has needed for 30 days are removed. `--import-media FILE [SHA]`
puts a hand-carried file into the store under its hash. Register uploads through
`POST /api/media` so the hash is computed; never point a media row at a
URL whose bytes can change. Every file under `public/pi/` that a device
installs must be in `RELEASE_FILES` (`lib/devices/release.ts`), and any
change to one of them needs an `AGENT_VERSION` bump. The player maps CDN URLs to local ones in
`lib/player/local-media.ts`; everything else keeps using the CDN URL. A
local URL (`http://127.0.0.1:8787/…`) must reach the browser untouched:
any `next/image` that can show one sets `unoptimized` for it
(`isLocalMediaUrl`), because the optimizer runs on Vercel and cannot fetch
the Pi; the service worker never handles it. If a local file fails to load
the player turns the store off (`localMediaFailed`) and re-maps the
playlist to the CDN in place rather than skipping the slide; the store is
tried again at the next playlist change or reload.

## The video player on a Pi

`public/pi/foyer-player.py` (127.0.0.1:8788) plays a video override in mpv,
in a window above Chromium. Off unless `FOYER_PLAYER=1` in `local.env`; the
kiosk launcher starts it. The page stays in charge
(`lib/player/native-video.ts`): it asks for a stored file by hash, renews
every 5 s, and says stop. Every failure must end with mpv gone and the
page's own `<video>` playing; never add a path that can leave mpv covering
the page. It answers only Foyer's origin, because a web page slide can reach
loopback too. A restarted Chromium opens above mpv, so a new page session
makes the player close and reopen its window. Only slides with nothing drawn
over the video (`video_loop`) may use it.

## What the player must survive

- Database down: `TenantTheme` falls back to brand defaults; the player
  runs on its cached playlist (localStorage).
- A broken slide: `SlideErrorBoundary` bans it for the session.
- A crash above the slide: `PlayerBoundary` shows the tenant's logo on navy, reports
  once and reloads with backoff. Never let the Next.js "Application error"
  page reach a TV.
- Media: everything permanent lives in `public/media` (CDN, included
  transfer). Blob is for one-off uploads only.

## Live state lives in the live store, not Neon

Anything that changes every minute (heartbeats, agent vitals, reload
flags, queued commands, page-load counts, error-burst counters, short
caches) goes through `lib/live` (Upstash Redis in production, memory in
tests and `LIVE_STORE=memory`, a Neon key-value table behind a circuit
breaker when Redis is down). A player, agent or cron request must not
read or write Neon on its routine path; Neon is for durable records and
for state changes (an outage opening, an alert, a command audit). If you
add a field the dashboard shows every poll, it belongs in the live store.

Every live key is tenant-scoped (`t:<tenantId>:…`); use the `Scope`
helpers in `lib/live/state.ts`, never raw keys.

## Device telemetry

Per-minute device health goes into hourly hashes in the live store
(`healthTick`, 48 h TTL); the daily rollup writes one `device_health_days`
row per device. Do not write per-check-in telemetry to Neon. Device
settings the admin changes (maintenance, CEC) live in `devices.config`,
reach the Pi in the check-in reply, and are kept on the Pi in
`/etc/foyer/local.env`. The kiosk launcher (a heredoc in `install.sh`,
tested by extraction in `lib/pi/__tests__/kiosk-launcher.test.ts`) starts
Chromium on native Wayland for hardware video decode and falls back to
XWayland after two consecutive quick exits, or when the frame watchdog
writes `FOYER_OZONE_WAYLAND=0`; the launcher re-reads `local.env` before
every Chromium start. Never add an `--enable-features` switch of our own
to the kiosk flags: Chromium keeps only the last one and the Pi package
passes its own.

## Multi-tenancy

Foyer is built to run more than one parish from one deployment. Every
query filters by tenant; every admin route checks that the row it touches
belongs to the session's tenant; live keys, caches, media paths and device
credentials are tenant-scoped; cron jobs iterate tenants. No parish name,
time zone, URL or policy is hard-coded in the core: it comes from the
tenant's settings (the one exception today, `QUIET_TZ`, is on the list to
move). Do not add billing, registration or plan logic.

## Cost rules

- Players heartbeat once a minute by day and every ten minutes in quiet
  hours (`QUIET_HOURS`, default 23-6 Eastern); the cron does nothing in
  quiet hours so Neon can sleep. Do not add polling to the player.
- The playlist version comes from the publication pointer
  (`lib/manifest/pointer.ts`) in the live store, never from a Neon query
  on a routine path. Heartbeat and agent routes read Neon at most once per
  ten minutes per display (the cached display row). Publish must write the
  pointer last (`setPubRecord`); anything that changes a manifest's
  content must be an input to the version hash (`VersionDoc`), or the CDN
  will keep serving the old bytes forever. If you change what
  `buildManifestFromNeon` emits (a field, a shape, a resolution rule),
  bump `MANIFEST_SCHEMA` in `lib/manifest/pointer.ts` in the same commit.
- The display page renders without a database: theme and quiet hours
  arrive in the manifest. Do not add a server query to
  `app/display/**`.
- No new background jobs without a reason written in the cron file.

## Conventions

- Edits are staged; `publishPlaylist` is the only way content reaches a
  TV. Every write path (admin, MCP, ingest) audits with a clear action
  name and never deletes slides.
- Secrets only in Vercel env; never in code, logs, tests or docs.
- Server-to-server routes (`/api/mcp`, `/api/ingest`, `/api/cron`,
  `/api/health`, `/api/agent/*`, `/api/enroll`, `/api/pi/*`) are exempt
  from the session gate in `middleware.ts` and carry their own auth or
  none by design. Say which in the route comment.
- Device credentials are derived, never stored (`lib/devices/keys.ts`).
  The agent token goes only in an Authorization header; the player key
  may sit in a kiosk URL because it can do nothing but heartbeat. Pi
  software is installed only from a signed release manifest; never add an
  unsigned download path to the agent. Anything a device must keep across
  updates goes in `/etc/foyer/local.env`, which the installer never
  rewrites on `--agent-only`.
- Routes under `app/display/*` and `app/api/display/*` are public (the TVs
  have no session). Treat their inputs as hostile.
