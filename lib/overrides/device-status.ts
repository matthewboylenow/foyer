/**
 * Where an override stands on one screen, from what the dashboard already
 * polls (the live store, no database): the override's window, the version
 * the screen should be on, the version its player reports, and the Pi
 * agent's media store state. Pure, so it is tested.
 */
export type OverrideDeviceState = 'off' | 'scheduled' | 'downloading' | 'ready' | 'playing' | 'expired' | 'failed' | 'unknown';

export interface OverrideWindow {
  id: string;
  active: boolean;
  startAt: string | null;
  endAt: string | null;
  endedAt: string | null;
  /** For a video override: the file the screen must have. */
  mediaUrl?: string | null;
}

export interface ScreenFacts {
  /** Player heartbeat state. */
  playerStatus: 'online' | 'stale' | 'offline' | 'unknown' | string;
  /** The override the server has chosen for this screen right now, if any. */
  currentOverrideId: string | null;
  /** The version the screen should be on, and the one its player reports. */
  expectedVersion: string | null;
  playerVersion: string | null;
  /** Raspberry Pi agent, when there is one. */
  agent?: {
    status: 'online' | 'offline' | 'none';
    cachedVersion?: string;
    mediaDownloading?: string;
    mediaDownloadingBytes?: number;
    mediaDownloadingTotal?: number;
    mediaMissing?: string[];
  } | null;
}

export interface OverrideDeviceStatus {
  state: OverrideDeviceState;
  /** One short line for the dashboard. */
  detail: string;
  /** 0..1 while downloading, when known. */
  progress?: number;
}

export function overrideDeviceStatus(o: OverrideWindow, s: ScreenFacts, now: number): OverrideDeviceStatus {
  if (!o.active) return { state: 'off', detail: 'off' };
  if (o.endedAt || (o.endAt && Date.parse(o.endAt) <= now)) return { state: 'expired', detail: 'over; usual content restored' };
  if (o.startAt && Date.parse(o.startAt) > now) return { state: 'scheduled', detail: `starts ${new Date(o.startAt).toLocaleString()}` };

  const a = s.agent && s.agent.status !== 'none' ? s.agent : null;
  const url = o.mediaUrl ?? null;
  const missing = (a?.mediaMissing ?? []).some((m) => url !== null && m.startsWith(url));
  const downloadingThis = !!(a?.mediaDownloading && url && a.mediaDownloading === url);
  const onThisVersion = !!(s.expectedVersion && s.playerVersion === s.expectedVersion);
  const chosen = s.currentOverrideId === o.id;

  if (chosen && onThisVersion && s.playerStatus === 'online') return { state: 'playing', detail: 'playing now' };
  if (missing && !downloadingThis) {
    const why = (a?.mediaMissing ?? []).find((m) => url !== null && m.startsWith(url)) ?? '';
    return { state: 'failed', detail: why.includes('no space') ? 'not enough disk space on the device' : why.includes('bad hash') ? 'downloaded file did not match its checksum; retrying' : 'download failed; retrying' };
  }
  if (downloadingThis) {
    const have = a?.mediaDownloadingBytes ?? 0;
    const total = a?.mediaDownloadingTotal ?? 0;
    const progress = total > 0 ? Math.min(1, have / total) : undefined;
    return { state: 'downloading', detail: total > 0 ? `downloading ${Math.round((progress ?? 0) * 100)}% (${Math.round(have / 1048576)} of ${Math.round(total / 1048576)} MB)` : 'downloading', progress };
  }
  if (!chosen) return { state: 'unknown', detail: 'another override has priority on this screen' };
  if (a && s.expectedVersion && a.cachedVersion === s.expectedVersion) {
    return { state: 'ready', detail: s.playerStatus === 'online' ? 'file on device; switching within a minute' : 'file on device; screen offline' };
  }
  if (a && s.expectedVersion && a.cachedVersion !== s.expectedVersion) return { state: 'downloading', detail: 'device is fetching the new playlist' };
  if (s.playerStatus === 'online') return { state: 'ready', detail: 'switching within a minute' };
  return { state: 'unknown', detail: 'screen offline; will catch up when it is back' };
}
