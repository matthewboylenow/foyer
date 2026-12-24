# Foyer as a Raspberry Pi signage platform: audit and plan

Revision 2, 2026-12-03. Revision 1 was approved in principle on
2026-12-03 with the adjustments now folded in below. Meaney Hall (Pi 4,
Raspberry Pi OS 64-bit, Chromium on labwc/Wayland, rotation 270°, gigabit
Ethernet) is the pilot: every change ships there first and to the other
displays only after it has run there.

Target fleet: four Raspberry Pi players, Church Left, Church Right, Burke
Hall and Meaney Hall. The OptiSigns box and Fire TV stick in the Lobby are
being retired; until they are, they keep working unchanged. Church Left
normally shows the parish's separate Prayer Wall web app and must return
to it on its own after any scheduled event.

Non-goals: moving off Vercel or Neon, a new admin UI, a player rewrite,
new paid infrastructure beyond Upstash Redis (expected to fit its free
tier). Display ids, kiosk URLs, content and the admin stay as they are.

## 1. Where we are (audit, 2026-12-03, commit 05b1d26)

### Components

| Piece | Today |
|---|---|
| Admin | Next.js 15 on Vercel Pro, Auth.js sessions, Drizzle ORM. |
| Database | Neon Postgres, Launch plan, 13 MB: one tenant, 2 displays, 76 slides (18 active), 20 playlist snapshots. Neon HTTP driver: one round trip per query, no connection reuse. |
| Player | `/display/<id>`, a React page in the TV's browser. Heartbeats once a minute, caches the playlist in localStorage, reloads on a watchdog and at 3 AM. |
| Devices | Lobby: OptiSigns box + Fire TV stick on one display id, each reloading the page every 6 to 7 minutes. Meaney Hall: Pi 4 with the agent (v1.0.0). |
| Pi agent | Bash on a systemd timer, every 60 s: posts vitals, receives at most one command (reboot, reload, screenshot, update), runs it. Authenticated by nothing but the display UUID. |
| Media | Fixed media in `public/media` on the Vercel CDN; uploads in Vercel Blob. |
| Alerts | Vercel cron every 5 minutes; emails after the configured threshold. |
| Release | CI gate (`main` → `release`) exists; Vercel still deploys from `main`. |

### Every routine database touch, per day, today's fleet

| Path | Cadence | Neon queries per call | Per day |
|---|---|---|---|
| `POST /api/display/:id/heartbeat` | 1/min by day, 1/10 min at night, per player (3) | 2 to 3 | ~3,200 calls, ~8,000 queries |
| `POST /api/display/:id/agent` | 1/min, always, per Pi (1) | 2 | 1,440 calls, 2,880 queries |
| `GET /api/display/:id` (full) | every fresh page load | 5 + 1 insert | ~440 calls, ~2,600 queries |
| `GET /api/display/:id` (safety poll, 304) | every 15 min per player | 1 | ~290 |
| `/display/:id` page render | every fresh page load | 1 (theme settings) | ~440 |
| `GET /api/cron/display-check` | every 5 min, skipped overnight | 8 to 10 | ~200 calls, ~1,800 queries |
| `GET /api/displays/status` (admin) | every 15 s while open | ~15 | ~3,600 per hour open |
| `GET /api/publish/status` (admin) | every 20 s while open | 2 (incl. the 183 KB snapshot) | ~360 per hour open |

About 16,000 to 18,000 Neon queries a day with nobody in the admin: one
every five seconds, around the clock. The Pi agent alone guarantees a
query every 60 seconds at 3 AM, which is why the quiet-hours work in
November no longer lets Neon sleep.

### Cost, measured

**Neon (Launch, $19/month, 300 CU-hours included).** November: ~187
CU-hours. At the 0.25 CU minimum that is ~748 *elapsed* hours, i.e. the
endpoint was awake essentially all month (720 h). So today Neon costs the
base fee only, with no overage, but it is burning two thirds of the
allowance to idle. Adding two more Pis and the admin in December would not
breach 300 CU-hours; what Phase 1 buys on Neon is headroom and the end of
"a query a minute forever", not a smaller invoice. Target after Phase 1:
under 30 CU-hours a month (the endpoint awake only for admin sessions and
a few writes a day).

**Vercel, one representative day (2026-11-30): $1.27.** Pro seat $0.67.
Function Duration $0.44 (≈ $13/month) is the only variable line that
matters: ~2.4 GB-hours a day of functions waiting on Neon round trips (50
to 150 ms each, two to five per request, ~6,000 requests a day). Blob
transfer, November's problem, is now $0.014 a day. Everything else is
pennies. Expected after Phase 1: Function Duration under $0.10 a day.

**Upstash Redis (new).** Each player heartbeat and each agent check-in is
one scripted command (`EVAL`: read the hash, write it, take the flag or
command, read the version cache, all server-side), plus a display-row
cache read on a cold function instance. Four Pis, 24/7, with quiet-hour
heartbeats: ≈ 1,060 beats + 1,440 check-ins a day per Pi ≈ 10,000
commands a day for the fleet; cron reading four hashes every five
minutes ≈ 1,500; admin open two hours a day ≈ 2,000. Total ≈ 13,500 a
day ≈ 400,000 a month. The Marketplace free tier is 500,000 commands a
month, so the fleet fits, but with little margin once the dashboard is
open more or a fifth screen arrives. Recommendation: start on the free
tier with the budget alert on, and move to pay-as-you-go ($0.20 per
100,000 commands, so ≈ $1 to $3 a month) the first month it trips,
because the alternative when the quota is exhausted is the Neon fallback
carrying the full load for the rest of the day.

### Reliability gaps found

1. A Pi cannot start offline: the kiosk launcher waits for
   `GET /api/display/:id` before opening Chromium.
2. No offline navigation fallback: Chromium's own "no internet" page can
   reach the congregation. `PlayerBoundary` only catches React errors.
3. Failed media is not skipped; a broken video leaves a black background.
4. The watchdog checks slide advance, not pixels.
5. Commands are not idempotent, acknowledged, stateful or expiring. A
   command handed out and lost mid-execution vanishes; one queued Friday
   runs Monday.
6. Agent authentication is the display UUID. Anyone with the kiosk URL
   can post vitals, pull commands and upload screenshots.
7. Two devices share one display row and overwrite each other.
8. No rate limiting on any public route.
9. Dashboard polling costs 15 queries every 15 s plus the full snapshot
   JSON every 20 s.
10. Deploys still come from `main`; the CI gate protects nothing yet.
11. Device settings (rotation, hostname) are preserved by the current
    updater only by accident (the installer rewrites `foyer.env` from its
    arguments; an `update` command re-runs it with the old arguments).
12. Wi-Fi at Meaney Hall measured 63% packet loss; Ethernet is required
    where available and the dashboard must make the link type visible.

## 2. Target architecture

**Multi-tenant from the foundation.** Foyer may later be offered to other
parishes through Adventii Media; Saint Helen is the first production
tenant. No billing, registration or plan logic is built now, but every
layer below is tenant-scoped so none of it needs a rewrite later:
Postgres rows carry `tenant_id` and every admin route checks ownership;
live-store keys are `t:<tenantId>:…`; caches are per tenant; media paths
and device credentials include the tenant; cron jobs iterate tenants;
alert settings, quiet hours and time zone, branding and URLs come from
tenant settings rather than constants (the remaining constant, the quiet-
hours time zone, moves to settings in PR 3).

**Neon** holds what must survive and be audited: tenants, users, displays,
devices, slides, collections, snapshots, overrides, schedules, media
metadata (now with sha256 and size), outage history, command audit, audit
log, daily health summaries.

**Upstash Redis** holds what changes every minute: liveness, telemetry,
hourly rollups, command queues and states, enrollment codes, rate-limit
counters, the version pointer and the built manifests.

**The CDN** serves what every device asks for most: immutable versioned
manifests and media.

**The Pi** holds a verified local copy of its manifest and media so it
plays through outages and from a cold boot.

Routine player and agent traffic never opens a Neon connection. Neon is
touched by: admin actions, publishes, a few state-change writes a day from
the cron, and one daily rollup per device.

### 2.1 Live store (`lib/live`)

A small interface (`get/set/hset/hgetall/lpush/lrange/eval/expire`) with
three implementations: `UpstashStore` (production), `MemoryStore` (tests,
local dev), and `NeonFallbackStore` (degraded mode). The fallback is
wrapped in a **circuit breaker**: after 3 consecutive Redis failures the
breaker opens for 30 s (then 60, 120, up to 10 min, exponential), during
which routes use Neon with a **per-route write budget** (heartbeat and
agent writes coalesced to one per display per 5 minutes, telemetry
dropped, commands still delivered). Half-open probes reclose it. Breaker
state lives in the function instance; the dashboard shows "live store:
degraded" when any request reports it.

Keys (all prefixed by tenant):

| Key | Type | TTL | Holds |
|---|---|---|---|
| `dev:<deviceId>:live` | hash | 24 h | lastBeat, slideId, slideSince, viewport, activeVersion, cachedVersion, lastSyncAt, playerVersion |
| `dev:<deviceId>:agent` | hash | 24 h | vitals: link type, SSID, signal, ip, tailscaleIp, cpuTemp, disk, mem, uptime, throttled, agentVersion, rotation, resolution, chromium, mediaStore (files, bytes, verified, downloading, free) |
| `dev:<deviceId>:h:<YYYY-MM-DDTHH>:health` | hash (one per hour) | 48 h | hourly summary of vitals and beat counts |
| `dev:<deviceId>:cmd` | list | items carry `expiresAt` | command ids in order |
| `cmd:<cmdId>` | hash | 24 h after terminal state | type, args, by, issuedAt, expiresAt, state, deliveredAt, receivedAt, finishedAt, result, attempt |
| `t:<tenantId>:pub` | string | none (10 min sentinel before first publish) | `{snapshotId, publishedAt, publishedBy, reason, settingsUpdatedAt, boundaries[]}` |
| `t:<tenantId>:pub:history` | list (10) | 1 year | previous pointers for rollback (consumed by rollback) |
| `manifest:<version>`, `vdoc:<version>` | string | 30 d | built manifest and its version document; global keys, the version hashes tenant-owned ids and the builder checks snapshot.tenantId = display.tenantId |
| `t:<tenantId>:boundaries` | zset | none | schedule boundary timestamps from the latest publish |
| `enroll:<code>` | hash | 15 min | one-time enrollment: displayId, deviceName, createdBy |
| `rl:<route>:<id>` | counter | 60 s | rate limits |

### 2.2 Identities and credentials

**Devices are first-class.** New `devices` table: id, displayId, name,
kind (`pi` | `browser`), hostname, keyVersion, config (rotation, cec,
maintenance, localMedia), createdAt, enrolledBy. Lobby's two boxes become
two device rows on one display (a migration creates one device per
existing display from its last heartbeat; a browser player without a
device id gets a `browser` device created on first contact, keyed by a
UUID it stores in localStorage).

**Two credentials, derived, never stored in the database:**

- **Player key** (low privilege: heartbeat, manifest, error report):
  `base64url(kv || HMAC-SHA256(PLAYER_KEY_SECRET, "player:" + deviceId + ":" + kv))`.
  It travels in the kiosk URL as a path segment the page strips on load
  (`/display/<displayId>/<playerKey>` → history.replaceState to
  `/display/<displayId>`) and is sent as `X-Foyer-Player` on fetches. It
  can only make a device look alive or report an error for itself. On the
  Pi the launcher reads it from `/etc/foyer/player.key`; OptiSigns and Fire
  TV get it in their URL, which is the most those devices can hold.
- **Agent token** (privileged: vitals, commands, acks, screenshots,
  updates): `HMAC-SHA256(AGENT_KEY_SECRET, "agent:" + deviceId + ":" + kv)`,
  stored in `/etc/foyer/agent.token` (root, 0600), sent as
  `Authorization: Bearer`, never in a URL. Verification is a constant-time
  compare against the current and previous keyVersion, so no lookup is
  needed on the hot path.
- **Rotation**: bump `keyVersion` on the device row (admin button), push
  a `rotate` command that delivers the new token over the authenticated
  channel, accept both versions for 7 days.

**Enrollment** replaces pasting a display id into a shell command. The
admin's "Set up a Raspberry Pi" dialog mints a one-time code (Redis, 15
min TTL, single use). The installer runs as
`curl -fsSL https://foyer.sainthelen.org/pi/install.sh | sudo bash -s -- --enroll ABCD-1234`;
it exchanges the code at `POST /api/enroll` for the device id, player key,
agent token and the release signing public key, writes them under
`/etc/foyer` with 0600, and the code is dead. The code in shell history is
harmless after use. Nothing secret appears in the URL, logs, or source.

**Tailscale** is an installer flag `--tailscale`. The auth key is read
from a file or `read -s` on the terminal, never from argv or a URL, and
is not retained. The installer runs
`tailscale up --auth-key=… --advertise-tags=tag:foyer-signage --ssh --accept-dns=false`
and the key you mint in the Tailscale admin should be single-use,
pre-authorized and tagged `tag:foyer-signage`, with an ACL that lets your
admin devices SSH to that tag and lets the tag reach nothing else. The
agent reports the Tailscale IP; Foyer never sees the key.

### 2.3 Commands: a state machine, not a flag

A command is a Redis hash with an explicit state:
`queued → delivered → received → running → done | failed | expired | superseded`.

- The server marks `delivered` when it hands the command to the agent
  (reply includes id, type, args, expiresAt). Anything past `expiresAt`
  (10 min for reload/reboot/screenshot, 60 min for update, 5 min for
  rotate) is marked `expired` and never delivered. A newer command of the
  same type marks the older `superseded`.
- The agent **journals before acting**: it appends
  `{id, state: received}` to `/var/lib/foyer/commands.journal`, posts
  `POST …/ack {id, state: received}`, runs the command, then posts `done`
  or `failed {error}`. The journal is the dedupe set (last 200 ids); a
  redelivered id is acked `done` from the journal without re-running.
- **Failure between recording and executing** is the reboot case: the
  agent cannot ack after `systemctl reboot`. On the next boot the agent
  reads the journal, finds `running` entries, and posts `done` for
  reboot/update if uptime is younger than the entry, else `failed
  {reason: "no ack after restart"}`. The dashboard shows each command's
  timeline (queued 10:01:50 → delivered 10:02:14 → received → done 10:04:02).
- Admin → device commands keep the existing audit log entry; the Redis
  hash is the live state; a daily rollup writes the day's command outcomes
  to `display_events` so history survives.

### 2.4 Versioned, immutable manifests

The manifest is a pure function of a **version document**: `{schema,
snapshotId, displayId, orientation, displayActive, settingsUpdatedAt,
overrides (fingerprint), overrideId (the winner for this display at the
time of hashing), defaultContent, boundary, quiet}` where `boundary` is the
most recent dated-slide boundary in the past (from the snapshot). The
override winner is computed at heartbeat time from the compact schedules
kept in the pointer record, so no boundary bookkeeping decides when an
override is on. `version = sha256(canonical JSON)[0..16]`. Every input that
changes the content is in the hash; nothing else is. Upcoming dated
slides are included in full with their windows (the device decides what to
prefetch), so the manifest does not depend on "today".

`GET /api/manifest/<displayId>/<version>.json` → `Cache-Control: public,
max-age=31536000, immutable`. On a CDN miss: Redis `manifest:<version>`;
on a Redis miss: rebuild from Neon (the only Neon read on the player path,
once per version). Because the URL names the hash of its inputs and the
builder is deterministic, the same URL always returns the same bytes.

**Atomic publication**, in this order: (1) Neon transaction writes the
snapshot; (2) version document and manifest built and `SET manifest:<v>`
in Redis; (3) `SET pointer` last, pushing the old pointer onto
`pointer:history`. A crash before (3) leaves the old pointer valid and the
new manifest harmlessly cached. **Recovery**: the cron verifies that
`manifest:<pointer.version>` exists and that the pointer matches the
latest Neon snapshot; if not, it rebuilds and rewrites both. **Rollback**:
an admin button sets the pointer to a history entry (the manifest is
still cached) and records the rollback in the audit log.

The player heartbeat answers with the current pointer; the player fetches
a manifest only when it moves. `GET /api/display/:id` stays for one
release as a redirect to the current manifest.

### 2.5 Nothing routine wakes Neon

- `/display/:id` page: static shell (no settings query). Theme comes from
  the manifest; the page is cacheable and precached by the service worker.
- Heartbeat, agent check-in, ack, manifest hit: Redis or CDN only.
- Cron: reads Redis; writes Neon only on a state change (outage opened or
  closed, alert sent, rollup due, pointer repair).
- Daily rollup: one `device_health_days` row per device per day (uptime
  %, beats, mean/max temperature, throttled minutes, offline minutes,
  commands). Hourly detail stays in Redis for 48 hours.
- Error reports: rate limited (20 per device per hour) and written to Neon
  because they must survive.

### 2.6 Admin dashboard

Live state from Redis; history from Neon cached 60 s in Redis; status
poll every 30 s and only while the tab is visible; publish bar compares
`sourceHash` (one small query). Each device card shows: online, link type
and signal, IP and Tailscale IP, temperature, storage, uptime, throttling,
agent and player versions, rotation, resolution, current slide and media,
active and cached manifest versions, last sync, command timeline,
maintenance mode, and a **readiness** line for the next scheduled event
(see 3.4).

## 3. Player and device

### 3.1 Media on the Pi: agent-managed store, plus the service worker

Evaluated both. A service worker alone cannot be trusted with large
videos: Chromium evicts the Cache API under storage pressure, a profile
reset loses it, and there is no way to see from the dashboard what is
cached. So, on the Pi, **the agent owns media**:

- The manifest lists every media file with `url, sha256, bytes`. The agent
  downloads what the manifest (current and upcoming) references into
  `/var/lib/foyer/media/<sha256>`, verifies the hash before marking it
  ready, reports progress (`downloading: {file, pct}`), keeps at least
  1 GB or 10 % free (whichever is larger) and refuses downloads that would
  breach it, and removes files no manifest has referenced for 7 days.
- A tiny local file server (`foyer-media.service`, Python's http.server on
  127.0.0.1:8787, read-only, hash-named files) serves them to the page.
  `http://127.0.0.1` is a secure context, so the HTTPS page may load it.
  The player asks `/ready?sha=` and uses the local URL when ready, the CDN
  URL otherwise.
- The **service worker** handles the rest: the app shell for
  `/display/*`, the manifest, fonts, small images; navigation fallback to
  the cached shell so a network failure never shows a browser page.
- **Last-known-good**: the player keeps the previous manifest and swaps to
  a new one only once every media it references is ready (locally on a
  Pi, in the Cache API elsewhere). A manifest whose media never becomes
  ready is reported and the old one keeps playing.
- Cold boot: the kiosk launcher opens Chromium immediately; the shell
  comes from the service worker, the manifest from local storage, media
  from the local store. No network needed to start playing.

On OptiSigns/Fire TV (until retired) the service worker and Cache API are
the only option; they keep today's behaviour with the shell precache
added.

### 3.2 Never a browser error page

Service-worker navigation fallback; `error.tsx` and `global-error.tsx`
on the display route rendering the parish name on navy; `PlayerBoundary`
unregisters the service worker and clears caches after three crashes in
ten minutes so a bad cached build cannot loop; the smoke test gains
offline, media-failure and bad-manifest scenarios. Cursor is hidden by
CSS on the display route only (`cursor: none` on the display layout, as
today, plus `* { cursor: none !important }` scoped to it so iframes and
video controls cannot bring it back).

### 3.3 Watchdogs that understand the content

- In-page: a render tick must advance between slides; the active video's
  `currentTime` must move; two consecutive failures → reload with a
  report. For single-slide or external-URL content the slide-advance check
  is off and only the video and tick checks apply.
- Agent: a 160-px screenshot every 5 minutes, perceptual hash compared to
  the last; "frozen" only when the manifest declares the content dynamic
  (more than one slide, or a video) and the hash is unchanged for 15
  minutes; then restart Chromium and report "stuck frame recovered". For
  static content (one still slide, a mostly static external page) the
  screenshot check is skipped. Reboot is never automatic.

### 3.4 Scheduled events are verifiable

Before an event, the dashboard shows, per targeted device, whether its
manifest for the event's version is cached and every media file is
verified. Readiness is computed from the device's reported
`cachedVersion` and media-store state; a red device names the missing
file. The cron emails the alert list 24 h and 2 h before an event if any
targeted device is not ready.

### 3.5 External URLs and Church Left

A display's **default content** can be a playlist or an external URL (the
Prayer Wall). Overrides can also be URLs. The player renders a URL as a
full-screen iframe inside `FitCanvas` and returns to the default when the
override's window ends, by the same boundary mechanism that expires
dated slides, with no human action. This needs the Prayer Wall to permit
framing by foyer.sainthelen.org (`Content-Security-Policy: frame-ancestors`),
which is in your control. If a site refuses framing, the Pi fallback is
agent-driven navigation through Chromium's remote-debugging port on
localhost (the agent navigates the tab and the watchdog still runs);
that is built only if needed.

### 3.6 Software updates: signed releases

`/pi/release.json` is generated by the server: `{version, files: [{path,
sha256, bytes}], builtAt}` and `release.json.sig`, an Ed25519 signature
made with `RELEASE_SIGNING_KEY` (Vercel env). The public key is handed to
the device at enrollment and pinned in `/etc/foyer/release.pub`. The agent
verifies the signature (OpenSSL 3, present on Pi OS Bookworm and later),
then the hashes of each downloaded file, installs atomically (write to
temp, rename), and acks with the version now running. An `update` command
names the target version so a stale manifest cannot roll a device back.
Hashes delivered alongside the files are not trusted on their own.

**Device settings survive every update.** The installer writes identity
and secrets at enrollment and never again; rotation, hostname, CEC,
network and local overrides live in `/etc/foyer/local.env`, which the
updater does not touch; `foyer.env` (URL, device id) is only rewritten by
a fresh enrollment. The update path re-runs no installer step that reads
arguments. Network configuration is not managed by Foyer at all beyond
reporting it.

### 3.7 HDMI-CEC, optional

`cec: {enabled: false, on: "06:00", off: "23:00"}` per device, off by
default. When enabled, a separate `foyer-cec.timer` runs `cec-client`
with a 10-second timeout and logs the result; it never runs in the kiosk
or agent path, so a TV that ignores CEC (the older Samsung) cannot delay
or disturb playback. The dashboard shows "CEC: last command failed" as
information only.

### 3.8 Maintenance mode, alerts, diagnostics

- **Maintenance mode** per device: alerts suppressed, dashboard shows a
  wrench, optional idle slide instead of the playlist.
- **Debounced offline alerts**: the existing threshold, plus a device must
  be back for 5 minutes before the recovery email, and a flapping device
  gets at most one summary email an hour.
- **Network diagnostics** in the agent: link type and speed, SSID and
  signal, packet loss and latency to the gateway and to Foyer (five
  pings), DNS resolution time; shown on the card and in the daily rollup.
  A Wi-Fi device with loss over 5 % is flagged.
- **Playlist activation confirmation**: each device reports the version it
  is playing; the Publish bar shows "4 of 4 devices on v…" and names
  stragglers.

## 4. Scheduling

- **Display groups** (`display_groups`, membership); slides and overrides
  target displays or groups; bulk assignment from the grid.
- **Overrides** (`overrides`: name, content = slide set | collection |
  URL, targets, window, priority, recurrence, createdBy). The manifest
  builder applies the highest-priority active override per display;
  expiry bumps the version via the boundary mechanism and the default
  content is back automatically. The existing slide `priority` flag maps
  to an override of priority 50 so current takeovers keep working.
- **Recurring schedules**: weekly rules (days, start and end times, until
  date) expanded into boundaries at publish time for the next 90 days.
- **Conflict detection**: two overrides with the same priority whose
  windows overlap on a shared target are refused at save with the names
  shown; different priorities are allowed and the higher wins.
- **Emergency announcement**: one form, priority 100, publishes in the
  same action. **Temporary manual override**: duration picker, countdown
  on the Displays page, one-click "end now" that restores the default.
- Previews: side-by-side portrait and landscape in the editor; "preview
  as this device" uses the device's reported viewport.

## 5. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Deployed v1 agent (Meaney Hall) | Old route accepted for 30 days; its first contact after the deploy queues an `update` that enrols it in place using a code the admin generates for it; after that the old route returns 410. Nothing done by hand on the Pi. |
| Rolling to the other three displays | Nothing reaches them until Meaney Hall has run each PR's change for at least 48 h without a new error report. Devices are enrolled one at a time. |
| Redis outage | Circuit breaker to the Neon fallback with write budgets and backoff; the smoke test runs with the breaker forced open. Degraded mode is visible on the dashboard. |
| Redis and manifest inconsistency | Pointer written last; cron verifies and repairs; rollback keeps history. |
| Stale or wrong manifest at the edge | Version hashes every input; immutable URL; a stale pointer cannot be cached (no-store). |
| Pi disk fills | Free-space floor, cleanup after 7 days unreferenced, refusal and alert rather than a half-written file. |
| Bad cached build loops | `PlayerBoundary` clears the service worker after repeated crashes; service worker version is tied to the deploy. |
| Secrets | Only in Vercel env (`PLAYER_KEY_SECRET`, `AGENT_KEY_SECRET`, `RELEASE_SIGNING_KEY`, Upstash URL/token); device secrets under `/etc/foyer` 0600; enrollment codes single-use; Tailscale keys never stored. |
| Schema | Additive only, applied before deploy; display ids untouched. |
| Church Left framing | Needs `frame-ancestors` on the Prayer Wall; fallback is agent navigation. |
| Christmas | Player-affecting PRs stop landing on the other three displays after 19 December; Meaney Hall continues as pilot. Rollback is one click. |

## 6. Delivery: reviewed PRs, in priority order

Each PR passes `pnpm verify`, is reviewed by an independent pass, ships
to `release` only after the Vercel production branch is `release`
(prerequisite, your side), and runs on Meaney Hall before anything else.

Status (2026-12-24): PR 1 to PR 9 merged and in production; PR 10 (video overrides for the Christmas Memorial Scroll) open.

**Priority 1: deployment safety and agent security**
- PR 1 `live-store`: `vercel.json` disables deployments from `main`
  (only `release` deploys); `lib/live` with Upstash, memory and Neon
  fallback behind a circuit breaker; rate-limit helper; heartbeat and
  agent routes write live state to Redis; cron reads Redis; dashboard
  reads live state from Redis. Unit tests on the memory store, smoke test
  with the breaker open.
- PR 2 `devices-and-credentials`: `devices` table; player key and agent
  token derivation; enrollment code and `/api/enroll`; routes require the
  right credential (old agent route on a 30-day grace); installer rewrite
  (enrollment, `local.env`, `--tailscale` reading the key safely, no
  settings loss on update); agent v2 with journal, acks and the command
  state machine; signed `release.json` and verified updates.

**Priority 2: cost**
- PR 3 `manifests`: publication pointer (one record per tenant in the
  live store, written last by every publish), version document and
  16-hex version hash over every input, immutable manifest route on the
  CDN, `/api/display/<id>` redirects to it, heartbeat answers the version
  from the pointer (no Neon), theme ships inside the manifest so the
  display page needs no database, pointer history and one-click rollback,
  activation line on the publish bar, hourly pointer repair in the cron.
  Daily rollups deferred to PR 7 (nothing durable is written per beat
  today, so there is nothing to roll up yet).

**Priority 3: offline playback and recovery**
- PR 4 `offline-player`: service worker (`/sw.js` per deploy: display
  shell, static files, manifests, media with range answers, fonts) and
  `/display/offline` fallback; last-known-good swap gated on cached media
  with a 90 s deadline, one report and a 10 min retry; image failures ban
  the slide for the session; `error.tsx` on the display route; scoped
  `cursor: none`; watchdog v2 (single-slide content exempt, first miss
  forces the advance, second reloads; video stall check reloads the
  element then the page); PlayerBoundary drops worker and caches after
  three crashes in ten minutes and shows the tenant logo, not a parish
  name; kiosk launcher starts after 20 s offline once a worker exists
  (agent 2.1.0); smoke test gains the missing-image and offline-reload
  scenarios.
- PR 5 `pi-media-store`: `media.sha256` (migration 0017, hashed at
  registration, hourly backfill); manifest media `{url, sha256, bytes,
  ext}` (schema 2); agent 2.2.1 `--sync-media` in a transient unit when the
  check-in's `version` moved, files are missing, or an hour passed (verify by hash, resume partials, 1 GB / 10 % free-space
  guard, 7-day cleanup, `state.json` reported on check-in as
  cachedVersion / mediaReady / mediaTotal / mediaMissing /
  mediaDownloading / mediaFreeMb); `foyer-media-server.py` on
  127.0.0.1:8787 (read-only, ranges, `/ready?sha=`); the player maps CDN
  URLs to local ones when the store has the file; device line shows media
  readiness; frame watchdog (a small screenshot a minute; fifteen identical
  in a row on dynamic content → restart Chromium, once per half hour;
  static content exempt). The media server is in the signed release list
  (`RELEASE_FILES`) and runs as `nobody`; the installer writes a Chromium
  managed policy allowing Foyer's origin to reach 127.0.0.1.

**Priority 4: scheduled events before Christmas**
- PR 6 `overrides`: `overrides` table (kind slides/collection/url,
  targets, priority, window, weekly rule in the tenant's `settings.timezone`,
  manual end), conflict refusal at save, `touchPubOverrides` folding the
  fingerprint (rows + referenced live slides) and the compact schedules
  into the pointer (schema 3; `overrides`, `overrideId` and
  `defaultContent` in the version document; the winner is chosen at
  heartbeat time); builder applies the named override (empty → default
  content) or the display's default web page;
  `external_url` template (iframe in the canvas, reachability fallback);
  Admin → Overrides with the emergency form and "End now"; Displays card
  shows the override in effect and the next scheduled change, and sets a
  default web page; cron pre-event alerts 24 h / 2 h ahead for Pis that
  are offline or missing files. Media hash backfill now bumps the version.
  Display groups and bulk assignment stay in PR 8.

**Priority 5: device management**
- PR 7 `dashboard-v2`: `PATCH /api/devices/<id>` (maintenance, CEC
  schedule) carried to the Pi in the check-in reply and kept in
  `local.env`; agent 2.3.0 reports DNS time and the CEC timer's result;
  `foyer-cec.sh` + timer (in the signed release; `cec-utils` installed);
  maintenance silences a display's alerts; recovery emails wait five
  minutes and skip bounces; a screen flapping three or more times an hour
  gets one summary an hour; hourly health hashes (`healthTick`, Lua on
  Upstash) rolled up daily into `device_health_days` (migration 0019) and
  shown as yesterday's line on the card; command timeline; Wi-Fi loss
  flag. Activation confirmation shipped in PR 3. The optional idle slide
  for maintenance mode is deferred.

**Priority 6: usability**
- PR 10 `video-override`: override kind `video` (one hashed media row →
  a synthetic `video_loop` slide; migration 0021 adds the template value
  and `media.duration_sec`); large multipart uploads hashed in the
  browser; readiness planning (large files wait for the Pi's store or
  stream, never the browser cache); offline expiry back to the last
  default playlist; agent 2.4.0 resumable downloads, 30-day grace,
  download progress, `--import-media`; per-screen override status on the
  Overrides page.
- PR 8 `groups-and-bulk`: `display_groups` (migration 0020) with a
  group map in the publication pointer and the display's group ids in the
  version document (`MANIFEST_SCHEMA` 4), so slide and override targets
  may name a group and membership changes apply within a heartbeat;
  group-aware conflict detection and pre-event alerts; Groups panel on the
  Displays page, group chips on cards, a shared screen picker in the slide
  editor and override form, bulk "Show on…" from the slide grid; editor
  side-by-side preview; "preview at this size" from a display's reported
  viewport.

## 7. Remaining architectural concerns (for your decision)

0. **Pointer writes are not atomic.** `setPubRecord` is read-then-push-
   then-set; two publishes in the same instant (a manual Publish and a
   takeover save) can duplicate a history entry and the later SET wins.
   Publishes are human-paced and the hourly repair fixes a pointer at a
   pruned or foreign snapshot, so this is accepted for now. If it ever
   matters, the fix is a Lua script on Upstash (one round trip) and a
   best-effort note for the Neon fallback.


1. **Player key in the kiosk URL.** It is the only place OptiSigns and
   Fire TV can hold anything. It is low privilege and per device, but a
   photo of the admin's URL field leaks it. Rotation is one click. If you
   would rather those two devices stay unauthenticated until retirement,
   say so and they keep working on the display id alone.
2. **Free-tier Redis has no SLA.** The circuit breaker makes an outage a
   degraded hour, not a dead screen, but if Upstash's free tier is ever
   paused for inactivity or quota, heartbeats fall back to Neon until it
   returns. The pay-as-you-go tier removes that; it is a few dollars.
3. **Prayer Wall framing** must be allowed on that app, or Church Left
   needs the agent-navigation fallback, which is more moving parts.
4. **Chromium's cache eviction** is why media lives in the agent store on
   Pis; on the two legacy devices, a large scheduled video may still be
   re-downloaded after eviction. Acceptable while they are being retired.
5. **Ed25519 verification needs OpenSSL 3** (Pi OS Bookworm and later).
   Meaney Hall qualifies; an older Buster image would not and the installer
   will refuse it.
6. **One Neon endpoint for admin and devices.** Admin cold starts of ~0.5 s
   after idle are the price of letting Neon sleep. If that annoys, a 1-minute
   autosuspend instead of 5 costs a little more and feels the same.
