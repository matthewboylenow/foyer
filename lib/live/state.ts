import type { HealthHour } from './store';
import { live } from './index';
import type { DisplayViewport } from '@/lib/db/schema';
import type { AgentInfo, AgentCommand } from '@/lib/db/schema';
import { isThrottledNow } from '@/lib/monitoring';

/**
 * Typed access to the live store. Every key is scoped by tenant first
 * (`t:<tenantId>:…`), so one Redis database can serve many parishes with
 * no way for one tenant's keys to collide with or enumerate another's.
 * Display ids are UUIDs, but the tenant prefix is what makes isolation a
 * property of the key layout rather than of id entropy. Per-device keys
 * arrive with the devices table (PR 2) under the same prefix.
 */

const DAY = 24 * 3600;

/** The scope every live key needs: which tenant, which display. */
export interface Scope {
  tenantId: string;
  id: string;
}

const k = {
  live: (s: Scope) => `t:${s.tenantId}:d:${s.id}:live`,
  agent: (s: Scope) => `t:${s.tenantId}:d:${s.id}:agent`,
  reload: (s: Scope) => `t:${s.tenantId}:d:${s.id}:reload`,
  cmd: (s: Scope) => `t:${s.tenantId}:d:${s.id}:cmd`,
  loads: (s: Scope, day: string) => `t:${s.tenantId}:d:${s.id}:loads:${day}`,
  lastLoad: (s: Scope) => `t:${s.tenantId}:d:${s.id}:lastload`,
  errs: (s: Scope, bucket: string) => `t:${s.tenantId}:d:${s.id}:errs:${bucket}`,
  offline: (s: Scope) => `t:${s.tenantId}:d:${s.id}:offline`,
  legacyEnroll: (s: Scope) => `t:${s.tenantId}:d:${s.id}:enroll`,
  cache: (tenantId: string, name: string) => `t:${tenantId}:c:${name}`,
  devAgent: (d: DeviceScope) => `t:${d.tenantId}:dev:${d.deviceId}:agent`,
  devCmdLegacy: (d: DeviceScope) => `t:${d.tenantId}:dev:${d.deviceId}:cmdslot`,
  /** Hourly health detail, `hour` = YYYY-MM-DDTHH (UTC). */
  devHealth: (d: DeviceScope, hour: string) => `t:${d.tenantId}:dev:${d.deviceId}:h:${hour}:health`,
};

/** Scope for per-device keys (enrolled devices). */
export interface DeviceScope {
  tenantId: string;
  deviceId: string;
  displayId: string;
}

export interface PlayerLive {
  lastBeat: Date;
  slideId: string | null;
  slideSince: Date | null;
  viewport: DisplayViewport | null;
  /** Enrolled device that sent the last beat (player key), if any. */
  deviceId: string | null;
  /** Manifest version the player reports it is playing. */
  activeVersion: string | null;
}

function num(v: string | null | undefined): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseLive(h: Record<string, string> | null): PlayerLive | null {
  if (!h) return null;
  const lastBeat = num(h.lastBeat);
  if (lastBeat === null) return null;
  let viewport: DisplayViewport | null = null;
  try {
    viewport = h.viewport ? (JSON.parse(h.viewport) as DisplayViewport) : null;
  } catch {
    viewport = null;
  }
  const since = num(h.slideSince);
  return {
    lastBeat: new Date(lastBeat),
    slideId: h.slideId || null,
    slideSince: since === null ? null : new Date(since),
    viewport,
    deviceId: h.deviceId || null,
    activeVersion: h.activeVersion || null,
  };
}

export interface HeartbeatResult {
  limited: boolean;
  /** State before this beat; null on the first beat the store has seen. */
  prev: PlayerLive | null;
  reload: boolean;
  /** The tenant's publication pointer, raw, read in the same round trip. */
  pubRaw: string | null;
  /** When an outage is open for this display (mirrors displays.offline_since). */
  offlineSince: Date | null;
}

/** Minimum spacing between beats the store will record (the rate limit,
 *  without a separate counter: the hash's own lastBeat is the window). */
export const MIN_BEAT_INTERVAL_MS = 12_000;

/**
 * One heartbeat, one store command: merges liveness, slide and viewport
 * into the display's live hash (slideSince only moves when the slide
 * changed), takes the reload flag, and reads the version cache and the
 * open-outage flag in the same round trip.
 */
export async function heartbeat(
  scope: Scope,
  beat: { slideId: string | null; viewport: DisplayViewport | null; deviceId?: string | null; activeVersion?: string | null },
  now = new Date(),
): Promise<HeartbeatResult> {
  const r = await live().beat({
    liveKey: k.live(scope),
    reloadKey: k.reload(scope),
    getKeys: [`t:${scope.tenantId}:pub`, k.offline(scope)],
    now: now.getTime(),
    slideId: beat.slideId,
    viewport: beat.viewport ? JSON.stringify(beat.viewport) : null,
    deviceId: beat.deviceId ?? null,
    activeVersion: beat.activeVersion ?? null,
    minIntervalMs: MIN_BEAT_INTERVAL_MS,
    ttlSec: DAY,
  });
  const [pubRaw, offline] = r.gets;
  const offlineMs = num(offline);
  return {
    limited: r.limited,
    prev: parseLive(r.prev),
    reload: r.reload,
    pubRaw,
    offlineSince: offlineMs === null ? null : new Date(offlineMs),
  };
}

export async function getPlayerLive(scope: Scope): Promise<PlayerLive | null> {
  return parseLive(await live().hgetall(k.live(scope)));
}

export async function getPlayerLiveMany(scopes: Scope[]): Promise<(PlayerLive | null)[]> {
  const rows = await live().hgetallMany(scopes.map(k.live));
  return rows.map(parseLive);
}

// ─── Agent ───────────────────────────────────────────────────────────────────

export interface AgentLive {
  lastSeen: Date;
  info: AgentInfo;
}

function parseAgent(h: Record<string, string> | null): AgentLive | null {
  if (!h) return null;
  const lastSeen = num(h.lastSeen);
  if (lastSeen === null) return null;
  let info: AgentInfo = {};
  try {
    info = h.info ? (JSON.parse(h.info) as AgentInfo) : {};
  } catch {
    info = {};
  }
  return { lastSeen: new Date(lastSeen), info };
}

export interface CheckinResult {
  limited: boolean;
  /** The store had never seen this agent (first contact, or after a store wipe). */
  first: boolean;
  command: QueuedCommand | null;
}

/** One agent check-in, one store command: vitals in, the queued command out. */
export async function checkin(scope: Scope, info: AgentInfo, now = new Date()): Promise<CheckinResult> {
  const r = await live().checkin({
    agentKey: k.agent(scope),
    cmdKey: k.cmd(scope),
    getKeys: [],
    now: now.getTime(),
    info: JSON.stringify(info),
    minIntervalMs: MIN_BEAT_INTERVAL_MS,
    ttlSec: DAY,
  });
  let command: QueuedCommand | null = null;
  if (r.command) {
    try {
      command = JSON.parse(r.command) as QueuedCommand;
    } catch {
      command = null;
    }
  }
  return { limited: r.limited, first: r.first, command };
}

export async function getAgentLive(scope: Scope): Promise<AgentLive | null> {
  return parseAgent(await live().hgetall(k.agent(scope)));
}

export async function getAgentLiveMany(scopes: Scope[]): Promise<(AgentLive | null)[]> {
  const rows = await live().hgetallMany(scopes.map(k.agent));
  return rows.map(parseAgent);
}

/** Drop every live key for a display (on delete). */
export async function forgetDisplay(scope: Scope): Promise<void> {
  await Promise.all([k.live(scope), k.agent(scope), k.reload(scope), k.cmd(scope), k.offline(scope), k.lastLoad(scope)].map((key) => live().del(key)));
}

// ─── Reload flag and the one-slot command (full state machine: next PR) ─────

const COMMAND_TTL_SEC = 10 * 60;

export async function requestReload(scope: Scope): Promise<void> {
  await live().set(k.reload(scope), '1', 3600);
}

/** Read-and-clear. */
export async function takeReload(scope: Scope): Promise<boolean> {
  return (await live().getdel(k.reload(scope))) !== null;
}

export interface QueuedCommand {
  command: AgentCommand;
  by: string | null;
  at: string;
}

/** One pending command per display; a newer one replaces it. Expires
 *  after ten minutes so a command queued for an unplugged Pi does not
 *  run on it next week. */
export async function queueAgentCommand(scope: Scope, command: AgentCommand, by: string | null, now = new Date()): Promise<void> {
  const q: QueuedCommand = { command, by, at: now.toISOString() };
  await live().set(k.cmd(scope), JSON.stringify(q), COMMAND_TTL_SEC);
}

export async function takeAgentCommand(scope: Scope): Promise<QueuedCommand | null> {
  const v = await live().getdel(k.cmd(scope));
  if (!v) return null;
  try {
    return JSON.parse(v) as QueuedCommand;
  } catch {
    return null;
  }
}

export async function peekAgentCommand(scope: Scope): Promise<QueuedCommand | null> {
  const v = await live().get(k.cmd(scope));
  if (!v) return null;
  try {
    return JSON.parse(v) as QueuedCommand;
  } catch {
    return null;
  }
}

// ─── Page loads ──────────────────────────────────────────────────────────────

function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export async function countPageLoad(scope: Scope, userAgent: string | null, now = new Date()): Promise<void> {
  await live().incr(k.loads(scope, dayKey(now)), 2 * DAY);
  await live().hset(k.lastLoad(scope), { at: String(now.getTime()), ua: (userAgent ?? '').slice(0, 200) }, 2 * DAY);
}

export interface LoadStats {
  /** Page loads today plus yesterday (UTC days), the best cheap stand-in for "last 24 h". */
  day: number;
  lastAt: Date | null;
  lastUserAgent: string | null;
}

export async function getLoads(scope: Scope, now = new Date()): Promise<LoadStats> {
  const yesterday = new Date(now.getTime() - DAY * 1000);
  const [today, prior, last] = await Promise.all([
    live().get(k.loads(scope, dayKey(now))),
    live().get(k.loads(scope, dayKey(yesterday))),
    live().hgetall(k.lastLoad(scope)),
  ]);
  const at = num(last?.at);
  return {
    day: (num(today) ?? 0) + (num(prior) ?? 0),
    lastAt: at === null ? null : new Date(at),
    lastUserAgent: last?.ua || null,
  };
}

// ─── Enrolled devices (agent v2) ─────────────────────────────────────────────

export interface DeviceCheckinResult {
  limited: boolean;
  first: boolean;
  /** The agent version the store last saw, so the route can persist a change. */
  storedAgentVersion: string | null;
}

/** One v2 check-in, one store command: vitals into the device hash; the
 *  previous hash comes back in the same reply. The command queue is
 *  separate (lib/devices/commands.ts), so the script's command slot is
 *  unused here. */
export const HEALTH_HOUR_TTL_SEC = 48 * 3600;

export async function checkinDevice(scope: DeviceScope, info: AgentInfo, now = new Date()): Promise<DeviceCheckinResult> {
  const r = await live().checkin({
    agentKey: k.devAgent(scope),
    cmdKey: k.devCmdLegacy(scope),
    getKeys: [],
    now: now.getTime(),
    info: JSON.stringify({ ...info, displayId: scope.displayId }),
    minIntervalMs: MIN_BEAT_INTERVAL_MS,
    ttlSec: DAY,
    // Hourly health detail, folded into the same command (not when
    // rate-limited). 48 h TTL: the daily rollup may run any time the next
    // day and must still see yesterday's first hour. Only the "now" bits
    // of the throttle flags count; "since boot" bits stay set for days.
    health: {
      key: k.devHealth(scope, now.toISOString().slice(0, 13)),
      tick: { tempC: typeof info.cpuTempC === 'number' ? info.cpuTempC : null, throttled: isThrottledNow(info.throttled) },
      ttlSec: HEALTH_HOUR_TTL_SEC,
    },
  });
  const prev = parseAgent(r.prev);
  return { limited: r.limited, first: r.first, storedAgentVersion: prev?.info.agentVersion ?? null };
}

/** The 24 hourly health hashes of one UTC day (YYYY-MM-DD), oldest first. */
export async function getDeviceHealthHours(scope: DeviceScope, day: string): Promise<(HealthHour | null)[]> {
  const keys = Array.from({ length: 24 }, (_, h) => k.devHealth(scope, `${day}T${String(h).padStart(2, '0')}`));
  const rows = await live().hgetallMany(keys);
  return rows.map((r) => (r && r.beats !== undefined ? (r as unknown as HealthHour) : null));
}

export async function getDeviceLive(scope: DeviceScope): Promise<AgentLive | null> {
  return parseAgent(await live().hgetall(k.devAgent(scope)));
}

export async function getDeviceLiveMany(scopes: DeviceScope[]): Promise<(AgentLive | null)[]> {
  const rows = await live().hgetallMany(scopes.map(k.devAgent));
  return rows.map(parseAgent);
}

export async function forgetDevice(scope: DeviceScope): Promise<void> {
  await Promise.all([k.devAgent(scope), k.devCmdLegacy(scope)].map((key) => live().del(key)));
}

/**
 * An enrollment code handed to a Pi still on the legacy (display-id)
 * route, so an existing screen enrols itself. The slot lives three
 * minutes (the next check-in is within one) and is bound to the hostname
 * and model the device last reported and to the public address its last
 * check-in came from, so a stranger who knows the display id and races
 * the real agent gets nothing unless they also share its network and
 * know those; a v1 agent (which would discard the code) is never handed it.
 */
export interface LegacyEnrollSlot {
  code: string;
  hostname: string | null;
  model: string | null;
  /** Public address of the last legacy check-in, as the server saw it. */
  remoteIp: string | null;
}

export const LEGACY_ENROLL_TTL_SEC = 3 * 60;

export async function setLegacyEnrollCode(scope: Scope, slot: LegacyEnrollSlot): Promise<void> {
  await live().set(k.legacyEnroll(scope), JSON.stringify(slot), LEGACY_ENROLL_TTL_SEC);
}

export async function peekLegacyEnrollSlot(scope: Scope): Promise<LegacyEnrollSlot | null> {
  const raw = await live().get(k.legacyEnroll(scope));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as LegacyEnrollSlot;
  } catch {
    return null;
  }
}

/** Hand the code over if the check-in matches the binding; burns the slot. */
export async function takeLegacyEnrollCode(
  scope: Scope,
  checkin: { hostname?: string; model?: string; agentVersion?: string; remoteIp?: string },
): Promise<string | null> {
  const slot = await peekLegacyEnrollSlot(scope);
  if (!slot) return null;
  const major = Number((checkin.agentVersion ?? '0').split('.')[0]);
  if (!(major >= 2)) return null;
  if (slot.hostname && checkin.hostname !== slot.hostname) return null;
  if (slot.model && checkin.model !== slot.model) return null;
  if (slot.remoteIp && checkin.remoteIp !== slot.remoteIp) return null;
  const raw = await live().getdel(k.legacyEnroll(scope));
  if (!raw) return null;
  return slot.code;
}

// ─── Player error bursts and the open-outage flag ───────────────────────────

/** 15-minute buckets, kept for an hour: the cron reads them to decide
 *  whether a screen is "showing errors" without touching Neon. */
const ERR_BUCKET_SEC = 15 * 60;

function errBucket(now: Date): string {
  return String(Math.floor(now.getTime() / 1000 / ERR_BUCKET_SEC));
}

export async function countPlayerError(scope: Scope, now = new Date()): Promise<void> {
  await live().incr(k.errs(scope, errBucket(now)), 3600);
}

/** Errors in the current and previous 15-minute bucket. */
export async function recentPlayerErrorCount(scope: Scope, now = new Date()): Promise<number> {
  const b = Number(errBucket(now));
  const [a, c] = await Promise.all([live().get(k.errs(scope, String(b))), live().get(k.errs(scope, String(b - 1)))]);
  return (num(a) ?? 0) + (num(c) ?? 0);
}

/** Mirrors displays.offline_since so the heartbeat can learn "there is an
 *  open outage to close" without reading Neon on every beat. */
export async function setOfflineFlag(scope: Scope, since: Date): Promise<void> {
  await live().set(k.offline(scope), String(since.getTime()), 30 * DAY);
}

export async function clearOfflineFlag(scope: Scope): Promise<void> {
  await live().del(k.offline(scope));
}

export async function getOfflineFlag(scope: Scope): Promise<Date | null> {
  const v = num(await live().get(k.offline(scope)));
  return v === null ? null : new Date(v);
}

// ─── Short JSON caches (history for the dashboard, playlist version) ────────

export async function cached<T>(
  tenantId: string,
  name: string,
  ttlSec: number,
  compute: () => Promise<T>,
  /** A value already read from the store in an earlier round trip (undefined = read it here). */
  preRead?: string | null,
): Promise<T> {
  const key = k.cache(tenantId, name);
  try {
    const hit = preRead === undefined ? await live().get(key) : preRead;
    if (hit) return JSON.parse(hit) as T;
  } catch (err) {
    console.error('[live] cache read failed:', (err as Error).message);
  }
  const value = await compute();
  try {
    await live().set(key, JSON.stringify(value), ttlSec);
  } catch (err) {
    console.error('[live] cache write failed:', (err as Error).message);
  }
  return value;
}

export async function uncache(tenantId: string, name: string): Promise<void> {
  try {
    await live().del(k.cache(tenantId, name));
  } catch (err) {
    console.error('[live] cache delete failed:', (err as Error).message);
  }
}
