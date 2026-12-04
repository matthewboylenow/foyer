import { and, count, desc, eq, gt, gte, isNull, lt, lte, min, ne, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { deviceHealthDays, devices, displays, displayEvents, errors, overrides, settings, tenants } from '@/lib/db/schema';
import type { AgentCommand, Display, DisplayEvent, Settings } from '@/lib/db/schema';
import {
  agentStatus,
  formatDuration,
  isQuietHour,
  offlineAfterSec,
  parseEmailList,
  type Outage,
 summariseHealthHours } from '@/lib/monitoring';
import { getResend, resolveFromAddress } from '@/lib/email';
import { live, liveDegraded } from '@/lib/live';
import {
  cached,
  clearOfflineFlag,
  getDeviceHealthHours,
  getDeviceLiveMany,
  getPlayerLiveMany,
  queueAgentCommand,
  recentPlayerErrorCount,
  requestReload,
  setOfflineFlag,
  uncache,
} from '@/lib/live/state';
import { WRITE_BUDGET_MS } from '@/lib/live/neon-kv';
import { repairPubRecord } from '@/lib/manifest/pointer';
import { expandTargets, groupMapFor } from '@/lib/displays/groups';
import { backfillMediaHashes } from '@/lib/media/hash';

/**
 * Server-side fleet helpers: playlist versioning, outage bookkeeping,
 * command queueing, and downtime alert emails. The pure math lives in
 * lib/monitoring.ts; this file is the only place that touches the DB for
 * monitoring purposes.
 */

// ─── Playlist version ────────────────────────────────────────────────────────

/**
 * A cheap fingerprint of "what this display should be playing right now."
 * One SQL statement, no media resolution. It changes whenever:
 *   - any currently-eligible slide is created/updated/deleted/toggled,
 *   - a dated slide enters or leaves its window (the WHERE is time-based),
 *   - the display's orientation or active flag changes,
 *   - tenant settings change (logo, palette, fonts).
 * The player compares it on every heartbeat and refetches the full
 * playlist only when it differs, so the expensive query runs on change
 * instead of every 30 seconds.
 *
 * Targeting (`targetDisplays`) and per-orientation availability are not
 * part of the hash — a slide edit still bumps `updated_at`, so the only
 * cost is an occasional refetch that yields an identical playlist.
 */
// ─── Display row cache ───────────────────────────────────────────────────────

/** Columns the public player and agent routes need from the display row. */
export type DisplayCore = Pick<Display, 'id' | 'tenantId' | 'name' | 'active' | 'orientation' | 'hardware' | 'offlineSince' | 'defaultContent'>;

const DISPLAY_CACHE_SEC = 10 * 60;
/** The per-instance memory copy is short: an admin change (orientation,
 *  default content) must not leave two instances answering differently. */
const DISPLAY_MEMORY_SEC = 60;

/**
 * The display row, cached for ten minutes in this instance's memory and in
 * the live store, so the heartbeat and agent routes answer "is this a
 * real display, which tenant, what hardware" with no Neon read and, on a
 * warm instance, no store read either. Only slow-changing fields are
 * carried; liveness and the open-outage flag are read from the store
 * every time, never from here. Admin edits and the agent's first contact
 * invalidate the store copy; the in-memory copy ages out within ten
 * minutes on its own (a stale `active` or `orientation` for that long is
 * harmless: both only affect what the playlist route serves next).
 * Unknown ids are cached too (for the same ten minutes) so a mistyped
 * kiosk URL cannot hammer Neon.
 */
const memoryDisplays = new Map<string, { at: number; d: DisplayCore | null }>();

export async function getDisplayCached(displayId: string): Promise<DisplayCore | null> {
  if (!/^[0-9a-f-]{36}$/i.test(displayId)) return null;
  const mem = memoryDisplays.get(displayId);
  if (mem && Date.now() - mem.at < DISPLAY_MEMORY_SEC * 1000) return mem.d;
  // The cache key must not depend on the tenant we do not know yet, so
  // display lookups live under a reserved "global" scope.
  const hit = await cached<{ d: DisplayCore | null }>('global', `display:${displayId}`, DISPLAY_CACHE_SEC, async () => {
    const row = await db.query.displays.findFirst({
      where: eq(displays.id, displayId),
      columns: { id: true, tenantId: true, name: true, active: true, orientation: true, hardware: true, defaultContent: true },
    });
    return { d: row ? { ...row, defaultContent: row.defaultContent ?? null, offlineSince: null } : null };
  });
  memoryDisplays.set(displayId, { at: Date.now(), d: hit.d });
  return hit.d;
}

export async function invalidateDisplayCache(displayId: string): Promise<void> {
  memoryDisplays.delete(displayId);
  await uncache('global', `display:${displayId}`);
}

// ─── Outage bookkeeping ──────────────────────────────────────────────────────

/**
 * Called from anywhere that has a fresh display row (status endpoint, cron).
 * If the player has been silent past OFFLINE_AFTER_SEC and there's no open
 * outage, open one. Idempotent. Returns the display with `offlineSince`
 * reflecting the new state.
 */
export async function noteOfflineIfSilent(display: Display, lastBeat: Date | null, now = new Date()): Promise<Display> {
  if (display.offlineSince) return display;
  if (!display.active) return display;
  // Only the live store's beat counts. No beat in the store means either
  // the display has never checked in ("not set up yet") or the store was
  // just wiped, and in both cases the next minute's beat settles it; the
  // stale Neon copy must not open an outage on its own.
  if (!lastBeat) return display;
  const lastMs = lastBeat.getTime();
  // In degraded mode beats land in Neon at most every WRITE_BUDGET_MS, so
  // the threshold stretches by that much.
  const grace = liveDegraded() ? WRITE_BUDGET_MS / 1000 : 0;
  if ((now.getTime() - lastMs) / 1000 <= offlineAfterSec(now) + grace) return display;

  const since = new Date(lastMs);
  // Guard against a concurrent writer (cron + status request at once):
  // only claim the outage if offline_since is still null. The last beat
  // is persisted here, the one durable "last seen" Neon keeps.
  const [updated] = await db
    .update(displays)
    .set({ offlineSince: since, lastHeartbeatAt: since })
    .where(and(eq(displays.id, display.id), isNull(displays.offlineSince)))
    .returning();
  if (!updated) return display;

  await db.insert(displayEvents).values({
    tenantId: display.tenantId,
    displayId: display.id,
    kind: 'offline',
    at: since,
  });
  const scope = { tenantId: display.tenantId, id: display.id };
  await Promise.all([setOfflineFlag(scope, since), invalidateDisplayCache(display.id), uncache('global', 'displays:active')]);
  return updated;
}

/**
 * Called from the heartbeat route when a display with an open outage
 * checks in. Closes the outage and, if a "down" alert had gone out, sends
 * the matching "back" email. Fire-and-forget safe.
 */
export async function resolveOutage(display: DisplayCore, now = new Date()): Promise<void> {
  if (!display.offlineSince) return;
  const scope = { tenantId: display.tenantId, id: display.id };
  await Promise.all([clearOfflineFlag(scope), invalidateDisplayCache(display.id), uncache('global', 'displays:active')]);

  const [open] = await db
    .select()
    .from(displayEvents)
    .where(
      and(
        eq(displayEvents.displayId, display.id),
        eq(displayEvents.kind, 'offline'),
        isNull(displayEvents.resolvedAt),
      ),
    )
    .orderBy(desc(displayEvents.at))
    .limit(1);

  await db
    .update(displays)
    .set({ offlineSince: null })
    .where(eq(displays.id, display.id));

  if (open) {
    await db
      .update(displayEvents)
      .set({ resolvedAt: now })
      .where(eq(displayEvents.id, open.id));
    if (open.alertedAt) {
      // The recovery email waits until the screen has stayed back for five
      // minutes (sendPendingRecoveries, from the cron); a bounce cancels it.
      const downFor = (now.getTime() - new Date(open.at).getTime()) / 1000;
      // 24 h TTL: a screen that comes back during quiet hours (23–06) is
      // still reported in the morning; the settle check uses backAt.
      await live().set(`t:${display.tenantId}:d:${display.id}:pendingup`, JSON.stringify({ backAt: now.getTime(), downForSec: Math.round(downFor) }), 24 * 3600).catch(() => {});
    }
    await live().incr(`t:${display.tenantId}:d:${display.id}:flaps:${now.toISOString().slice(0, 13)}`, 2 * 3600).catch(() => {});
  }
}

const RECOVERY_SETTLE_MS = 5 * 60_000;
const FLAPS_PER_HOUR = 3;

/** Has this screen gone down at least FLAPS_PER_HOUR times this hour? */
async function flapping(display: Pick<Display, 'id' | 'tenantId'>, now: Date): Promise<boolean> {
  const n = Number((await live().get(`t:${display.tenantId}:d:${display.id}:flaps:${now.toISOString().slice(0, 13)}`)) ?? 0);
  return n >= FLAPS_PER_HOUR;
}

/** One email per screen per hour while it keeps bouncing. */
async function sendFlapSummary(display: Display, now: Date): Promise<boolean> {
  const hour = now.toISOString().slice(0, 13);
  if ((await live().incr(`t:${display.tenantId}:d:${display.id}:flapmail:${hour}`, 2 * 3600)) !== 1) return false;
  const n = Number((await live().get(`t:${display.tenantId}:d:${display.id}:flaps:${hour}`)) ?? 0);
  const { settings: s, name } = await tenantContext(display.tenantId);
  const to = parseEmailList(s?.alertEmails);
  if (to.length === 0) return false;
  await getResend().emails.send({
    from: resolveFromAddress(s),
    to,
    subject: `Screen unstable: ${display.name}`,
    text: [
      `The "${display.name}" screen has gone offline and come back ${n} times in the last hour.`,
      'That usually means a loose power or network connection, or Wi-Fi at the edge of its range.',
      `${process.env.NEXT_PUBLIC_APP_URL ?? process.env.AUTH_URL ?? ''}/admin/displays`,
      '',
      `You will get at most one of these an hour. — ${name}`,
    ].join('\n'),
  });
  return true;
}

/** Send the queued "back online" emails for screens that have stayed back
 *  five minutes; drop the ones that went down again. `down` says, from the
 *  live beats just read (not the cached Neon snapshot, which can be minutes
 *  stale), whether each display is silent right now. A screen that keeps
 *  bouncing gets the hourly flap summary instead of a recovery email, so
 *  its "down" email is never left dangling. */
export async function sendPendingRecoveries(now: Date, all: Display[], down: boolean[], maintenanceDisplays: Set<string> = new Set()): Promise<number> {
  let sent = 0;
  for (const [i, d] of all.entries()) {
    const key = `t:${d.tenantId}:d:${d.id}:pendingup`;
    const raw = await live().get(key);
    if (!raw) continue;
    let pending: { backAt: number; downForSec: number };
    try {
      pending = JSON.parse(raw) as { backAt: number; downForSec: number };
    } catch {
      await live().del(key);
      continue;
    }
    if (down[i]) {
      await live().del(key); // bounced: no recovery email for that one
      continue;
    }
    if (now.getTime() - pending.backAt < RECOVERY_SETTLE_MS) continue;
    await live().del(key);
    if (maintenanceDisplays.has(d.id)) continue;
    try {
      if (await flapping(d, now)) {
        if (await sendFlapSummary(d, now)) sent++;
        continue;
      }
      await sendDisplayAlert(d, 'up', { downForSec: pending.downForSec });
      sent++;
    } catch (err) {
      console.error('[fleet] recovery email failed', err);
    }
  }
  return sent;
}

/** Outages overlapping the last `windowMs` (plus any still open). */
export async function getOutages(displayId: string, windowMs: number, now = Date.now()): Promise<Outage[]> {
  const from = new Date(now - windowMs);
  const rows = await db
    .select()
    .from(displayEvents)
    .where(
      and(
        eq(displayEvents.displayId, displayId),
        eq(displayEvents.kind, 'offline'),
        or(isNull(displayEvents.resolvedAt), gte(displayEvents.resolvedAt, from)),
      ),
    )
    .orderBy(desc(displayEvents.at))
    .limit(500);
  return rows.map((r) => ({ start: new Date(r.at), end: r.resolvedAt ? new Date(r.resolvedAt) : null }));
}

export async function getRecentEvents(displayId: string, limit = 12): Promise<DisplayEvent[]> {
  return db
    .select()
    .from(displayEvents)
    .where(and(eq(displayEvents.displayId, displayId), ne(displayEvents.kind, 'load')))
    .orderBy(desc(displayEvents.at))
    .limit(limit);
}

// ─── Page loads ──────────────────────────────────────────────────────────────
// Counted in the live store now (lib/live/state.ts countPageLoad). The old
// display_events rows of kind 'load' are swept by the cron until gone.

export const LOAD_EVENT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface PlayerErrorStats {
  /** Error reports from this display's player in the window. */
  count: number;
  lastAt: Date | null;
  lastMessage: string | null;
}

/**
 * What the player on a display has reported (window errors, slide crashes,
 * watchdog reloads) recently. A screen can heartbeat happily while showing
 * an error page, so this is the honest "is it working" signal.
 */
export async function getPlayerErrorStats(displayId: string, windowMs: number, now = Date.now()): Promise<PlayerErrorStats> {
  const from = new Date(now - windowMs);
  const [agg] = await db
    .select({ n: count() })
    .from(errors)
    .where(and(eq(errors.displayId, displayId), gte(errors.createdAt, from)));
  const [last] = await db
    .select({ at: errors.createdAt, message: errors.message })
    .from(errors)
    .where(and(eq(errors.displayId, displayId), gte(errors.createdAt, from)))
    .orderBy(desc(errors.createdAt))
    .limit(1);
  return {
    count: Number(agg?.n ?? 0),
    lastAt: last?.at ? new Date(last.at) : null,
    lastMessage: last?.message ? last.message.slice(0, 200) : null,
  };
}

/** Error reports older than this are dropped by the cron. */
export const ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export async function pruneOldErrors(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - ERROR_RETENTION_MS);
  const rows = await db.delete(errors).where(lt(errors.createdAt, cutoff)).returning({ id: errors.id });
  return rows.length;
}

/** A burst of player errors this big inside ERROR_BURST_WINDOW_MS gets an email. */
export const ERROR_BURST_COUNT = 3;
export const ERROR_BURST_WINDOW_MS = 15 * 60 * 1000;
/** At most one error email per display per hour. */
const ERROR_ALERT_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * A screen can heartbeat happily while showing an error page, so outage
 * alerts alone are not enough. When a display's player has reported
 * ERROR_BURST_COUNT or more errors in the last ERROR_BURST_WINDOW_MS, send
 * the tenant's alert emails one message (then stay quiet for an hour).
 */
export async function alertOnPlayerErrors(all: Display[], now = new Date()): Promise<number> {
  let sent = 0;
  for (const d of all) {
    // Cheap check first (live-store counters); Neon only for a real burst.
    const liveCount = await recentPlayerErrorCount({ tenantId: d.tenantId, id: d.id }, now);
    if (liveCount < ERROR_BURST_COUNT) continue;
    const stats = await getPlayerErrorStats(d.id, ERROR_BURST_WINDOW_MS, now.getTime());
    if (stats.count < ERROR_BURST_COUNT) continue;
    const [recent] = await db
      .select({ at: displayEvents.at })
      .from(displayEvents)
      .where(and(eq(displayEvents.displayId, d.id), eq(displayEvents.kind, 'error_alert'), gte(displayEvents.at, new Date(now.getTime() - ERROR_ALERT_COOLDOWN_MS))))
      .limit(1);
    if (recent) continue;
    const ok = await sendDisplayAlert(d, 'errors', { errorCount: stats.count, lastMessage: stats.lastMessage ?? undefined });
    if (!ok) continue;
    await db.insert(displayEvents).values({
      tenantId: d.tenantId,
      displayId: d.id,
      kind: 'error_alert',
      at: now,
      meta: { count: stats.count, lastMessage: stats.lastMessage },
    });
    sent++;
  }
  return sent;
}

export async function pruneLoadEvents(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - LOAD_EVENT_RETENTION_MS);
  const rows = await db
    .delete(displayEvents)
    .where(and(eq(displayEvents.kind, 'load'), lt(displayEvents.at, cutoff)))
    .returning({ id: displayEvents.id });
  return rows.length;
}

// ─── Commands ────────────────────────────────────────────────────────────────

export const AGENT_COMMANDS: AgentCommand[] = ['reboot', 'reload', 'screenshot', 'update', 'rotate', 'enroll'];

export function isAgentCommand(value: unknown): value is AgentCommand {
  return typeof value === 'string' && (AGENT_COMMANDS as string[]).includes(value);
}

/**
 * Queue a command. On a Pi the agent carries it out on its next check-in.
 * 'reload' on non-Pi hardware (OptiSigns, a laptop) sets reloadRequestedAt
 * instead, which the browser player honors on its next heartbeat — so
 * "Reload player" works everywhere, and a Pi doesn't reload twice.
 */
export async function queueCommand(
  display: Display,
  command: AgentCommand,
  by: string | null,
  now = new Date(),
): Promise<void> {
  const scope = { tenantId: display.tenantId, id: display.id };
  const isPi = display.hardware === 'pi';
  if (!isPi && command === 'reload') await requestReload(scope);
  else await queueAgentCommand(scope, command, by, now);
  await db.insert(displayEvents).values({
    tenantId: display.tenantId,
    displayId: display.id,
    kind: 'command',
    at: now,
    meta: { command, by },
  });
}

// ─── Alerts ──────────────────────────────────────────────────────────────────

async function tenantContext(tenantId: string): Promise<{ settings: Settings | undefined; name: string }> {
  const [s, t] = await Promise.all([
    db.query.settings.findFirst({ where: eq(settings.tenantId, tenantId) }),
    db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }),
  ]);
  return { settings: s, name: t?.name ?? 'Foyer' };
}

export async function sendDisplayAlert(
  display: Display,
  kind: 'down' | 'up' | 'errors',
  info: { downForSec?: number; since?: Date; errorCount?: number; lastMessage?: string } = {},
): Promise<boolean> {
  const { settings: s, name } = await tenantContext(display.tenantId);
  const to = parseEmailList(s?.alertEmails);
  if (to.length === 0) return false;

  const where = display.location ? ` (${display.location})` : '';
  const adminUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? process.env.AUTH_URL ?? ''}/admin/displays`;
  const subject =
    kind === 'down'
      ? `Screen down: ${display.name}`
      : kind === 'errors'
        ? `Screen showing errors: ${display.name}`
        : `Screen back: ${display.name}`;
  const body =
    kind === 'errors'
      ? [
          `The "${display.name}"${where} screen's player has reported ${info.errorCount ?? 'several'} errors in the last 15 minutes.`,
          'It is online, but it may be showing an error page instead of the slides.',
          info.lastMessage ? `Last error: ${info.lastMessage}` : '',
          '',
          'Check the Displays page (the card shows the errors) or open the display URL in a browser:',
          adminUrl,
          '',
          `If a change was just published, that is the first thing to undo. — ${name}`,
        ]
      : kind === 'down'
      ? [
          `The "${display.name}"${where} screen has stopped checking in.`,
          info.since ? `Last seen ${info.since.toLocaleString('en-US', { timeZone: s?.timezone || 'UTC', timeZoneName: 'short' })}.` : '',
          '',
          'Things to check: is the TV on and set to the right input? Is the Pi or player powered and on the network?',
          'You can reboot it or take a screenshot from the Displays page:',
          adminUrl,
          '',
          `You will get one more email when it comes back. — ${name}`,
        ]
      : [
          `The "${display.name}"${where} screen is back online.`,
          info.downForSec !== undefined ? `It was down for ${formatDuration(info.downForSec)}.` : '',
          '',
          adminUrl,
        ];

  const resend = getResend();
  await resend.emails.send({
    from: resolveFromAddress(s),
    to,
    subject,
    text: body.filter((l) => l !== undefined).join('\n'),
  });
  return true;
}

/**
 * The cron body: for every active display in the system, open outages
 * where needed and send "down" alerts once the tenant's threshold has
 * passed. Returns counts for the cron's JSON response.
 */
export async function runDisplayCheck(now = new Date()): Promise<{ checked: number; newOutages: number; alerted: number; errorAlerts?: number; quiet?: boolean; housekeeping?: boolean }> {
  // Overnight the lobby is dark and the players beat slowly; touching the
  // database every five minutes would only keep it awake.
  // Readiness alerts for coming events run even overnight (a 2 h warning
  // for an 8 AM event lands at 6).
  await preEventAlerts(now).catch((err) => console.error('[fleet] pre-event alerts failed', err));
  if (isQuietHour(now)) return { checked: 0, newOutages: 0, alerted: 0, quiet: true };

  // The active display list is cached in the live store for ten minutes:
  // a quiet five-minute run reads Redis only.
  const all = await cached<Display[]>('global', 'displays:active', 10 * 60, () =>
    db.query.displays.findMany({ where: eq(displays.active, true) }),
  );
  const lives = await getPlayerLiveMany(all.map((d) => ({ tenantId: d.tenantId, id: d.id })));

  let newOutages = 0;
  let alerted = 0;
  const housekeeping = await dailyHousekeeping(now);
  await hourlyPointerCheck(now).catch((err) => console.error('[fleet] pointer check failed', err));
  const errorAlerts = await alertOnPlayerErrors(all, now).catch((err) => {
    console.error('[fleet] error alerts failed', err);
    return 0;
  });

  // Devices in maintenance mode silence their display's alerts (the card
  // shows a wrench instead). Cached ten minutes; the device PATCH route
  // drops the cache, so a change applies on the next run.
  const maintenanceDisplays = new Set(await maintenanceDisplayIds());

  const settingsByTenant = new Map<string, Settings | undefined>();

  for (const [i, d] of all.entries()) {
    const beat = lives[i]?.lastBeat ?? null;
    // Self-heal: an outage is open in Neon but the display is beating
    // (the closing beat lost a race, or the store's flag was wiped).
    if (d.offlineSince && beat && (now.getTime() - beat.getTime()) / 1000 <= offlineAfterSec(now)) {
      await resolveOutage(d, now).catch((err) => console.error('[fleet] reconcile failed', err));
      continue;
    }
    const before = d.offlineSince;
    const after = await noteOfflineIfSilent(d, beat, now);
    if (!before && after.offlineSince) newOutages++;
    if (!after.offlineSince) continue;

    if (!settingsByTenant.has(d.tenantId)) {
      settingsByTenant.set(
        d.tenantId,
        await db.query.settings.findFirst({ where: eq(settings.tenantId, d.tenantId) }),
      );
    }
    const s = settingsByTenant.get(d.tenantId);
    if (parseEmailList(s?.alertEmails).length === 0) continue;
    if (maintenanceDisplays.has(d.id)) continue;

    const thresholdMs = (s?.alertOfflineAfterMin ?? 10) * 60_000;
    if (now.getTime() - new Date(after.offlineSince).getTime() < thresholdMs) continue;

    const [open] = await db
      .select()
      .from(displayEvents)
      .where(
        and(
          eq(displayEvents.displayId, d.id),
          eq(displayEvents.kind, 'offline'),
          isNull(displayEvents.resolvedAt),
        ),
      )
      .orderBy(desc(displayEvents.at))
      .limit(1);
    if (!open || open.alertedAt) continue;

    // Claim the alert before sending so two overlapping cron runs can't
    // both email.
    const [claimed] = await db
      .update(displayEvents)
      .set({ alertedAt: now })
      .where(and(eq(displayEvents.id, open.id), isNull(displayEvents.alertedAt)))
      .returning();
    if (!claimed) continue;

    try {
      if (await flapping(after, now)) {
        // A screen bouncing all hour gets one summary, not an email per bounce.
        if (await sendFlapSummary(after, now)) alerted++;
        continue;
      }
      await sendDisplayAlert(after, 'down', { since: new Date(open.at) });
      alerted++;
    } catch (err) {
      console.error('[fleet] down email failed', err);
      await db.update(displayEvents).set({ alertedAt: null }).where(eq(displayEvents.id, open.id));
    }
  }

  // After the loop, so a screen that went down again since the snapshot
  // was taken is judged by its current beat, not the stale row.
  const down = all.map((_, i) => {
    const beat = lives[i]?.lastBeat ?? null;
    return !beat || (now.getTime() - beat.getTime()) / 1000 > offlineAfterSec(now);
  });
  await sendPendingRecoveries(now, all, down, maintenanceDisplays).catch((err) => console.error('[fleet] recovery emails failed', err));

  // Last, so a slow Blob fetch can never delay an outage alert.
  await hourlyMediaHashes(now).catch((err) => console.error('[fleet] media hash backfill failed', err));
  return { checked: all.length, newOutages, alerted, errorAlerts, housekeeping: housekeeping || undefined };
}

export const MAINTENANCE_CACHE = 'maintenance';

/** Display ids whose device is in maintenance mode (cached ten minutes). */
export async function maintenanceDisplayIds(): Promise<string[]> {
  return cached<string[]>('global', MAINTENANCE_CACHE, 10 * 60, async () =>
    (await db.query.devices.findMany({ where: sql`(${devices.config}->>'maintenance')::boolean = true`, columns: { displayId: true } })).map((d) => d.displayId),
  ).catch(() => []);
}

/**
 * Once an hour: repair each tenant's publication pointer where it is
 * provably wrong (missing, at a pruned snapshot, settings version behind
 * Neon). Never moves a pointer an admin rolled back on purpose. Two small
 * Neon reads per tenant per hour.
 */
export async function hourlyPointerCheck(now = new Date()): Promise<number> {
  const hour = now.toISOString().slice(0, 13);
  const claimed = await live().incr(`global:pointercheck:${hour}`, 2 * 3600);
  if (claimed !== 1) return 0;
  let repaired = 0;
  const tenantRows = await db.query.tenants.findMany({ columns: { id: true } });
  for (const t of tenantRows) {
    if ((await repairPubRecord(t.id)) !== 'ok') repaired++;
  }
  return repaired;
}

/** Once an hour, hash a few media rows that lack a content hash. */
export async function hourlyMediaHashes(now = new Date()): Promise<number> {
  const hour = now.toISOString().slice(0, 13);
  const claimed = await live().incr(`global:mediahash:${hour}`, 2 * 3600);
  if (claimed !== 1) return 0;
  return backfillMediaHashes(5);
}

/**
 * Once a day, on the first non-quiet cron run after 00:00 UTC: roll
 * yesterday's device health into Neon, prune old error reports and the
 * legacy page-load events, and sweep expired rows out of the degraded-mode
 * key-value table. Guarded by a live-store key so the other 200 runs a day
 * do nothing.
 */
export async function dailyHousekeeping(now = new Date()): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const claimed = await live().incr(`global:housekeeping:${day}`, 2 * 24 * 3600);
  if (claimed !== 1) return false;
  await dailyDeviceRollup(now).catch((err) => console.error('[fleet] device rollup failed', err));
  await pruneOldErrors(now).catch((err) => console.error('[fleet] prune errors failed', err));
  await pruneLegacyLoadEvents(now).catch((err) => console.error('[fleet] prune load events failed', err));
  await db.execute(sql`delete from live_kv where expires_at is not null and expires_at < now()`).catch((err) =>
    console.error('[fleet] live_kv sweep failed', err),
  );
  return true;
}

export async function pruneLegacyLoadEvents(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - LOAD_EVENT_RETENTION_MS);
  const rows = await db
    .delete(displayEvents)
    .where(and(eq(displayEvents.kind, 'load'), lt(displayEvents.at, cutoff)))
    .returning({ id: displayEvents.id });
  return rows.length;
}

// ─── Scheduled events: are the screens ready? ───────────────────────────────

/**
 * Before an override starts (24 h and 2 h ahead), check every Raspberry Pi
 * it targets: online, and every file of the current manifest on disk
 * (the manifest lists upcoming media too, so "nothing missing" means the
 * event's files are there). Email the alert list once per window when a
 * device is not ready. Runs from the cron; one small Neon read per tenant
 * per run, nothing when no override is coming up.
 */
export async function preEventAlerts(now = new Date()): Promise<number> {
  const windows: { label: string; ms: number }[] = [{ label: '24h', ms: 24 * 3600_000 }, { label: '2h', ms: 2 * 3600_000 }];
  // Live-store hint first (set by touchPubOverrides): no override starting
  // within 25 h means no Neon read, so quiet hours stay quiet.
  const hint = await live().get('global:nextOverrideStart');
  if (hint !== null && (hint === '' || Number(hint) > now.getTime() + 25 * 3600_000)) return 0;
  const soon = await db.query.overrides.findMany({
    where: and(eq(overrides.active, true), gte(overrides.startAt, now), lte(overrides.startAt, new Date(now.getTime() + 24 * 3600_000 + 10 * 60_000))),
  });
  // Refresh the hint from the true next start across every tenant (not from
  // the 24 h window above, which would hide anything further out).
  const [{ next }] = await db.select({ next: min(overrides.startAt) }).from(overrides).where(and(eq(overrides.active, true), gt(overrides.startAt, now)));
  await live().set('global:nextOverrideStart', next ? String(new Date(next).getTime()) : '', 7 * 24 * 3600).catch(() => {});
  let sent = 0;
  const groupMaps = new Map<string, ReturnType<typeof groupMapFor>>();
  for (const o of soon) {
    const startsIn = new Date(o.startAt as Date).getTime() - now.getTime();
    const win = windows.find((w) => startsIn <= w.ms && startsIn > w.ms - 10 * 60_000);
    if (!win) continue;
    const claimKey = `t:${o.tenantId}:evalert:${o.id}:${win.label}`;
    if (await live().get(claimKey)) continue;
    // Targets may name groups; null means every display.
    if (!groupMaps.has(o.tenantId)) groupMaps.set(o.tenantId, groupMapFor(o.tenantId));
    const targeted = expandTargets(o.targetDisplays as string[], await groupMaps.get(o.tenantId)!);
    const rows = await db.query.devices.findMany({ where: eq(devices.tenantId, o.tenantId) });
    // Screens in maintenance are expected to be down and are not reported.
    const relevant = rows.filter((dv) => dv.kind === 'pi' && !dv.config?.maintenance && (targeted === null || targeted.has(dv.displayId)));
    if (relevant.length === 0) continue;
    const lives = await getDeviceLiveMany(relevant.map((dv) => ({ tenantId: dv.tenantId, deviceId: dv.id, displayId: dv.displayId })));
    const notReady = relevant.map((dv, i) => {
      const lv = lives[i];
      const online = agentStatus(lv?.lastSeen ?? null, now.getTime()) === 'online';
      const missing = lv?.info.mediaMissing ?? [];
      const reason = !online ? 'offline' : missing.length ? `missing ${missing.length} file${missing.length === 1 ? '' : 's'} (${missing.slice(0, 3).join(', ')})` : null;
      return reason ? `${dv.name}: ${reason}` : null;
    }).filter((x): x is string => x !== null);
    if (notReady.length === 0) continue;
    // Claimed only when there is something to say, so a transient miss
    // does not spend the window.
    if ((await live().incr(claimKey, 48 * 3600)) !== 1) continue;
    const { settings: s, name } = await tenantContext(o.tenantId);
    const to = parseEmailList(s?.alertEmails);
    if (to.length === 0) continue;
    const when = new Date(o.startAt as Date).toLocaleString('en-US', { timeZone: s?.timezone || 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    try {
      await getResend().emails.send({
        from: resolveFromAddress(s),
        to,
        subject: `Not ready for "${o.name}" (${win.label} away)`,
        text: [
          `"${o.name}" starts ${when}. These screens are not ready:`,
          '',
          ...notReady.map((l) => `  - ${l}`),
          '',
          'An offline Pi needs power and network; a Pi missing files is still downloading or cannot reach them.',
          `${process.env.NEXT_PUBLIC_APP_URL ?? process.env.AUTH_URL ?? ''}/admin/displays`,
          '',
          `— ${name}`,
        ].join('\n'),
      });
      sent++;
    } catch (err) {
      console.error('[fleet] pre-event alert failed', err);
    }
  }
  return sent;
}



/** Yesterday's (UTC) health, one Neon row per enrolled device: the only
 *  per-minute telemetry that reaches Neon; the hourly detail lives in the
 *  store. A device enrolled before the day began but silent all day gets a
 *  0 % row (that is the day the admin most wants to see). */
export async function dailyDeviceRollup(now = new Date()): Promise<number> {
  const y = new Date(now.getTime() - 24 * 3600_000);
  const day = y.toISOString().slice(0, 10);
  const dayStart = new Date(`${day}T00:00:00Z`);
  const rows = await db.query.devices.findMany({ columns: { id: true, tenantId: true, displayId: true, enrolledAt: true } });
  let written = 0;
  for (const dv of rows) {
    const hours = await getDeviceHealthHours({ tenantId: dv.tenantId, deviceId: dv.id, displayId: dv.displayId }, day);
    if (hours.every((h) => h === null) && new Date(dv.enrolledAt) >= dayStart) continue;
    const sum = summariseHealthHours(hours);
    await db.insert(deviceHealthDays).values({ tenantId: dv.tenantId, deviceId: dv.id, displayId: dv.displayId, day, ...sum }).onConflictDoNothing();
    written++;
  }
  return written;
}
