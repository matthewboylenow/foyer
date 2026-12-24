import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { getPubRecord, versionDocFor, versionOf, nextBoundaryAfter } from '@/lib/manifest/pointer';
import { expand, nextOverrideChange, occurrenceEndAt } from '@/lib/overrides/schedule';
import { idsForDisplay } from '@/lib/displays/targets';
import { onlyUuids, isUuid } from '@/lib/uuid';
import { getManifestText, rememberVersionDoc } from '@/lib/manifest/build';
import { devices, displays, slides, media, settings, type SlideWithContent, deviceHealthDays } from '@/lib/db/schema';
import type { DeviceConfig, DeviceKind } from '@/lib/db/schema';
import type { AgentInfo, DisplayEvent, DisplayViewport } from '@/lib/db/schema';
import { auth } from '@/lib/auth/config';
import { getCurrentTenant } from '@/lib/tenant';
import { getOutages, getPlayerErrorStats, getRecentEvents, noteOfflineIfSilent } from '@/lib/fleet';
import { liveDegraded } from '@/lib/live';
import { cached, getAgentLiveMany, getDeviceLiveMany, getLoads, getPlayerLiveMany, peekAgentCommand } from '@/lib/live/state';
import { listDeviceCommands, type DeviceCommand } from '@/lib/devices/commands';
import {
  agentStatus,
  historyStrip,
  playerStatus,
  uptimePercent,
  type Bucket,
  type LiveStatus,
} from '@/lib/monitoring';
import type { Outage } from '@/lib/monitoring';

const DAY_MS = 24 * 60 * 60 * 1000;
/** History strip: 7 days in 2-hour buckets. */
const STRIP_WINDOW_MS = 7 * DAY_MS;
const STRIP_BUCKETS = 84;
/** Outages, events and error stats come from Neon; cache them this long. */
const HISTORY_CACHE_SEC = 60;

export interface DisplayStatusPayload {
  id: string;
  name: string;
  location: string | null;
  active: boolean;
  orientation: 'portrait' | 'landscape';
  hardware: 'pi' | 'optisigns' | 'browser';
  status: LiveStatus;
  lastHeartbeatAt: string | null;
  offlineSince: string | null;
  currentSlideStartedAt: string | null;
  currentSlide: (SlideWithContent & { resolvedMedia?: Record<string, string> }) | null;
  agent: {
    status: 'online' | 'offline' | 'none';
    lastSeenAt: string | null;
    info: AgentInfo | null;
  };
  pendingCommand: string | null;
  pendingCommandAt: string | null;
  screenshotUrl: string | null;
  screenshotAt: string | null;
  uptime: { day: number | null; week: number | null; month: number | null };
  strip: Bucket[];
  events: DisplayEvent[];
  /** Fresh page loads in the last ~24h, and who did the last one. */
  loads: { day: number; lastAt: string | null; lastUserAgent: string | null };
  /** Errors the player reported in the last hour. 0 is the only good number. */
  playerErrors: { hour: number; lastAt: string | null; lastMessage: string | null };
  /** The browser's viewport as last reported by the heartbeat. */
  viewport: DisplayViewport | null;
  /** The manifest version the player last said it was playing. */
  playerVersion: string | null;
  /** True while Redis is unreachable and live state is served from Neon. */
  degraded: boolean;
  /** Enrolled devices on this display (agent v2), with their own liveness and command timeline. */
  devices: DeviceStatus[];
  /** What the screen should be showing right now (from the version document). */
  content: {
    /** The override in effect, if any. */
    override: { id: string; name: string; priority: number; endsAt: string | null; empty?: boolean } | null;
    defaultKind: 'playlist' | 'url';
    /** The next instant the content changes on its own (a dated slide or an override starting or ending). */
    nextChangeAt: string | null;
    /** The manifest version this screen should be on. */
    expectedVersion: string | null;
  };
}

export interface DeviceStatus {
  id: string;
  name: string;
  kind: DeviceKind;
  hostname: string | null;
  agentVersion: string | null;
  keyVersion: number;
  enrolledAt: string;
  config: DeviceConfig;
  status: 'online' | 'offline' | 'none';
  lastSeenAt: string | null;
  info: AgentInfo | null;
  commands: DeviceCommand[];
  /** Yesterday's rollup (device_health_days), if there is one yet. */
  health: { day: string; uptimePct: number | null; tempMaxC: number | null; throttledMin: number } | null;
}

interface History {
  outages: { start: string; end: string | null }[];
  events: DisplayEvent[];
  playerErrors: { count: number; lastAt: string | null; lastMessage: string | null };
}

/**
 * GET /api/displays/status
 *
 * Everything the Displays page needs for every screen. Live state
 * (heartbeat, current slide, agent vitals, queued command, page loads)
 * comes from the live store; history (outages, events, error reports)
 * from Neon, cached for a minute. Polled every 30 s while the page is
 * visible. Also performs lazy outage detection so the UI is right even
 * if the cron isn't running.
 */
export async function GET() {
  const session = await auth();
  if (!session && process.env.AUTH_DEV_BYPASS !== '1') {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const tenant = await getCurrentTenant();
  if (!tenant) return Response.json([]);

  const nowDate = new Date();
  const now = nowDate.getTime();

  const rawRows = await db.query.displays.findMany({
    where: eq(displays.tenantId, tenant.id),
  });
  const scopes = rawRows.map((d) => ({ tenantId: tenant.id, id: d.id }));
  const [lives, agents, commands, loads] = await Promise.all([
    getPlayerLiveMany(scopes),
    getAgentLiveMany(scopes),
    Promise.all(scopes.map((s) => peekAgentCommand(s))),
    Promise.all(scopes.map((s) => getLoads(s, nowDate))),
  ]);
  // Lazy outage detection (idempotent; the cron does the same).
  const rows = await Promise.all(rawRows.map((d, i) => noteOfflineIfSilent(d, lives[i]?.lastBeat ?? null, nowDate)));

  // Enrolled devices: rows from Neon (admin path), liveness and command
  // timelines from the store.
  const deviceRows = await db.query.devices.findMany({ where: eq(devices.tenantId, tenant.id) });
  const deviceScopes = deviceRows.map((dv) => ({ tenantId: tenant.id, deviceId: dv.id, displayId: dv.displayId }));
  const [deviceLives, deviceCommands] = await Promise.all([
    getDeviceLiveMany(deviceScopes),
    Promise.all(deviceScopes.map((sc) => listDeviceCommands(sc, nowDate))),
  ]);
  // Yesterday's health rows, cached ten minutes (one small Neon read).
  const yesterday = new Date(now - 24 * 3600_000).toISOString().slice(0, 10);
  const healthRows = deviceRows.length
    ? await cached<{ deviceId: string; uptimePct: number | null; tempMaxC: number | null; throttledMin: number }[]>(tenant.id, `health:${yesterday}`, 600, async () =>
        (await db.query.deviceHealthDays.findMany({ where: and(eq(deviceHealthDays.tenantId, tenant.id), eq(deviceHealthDays.day, yesterday)), columns: { deviceId: true, uptimePct: true, tempMaxC: true, throttledMin: true } })),
      )
    : [];
  const healthByDevice = new Map(healthRows.map((h) => [h.deviceId, h]));
  const devicesByDisplay = new Map<string, DeviceStatus[]>();
  deviceRows.forEach((dv, i) => {
    const lv = deviceLives[i];
    const entry: DeviceStatus = {
      id: dv.id,
      name: dv.name,
      kind: dv.kind,
      hostname: dv.hostname,
      agentVersion: dv.agentVersion ?? lv?.info.agentVersion ?? null,
      keyVersion: dv.keyVersion,
      enrolledAt: new Date(dv.enrolledAt).toISOString(),
      config: dv.config,
      status: agentStatus(lv?.lastSeen ?? null, now),
      lastSeenAt: lv?.lastSeen ? lv.lastSeen.toISOString() : null,
      info: lv?.info ?? null,
      commands: deviceCommands[i].slice(0, 8),
      health: (() => {
        const h = healthByDevice.get(dv.id);
        return h ? { day: yesterday, uptimePct: h.uptimePct, tempMaxC: h.tempMaxC, throttledMin: h.throttledMin } : null;
      })(),
    };
    const list = devicesByDisplay.get(dv.displayId) ?? [];
    list.push(entry);
    devicesByDisplay.set(dv.displayId, list);
  });

  // Pull the set of current slides referenced by these displays in one query.
  // A player on a video or web-page override reports a synthetic id
  // (override:<id>); those have no row and must never reach the uuid column.
  const slideIds = onlyUuids(lives.map((l) => l?.slideId ?? null));
  const slideRows = slideIds.length
    ? await db.query.slides.findMany({ where: inArray(slides.id, slideIds) })
    : [];
  const slideMap = new Map(slideRows.map((s) => [s.id, s]));

  // Pull tenant settings + every media id referenced by any current slide.
  const tenantSettings = await db.query.settings.findFirst({
    where: eq(settings.tenantId, tenant.id),
  });
  const mediaIds = new Set<string>();
  if (tenantSettings?.logoMediaId) mediaIds.add(tenantSettings.logoMediaId);
  for (const s of slideRows) {
    for (const slot of [s.content, s.contentLandscape]) {
      if (!slot || typeof slot !== 'object') continue;
      const c = slot as Record<string, unknown>;
      if (typeof c.logoMediaId === 'string') mediaIds.add(c.logoMediaId);
      if (typeof c.bgImageMediaId === 'string') mediaIds.add(c.bgImageMediaId);
      if (typeof c.bgVideoMediaId === 'string') mediaIds.add(c.bgVideoMediaId);
      if (typeof c.phoneMockupMediaId === 'string') mediaIds.add(c.phoneMockupMediaId);
      if (typeof c.imageMediaId === 'string') mediaIds.add(c.imageMediaId);
    }
  }
  const mediaRows = mediaIds.size
    ? await db.query.media.findMany({ where: inArray(media.id, Array.from(mediaIds)) })
    : [];
  const mediaMap = new Map(mediaRows.map((m) => [m.id, m.blobUrl]));

  // Outage history + recent events + error stats, per display, cached.
  const history = await Promise.all(
    rows.map((d) =>
      cached<History>(tenant.id, `history:${d.id}`, HISTORY_CACHE_SEC, async () => {
        const [outages, events, errs] = await Promise.all([
          getOutages(d.id, 30 * DAY_MS, now),
          getRecentEvents(d.id, 12),
          getPlayerErrorStats(d.id, 60 * 60 * 1000, now),
        ]);
        return {
          outages: outages.map((o) => ({ start: o.start.toISOString(), end: o.end?.toISOString() ?? null })),
          events,
          playerErrors: { count: errs.count, lastAt: errs.lastAt?.toISOString() ?? null, lastMessage: errs.lastMessage },
        };
      }),
    ),
  );

  // Content in effect per display: version from the pointer, override and
  // default kind from the manifest (store or one build).
  const pub = await getPubRecord(tenant.id);
  const contentByDisplay = await Promise.all(
    rows.map(async (d) => {
      if (!pub) return { override: null, defaultKind: (d.defaultContent?.kind === 'url' ? 'url' : 'playlist') as 'url' | 'playlist', nextChangeAt: null, expectedVersion: null };
      const doc = versionDocFor(d, pub, nowDate);
      const version = versionOf(doc);
      let override: DisplayStatusPayload['content']['override'] = null;
      let defaultKind: 'playlist' | 'url' = d.defaultContent?.kind === 'url' ? 'url' : 'playlist';
      try {
        // Store first; the version document is remembered (and the manifest
        // built) only when nothing has it yet.
        let text = await getManifestText(version);
        if (!text) {
          await rememberVersionDoc(doc);
          text = await getManifestText(version);
        }
        if (text) {
          const m = JSON.parse(text) as { override?: DisplayStatusPayload['content']['override']; defaultKind?: 'playlist' | 'url' };
          override = m.override ?? null;
          defaultKind = m.defaultKind ?? defaultKind;
        }
      } catch {
        /* the dashboard still shows the version */
      }
      // The next change for *this* screen: its overrides' starts and ends,
      // or the next dated-slide boundary.
      const zone = pub.timezone || 'UTC';
      const compact = (pub.overrides ?? []).map(expand);
      const nextOv = nextOverrideChange(compact, idsForDisplay(d.id, pub.groups), zone, nowDate);
      const nextSlide = nextBoundaryAfter(pub, nowDate);
      const candidates = [nextOv?.getTime() ?? null, nextSlide].filter((x): x is number => x !== null);
      if (override && doc.overrideId) {
        const o = compact.find((c) => c.id === doc.overrideId);
        const end = o ? occurrenceEndAt(o, zone, nowDate) : null;
        override = { ...override, endsAt: end ? end.toISOString() : override.endsAt };
      }
      return { override, defaultKind, nextChangeAt: candidates.length ? new Date(Math.min(...candidates)).toISOString() : null, expectedVersion: version };
    }),
  );

  const result: DisplayStatusPayload[] = rows.map((d, i) => {
    const liveState = lives[i];
    const agent = agents[i];
    const slide = isUuid(liveState?.slideId) ? slideMap.get(liveState.slideId) ?? null : null;
    const orientation = d.orientation === 'landscape' ? 'landscape' : 'portrait';
    // Pick the orientation-appropriate content slot so the now-playing
    // thumb matches what the TV is actually rendering.
    function pickSlot(s: typeof slide): Record<string, unknown> | null {
      if (!s) return null;
      const primary = orientation === 'landscape' ? s.contentLandscape : s.content;
      if (primary && typeof primary === 'object' && Object.keys(primary).length > 0) {
        return primary as Record<string, unknown>;
      }
      const fallback = orientation === 'landscape' ? s.content : s.contentLandscape;
      if (fallback && typeof fallback === 'object' && Object.keys(fallback).length > 0) {
        return fallback as Record<string, unknown>;
      }
      return null;
    }

    const effectiveContent = pickSlot(slide);
    let resolvedMedia: Record<string, string> | undefined;
    if (slide && effectiveContent) {
      const c = effectiveContent;
      resolvedMedia = {};
      if (slide.templateType === 'parish_identity') {
        const slideLogoId = typeof c?.logoMediaId === 'string' ? c.logoMediaId : null;
        const effectiveLogoId = slideLogoId ?? tenantSettings?.logoMediaId;
        if (effectiveLogoId) {
          const url = mediaMap.get(effectiveLogoId);
          if (url) resolvedMedia.logoUrl = url;
        }
      }
      for (const [key, out] of [
        ['bgImageMediaId', 'bgImageUrl'],
        ['bgVideoMediaId', 'bgVideoUrl'],
        ['phoneMockupMediaId', 'phoneMockupUrl'],
        ['imageMediaId', 'imageUrl'],
      ] as const) {
        if (typeof c?.[key] === 'string') {
          const url = mediaMap.get(c[key] as string);
          if (url) resolvedMedia[out] = url;
        }
      }
    }

    const slideForResponse = slide && effectiveContent
      ? { ...slide, content: effectiveContent }
      : slide;

    const h = history[i];
    const outages: Outage[] = h.outages.map((o) => ({ start: new Date(o.start), end: o.end ? new Date(o.end) : null }));
    const since = d.createdAt ? new Date(d.createdAt) : null;
    const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
    // Last seen: the live beat if we have one, else what Neon kept at the
    // moment the outage opened.
    const lastBeat = liveState?.lastBeat ?? (d.lastHeartbeatAt ? new Date(d.lastHeartbeatAt) : null);
    // The display's "agent" block is whichever agent spoke most recently:
    // the legacy display-level check-in or an enrolled device's.
    const displayDevices = devicesByDisplay.get(d.id) ?? [];
    const newestDevice = displayDevices
      .filter((dv) => dv.lastSeenAt)
      .sort((a, b) => (b.lastSeenAt! > a.lastSeenAt! ? 1 : -1))[0];
    const legacySeen = agent?.lastSeen ?? (d.agentLastSeenAt ? new Date(d.agentLastSeenAt) : null);
    const deviceSeen = newestDevice?.lastSeenAt ? new Date(newestDevice.lastSeenAt) : null;
    const useDevice = !!deviceSeen && (!legacySeen || deviceSeen > legacySeen);
    const agentSeen = useDevice ? deviceSeen : legacySeen;
    const agentInfo = useDevice ? newestDevice!.info : agent?.info ?? (d.agentInfo as AgentInfo | null) ?? null;
    const latestDeviceCommand = displayDevices.flatMap((dv) => dv.commands).find((c) => !['done', 'failed', 'expired', 'superseded'].includes(c.state));

    return {
      id: d.id,
      name: d.name,
      location: d.location,
      active: d.active,
      orientation,
      hardware: (d.hardware === 'pi' || d.hardware === 'optisigns' ? d.hardware : displayDevices.some((dv) => dv.kind === 'pi') ? 'pi' : 'browser'),
      status: playerStatus(lastBeat, now),
      playerVersion: liveState?.activeVersion ?? null,
      lastHeartbeatAt: iso(lastBeat),
      offlineSince: iso(d.offlineSince),
      currentSlideStartedAt: iso(liveState?.slideSince ?? null),
      currentSlide: slideForResponse
        ? ({ ...(slideForResponse as SlideWithContent), resolvedMedia } as SlideWithContent & {
            resolvedMedia?: Record<string, string>;
          })
        : null,
      agent: {
        status: agentStatus(agentSeen, now),
        lastSeenAt: iso(agentSeen),
        info: agentInfo,
      },
      pendingCommand: commands[i]?.command ?? latestDeviceCommand?.type ?? null,
      pendingCommandAt: commands[i]?.at ?? latestDeviceCommand?.issuedAt ?? null,
      screenshotUrl: d.screenshotUrl ?? null,
      screenshotAt: iso(d.screenshotAt),
      uptime: {
        day: uptimePercent(outages, DAY_MS, { now, since }),
        week: uptimePercent(outages, 7 * DAY_MS, { now, since }),
        month: uptimePercent(outages, 30 * DAY_MS, { now, since }),
      },
      strip: historyStrip(outages, STRIP_WINDOW_MS, STRIP_BUCKETS, { now, since }),
      loads: { day: loads[i].day, lastAt: iso(loads[i].lastAt), lastUserAgent: loads[i].lastUserAgent },
      playerErrors: { hour: h.playerErrors.count, lastAt: h.playerErrors.lastAt, lastMessage: h.playerErrors.lastMessage },
      events: h.events,
      viewport: liveState?.viewport ?? d.viewport ?? null,
      degraded: liveDegraded(),
      devices: displayDevices,
      content: contentByDisplay[i],
    };
  });

  return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
}
