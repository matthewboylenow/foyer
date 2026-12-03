# Foyer as a Raspberry Pi signage platform: audit and plan

Written 2026-12-03 against commit 05b1d26. Nothing in this document has been
built yet; it is the case for the work, with the evidence, so the
architectural changes can be agreed before code moves.

Scope of the audit: every database touch on the player, agent, cron and
admin paths; the Pi agent and installer; the Vercel bill for one
representative day; the production database's contents and activity.

## 1. Where we are

### Components

| Piece | What it is today |
|---|---|
| Admin | Next.js 15 app on Vercel (Pro). Auth.js sessions, Drizzle ORM. |
| Database | Neon Postgres, 13 MB, one tenant, 2 displays, 76 slides (18 active), 20 playlist snapshots. Reached over Neon's HTTP driver, one round trip per query, no connection reuse. |
| Player | `/display/<id>`: a React page the TV's browser loads. Heartbeats once a minute, caches the playlist in localStorage, reloads itself on a watchdog or at 3 AM. |
| Devices | Lobby: an OptiSigns Android box and a Fire TV stick, both on the same display id, both reloading the page every 6 to 7 minutes on their own schedule. Meaney Hall: a Raspberry Pi with the agent, installed today. |
| Pi agent | A bash script on a systemd timer, every 60 s: posts vitals, receives at most one command (reboot, reload, screenshot, update), executes it. No authentication beyond the display UUID. |
| Media | Fixed media in `public/media` on the Vercel CDN; uploads in Vercel Blob. |
| Alerts | A Vercel cron every 5 minutes opens outage records and emails after a threshold. |

### Every routine database touch, with daily counts

Counts assume today's fleet: 3 players (2 on Lobby, 1 Pi) and 1 agent.
"Quiet hours" (23:00 to 06:00) only slow the browser heartbeat and the cron.

| Path | Cadence | Neon queries per call | Per day |
|---|---|---|---|
| `POST /api/display/:id/heartbeat` | 1/min by day, 1/10 min at night, per player | 2 to 3 (find display, update, version hash unless cached 20 s) | ~3,200 calls, ~8,000 queries |
| `POST /api/display/:id/agent` | 1/min always, per Pi | 2 (find, update) | 1,440 calls, 2,880 queries |
| `GET /api/display/:id` full | every fresh page load | 5 (version, display, snapshot, settings, media) + 1 insert | ~440 calls, ~2,600 queries |
| `GET /api/display/:id` safety poll | every 15 min per player | 1 (304) | ~290 |
| `/display/:id` page SSR | every fresh page load | 1 (settings for the theme) | ~440 |
| `GET /api/cron/display-check` | every 5 min, skipped at night | 8 to 10 (displays, two prunes, error stats x2 per display, outage checks) | ~200 calls, ~1,800 queries |
| `GET /api/displays/status` (admin) | every 15 s while the Displays page is open | ~15 (displays, slides, settings, media, then 7 per display) | ~3,600 per hour open |
| `GET /api/publish/status` (admin) | every 20 s while Slides is open | 2 (latest snapshot with full JSON, all slides) | ~360 per hour open |

Baseline with no admin open: roughly 16,000 to 18,000 Neon queries a day,
one every 5 seconds, around the clock. The Pi agent alone guarantees a
query every 60 seconds at 3 AM.

### What that means for Neon

Neon bills compute by the hour the endpoint is awake and suspends it after
an idle period (5 minutes by default). With a query every minute from the
agent, and every minute from each browser player by day, the endpoint can
never suspend. The quiet-hours work in November cut the overnight query
count but, now that a Pi is installed, the agent's check-in undoes it: the
database is awake 24 hours a day for a 13 MB dataset that changes a few
times a week.

I cannot see the Neon invoice from here (Neon is not on the Vercel bill;
the store lookup returns "integration resource not found", so it is billed
by Neon directly). Please confirm the plan and last month's compute hours.
The mechanism above holds whatever the number is: compute hours ≈ 24 × 30
today, and should be well under 24 × 30 / 10 after Phase 1.

### What Vercel actually bills (one representative day, 2026-11-30)

| Line | USD per day | Note |
|---|---|---|
| Pro seat | 0.667 | fixed |
| Function Duration | 0.441 | the only variable line that matters |
| Fast Origin Transfer | 0.034 | |
| Fluid Active CPU | 0.029 | |
| Deployment + Function Storage | 0.044 | |
| Blob Data Transfer | 0.014 | was the big one in November; now solved |
| Function Invocations | 0.013 | |
| Image Optimization | 0.011 | |
| Total | 1.27 | ≈ $38 per month, of which $20 is the seat |

Function duration is ~2.4 GB-hours a day. Almost all of it is functions
sitting on Neon HTTP round trips (50 to 150 ms each, two to five per
request, about 6,000 requests a day). Taking Neon out of the hot path cuts
this line by most of itself; the cheap requests that remain finish in a
few milliseconds.

### Reliability gaps found in the audit

1. **A Pi cannot start offline.** The kiosk launcher waits until
   `GET /api/display/:id` answers before starting Chromium
   (`wait_for_foyer` in install.sh). After a power cut with the internet
   down, the screen stays black until Foyer is reachable, even though the
   playlist and media are on the device.
2. **No offline navigation fallback.** If Chromium is already running and
   the network drops during a reload, it shows its own "no internet" page.
   `PlayerBoundary` only covers React errors.
3. **Failed media is not skipped.** A broken video or image URL leaves a
   black background behind the text; nothing bans it.
4. **The watchdog checks slide advance, not pixels.** A frozen compositor
   or a video that stopped decoding would pass.
5. **Commands are not idempotent, acknowledged or expiring.** The server
   clears the command when handed out; if the agent dies between receiving
   and executing, the command is lost silently. A command queued on Friday
   runs on Monday if the Pi was off. No ack, so the admin cannot see
   "reboot received at 10:02".
6. **Agent authentication is the display UUID.** Anyone with the kiosk URL
   can post vitals, pull commands, and upload screenshots for that screen.
   Acceptable for a lobby TV today; not for "production-grade".
7. **Two devices share one display row.** Lobby's two players overwrite
   each other's heartbeat, viewport and current slide. The dashboard shows
   whichever beat last.
8. **No rate limiting** on any public route. A misbehaving device (or
   anyone) can insert error rows or page-load rows without bound; pruning
   only runs on the cron.
9. **Dashboard polling is expensive**: 15 queries every 15 s, including
   the full 183 KB snapshot JSON every 20 s for the publish bar.
10. **Deploys still go straight from `main`**: the Vercel production
    branch has not been switched to `release`, so the CI gate protects
    nothing yet. This is a one-click setting (Vercel → Settings → Git).

## 2. Proposed architecture

Principle: Neon stores what must survive and be audited (content,
schedules, displays, users, snapshots, outage history, audit log). An
ephemeral store holds everything that changes every minute (liveness,
telemetry, command queues, version pointers). The CDN serves what every
device asks for most (the playlist manifest and media). Routine player and
agent traffic never opens a Neon connection.

### Ephemeral store: Upstash Redis

Serverless, HTTP-reachable from Vercel functions, pay per command, no
connection pool. Expected load at today's fleet: about 15,000 commands a
day (450k a month), which is around $1 a month on pay-as-you-go. Available
through the Vercel Marketplace, so it lands as environment variables like
Neon did.

Keys (all namespaced by tenant):

| Key | Type | TTL | Holds |
|---|---|---|---|
| `d:<displayId>:live` | hash | 24 h | lastBeat, slideId, slideSince, viewport, player version, cached manifest version, last sync |
| `d:<displayId>:agent` | hash | 24 h | agent vitals (every field the dashboard shows), lastSeen |
| `d:<displayId>:cmd` | list | per item 1 h | commands `{id, type, issuedAt, expiresAt, by, args}` |
| `d:<displayId>:ack:<cmdId>` | string | 24 h | `{receivedAt, finishedAt, result}` |
| `t:<tenantId>:version` | string | none | current manifest version pointer |
| `t:<tenantId>:boundaries` | zset | none | timestamps at which dated slides enter or leave, from the latest snapshot |
| `rl:<route>:<displayId>` | counter | 1 min | rate limiting |

If Redis is unreachable, routes fall back to today's Neon code paths
behind a flag, so a Redis outage degrades to "what we have now", never to
a dead screen.

### Playlist manifest on the CDN

Today the player asks the function for the playlist and the function asks
Neon five times. Proposed:

1. **Version pointer** in Redis: `snapshotId + '@' + currentBoundary`,
   where `currentBoundary` is the most recent timestamp in the boundaries
   zset that is in the past. Publishing writes the pointer and rebuilds
   the zset from the snapshot's dated slides. A dated slide entering or
   leaving its window changes the pointer with no database involvement.
2. **Manifest URL is immutable**:
   `/api/manifest/<displayId>/<version>.json`, served with
   `Cache-Control: public, max-age=31536000, immutable`. On a CDN miss the
   function builds it from the Neon snapshot (the only Neon read on the
   player path, once per version per region). Every later request is a
   CDN hit, including every one of the 440 daily page reloads.
3. **The heartbeat answers with the pointer** (one Redis read). The player
   fetches the manifest only when the pointer moves. No ETag dance, no
   304 queries, no 15-minute safety poll against the database.
4. **Manifest includes upcoming content**: slides whose window opens in
   the next 7 days, flagged `scheduled`, so the device can cache their
   media before they go live.

Invalidation is by version, not by purging, so there is no race between a
publish and a stale edge. The existing `/api/display/:id` route stays for
one release so old cached pages keep working, then becomes a redirect to
the manifest.

### Heartbeat, telemetry, commands

- `POST /api/display/:id/heartbeat` → one Redis `HSET` with TTL, one
  `GET` of the version pointer, one `LRANGE` for pending commands. Zero
  Neon. Rate limited to 4 per minute per display.
- `POST /api/display/:id/agent` → same shape for vitals; replies with the
  oldest unexpired command. Commands are executed at most once: the agent
  keeps the last 50 executed ids on disk and skips repeats; the server
  skips anything past `expiresAt` (default 10 minutes for reboot/reload,
  1 hour for update). `POST .../ack` records receipt and result; the
  dashboard shows "reboot acknowledged 10:02:14".
- **Authentication**: each display gets a token derived as
  `HMAC(serverSecret, displayId, keyVersion)`; verification needs no
  database. The installer writes it into `/etc/foyer/foyer.env`; the
  browser player gets it from the display URL's query string on the Pi and
  stays unauthenticated on OptiSigns/Fire TV (those devices cannot hold a
  secret, and they are read-only consumers anyway). Rotation = bump
  keyVersion, push an `update` command, accept both versions for a week.
- **Durable trail**: the cron (every 5 min, reading Redis only) writes to
  Neon only on a state change: an outage opens or closes, an alert is
  sent, a command is acked. Vitals are rolled up to Neon once an hour per
  display (one row) so there is a history graph without a write per
  minute. In a quiet day Neon sees a few dozen writes and can suspend
  between them.
- **Errors**: `POST /api/errors` goes through a Redis rate limit (20 per
  display per hour) and keeps writing to Neon, because an error is exactly
  the kind of thing that should survive.

### Admin dashboard

- Live state (online, current slide, vitals, acks) from Redis; history
  (outages, events, graphs) from Neon cached in Redis for 60 s.
- Status poll at 30 s and only while the tab is visible.
- Publish bar compares `sourceHash` (one small query) instead of loading
  the snapshot JSON every 20 s.
- One row per physical device: `devices` table keyed by a device id the
  player generates once and stores (localStorage on OptiSigns/Fire TV,
  `/etc/foyer` on the Pi), linked to a display. Lobby's two boxes stop
  overwriting each other.

## 3. Player and device plan (Phases 2 and 3)

**Offline from cold boot.** A service worker on `/display/*` precaches the
app shell, the current manifest, and every media URL in it (including
`scheduled` ones), under the manifest version. Navigation falls back to
the cached shell; the player boots from the cached manifest and swaps to a
newer one only after all of its media has been cached (atomic update,
last-known-good kept until the swap). The kiosk launcher stops waiting for
the server: it starts Chromium immediately and the page itself waits for
the network. Chromium's profile and cache directories are preserved across
reboots (they are, today, under `~/.config/foyer-chromium`).

**Skip failed media.** `onerror` on a background video or image bans that
URL for the session and the slide renders on its colour layer; the error
is reported once with the URL so the admin can fix the upload.

**Never show a browser error page.** Service-worker navigation fallback
covers network failures; `error.tsx` and `global-error.tsx` on the display
route cover server render failures (they render the parish name on navy,
same as `PlayerBoundary`); the smoke test gains an offline scenario
(network dropped mid-run, page reloaded, slides still play).

**Frozen-content watchdog.** In-page: a render counter must move between
slides and the active video's `currentTime` must advance; failure after
two checks triggers a reload with a report. On the Pi: the agent takes a
low-resolution screenshot every 5 minutes, compares a perceptual hash with
the previous one, and restarts Chromium if the screen is identical for 15
minutes while the manifest has more than one slide. Reported to the
dashboard as "stuck frame recovered".

**Dashboard fields** (agent v2 collects, player reports its own): network
interface, SSID and signal (`iw dev … link`), CPU temperature, storage,
uptime, throttling, agent version, rotation (from `foyer.env`), resolution
(from `wlr-randr`), Tailscale IP, current media, cached manifest version,
last successful sync. Remote screenshot, reload, reboot exist; **software
update** becomes: command carries the target version, the agent downloads
`/pi/release.json` (version, sha256 per file), verifies the hashes, installs
atomically, acks with the version now running. Device-specific config
stays in `/etc/foyer/foyer.env` and a new `/etc/foyer/local.env` that the
updater never touches. **Tailscale** is an installer flag
(`--tailscale <auth-key>`), installing the official package and joining
with `--ssh` so the Pis are reachable without port forwarding.

**Offline notifications** keep the threshold that exists
(`alertOfflineAfterMin`) and add a debounce: a screen must be back for 5
minutes before the recovery email, and a flapping screen gets one summary
email an hour rather than a pair per flap.

## 4. Scheduling and usability (Phase 4)

- **Display groups**: `display_groups` and membership; slides and
  overrides target displays or groups. "Both lobbies" becomes one click.
- **Scheduled overrides with priority**: an `overrides` table (name,
  slide set or collection, targets, start, end, priority, created by). The
  manifest builder applies the highest-priority active override; when it
  expires, the boundary mechanism bumps the version and the default
  playlist is back with no human action. Today's `priority` flag on a
  slide becomes an override of priority 50 so existing takeovers keep
  working.
- **Emergency announcement**: a one-form path (headline, body, duration,
  which screens) that creates a priority-100 override and publishes in the
  same action. **Temporary manual override**: the same with a duration
  picker and a visible countdown on the Displays page.
- **Previews**: FitCanvas already makes the preview faithful; add a
  side-by-side portrait/landscape view in the editor and a "preview on
  this display" link that uses the device's reported viewport.
- Duplication exists; automatic expiry exists for dated slides and via
  `retire_past_slides`; **bulk display assignment** is the missing one
  (multi-select in the grid → assign to displays or groups).

## 5. Migration and risks

| Risk | Mitigation |
|---|---|
| Deployed agents (v1.0.0 on Meaney Hall) talk to the old route with no token | The old route stays for 30 days, forwards into Redis, and queues an `update` command on first contact. v2 agents are pulled by the existing update path. Nothing on a Pi changes by hand. |
| OptiSigns and Fire TV players cannot hold a secret | Read-only player routes stay unauthenticated but rate limited; the display UUID remains the only thing they know. |
| Display ids and URLs | Unchanged. Every existing kiosk URL keeps working. |
| Redis outage | Feature flag `LIVE_STORE=redis|neon`; routes fall back to today's Neon path when Redis errors. Smoke test runs both modes. |
| Stale manifest at the edge | Versioned immutable URLs; a stale pointer is impossible because the pointer is not cached. Worst case is the heartbeat interval (60 s) between publish and pickup, same as today. |
| Neon autosuspend cold start | First admin request after idle waits ~0.5 s. The player never waits on Neon. Set autosuspend to 5 minutes once the hot path is off Neon. |
| Dual device rows | A migration creates one device row per existing display from the last heartbeat; dashboard shows "1 device" until the second one reports. |
| Service worker caching a bad build | SW version is tied to the deploy id; the smoke test exercises install, offline reload, and update; `PlayerBoundary` reload logic unregisters the SW after three crashes in ten minutes. |
| Schema changes | Additive only (new tables and nullable columns), applied before the deploy as today. No existing column changes meaning. |

## 6. Implementation plan

Each step is a PR that passes `pnpm verify` and the smoke test, ships
behind a flag where it touches the player, and is verified on the Meaney
Hall Pi before the Lobby.

**Phase 1, infrastructure (first).**
1. Upstash via Vercel Marketplace; `lib/live.ts` with a Redis client and
   the Neon fallback; rate limiting helper. (small)
2. Heartbeat and agent routes write to Redis; dashboard reads live state
   from Redis. Neon writes only on change. Cron reads Redis. (medium)
3. Version pointer and boundaries on publish; manifest route with
   immutable caching; player switches to pointer + manifest, old route
   redirects. (medium)
4. Command queue with ids, expiry, acks; agent v2 (token, ack, executed-id
   log); old route shim. Installer writes the token. (medium)
5. Devices table and per-device rows. (small)
6. Switch the Vercel production branch to `release` (you).

Expected outcome: Neon idle except for admin use and a handful of writes
a day; Vercel function duration down by most of its $0.44 a day; the
dashboard faster.

**Phase 2, player.** Service worker with versioned precache and offline
shell; atomic manifest swap with last-known-good; media failure banning;
`error.tsx`/`global-error.tsx`; in-page and screenshot watchdogs; kiosk
launcher starts Chromium without waiting. Smoke test gains offline and
media-failure scenarios.

**Phase 3, devices.** Agent v2 vitals set; release manifest with hashes
and verified updates; `local.env`; Tailscale flag; debounced alerts;
dashboard card redesign for the new fields.

**Phase 4, scheduling.** Groups, overrides with priority and automatic
expiry, emergency and temporary overrides, editor preview improvements,
bulk assignment.

**Not proposed**: moving off Vercel or Neon, rewriting the player in
another framework, or changing the admin's look. Cost and uptime first.

## 7. Questions before Phase 1 starts

1. Neon: which plan, and what did last month's compute hours come to?
2. Upstash through the Vercel Marketplace is the simplest install. OK?
3. The Lobby's second device (the Fire TV stick): is it staying, or is it
   being replaced by a Pi? It affects whether per-device rows matter now.
4. Tailscale: do you already have a tailnet, and should the Pis join it?
5. The `release` production-branch switch in Vercel: shall I assume you
   will do it before Phase 1 ships?
