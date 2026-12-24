'use client';

import { useEffect, useState } from 'react';
import { overrideDeviceStatus, type OverrideDeviceState, type OverrideWindow } from '@/lib/overrides/device-status';
import { expandTargets } from '@/lib/displays/targets';
import type { TargetGroup } from './TargetPicker';

/** The shape of /api/displays/status this panel reads (a subset). */
interface ScreenStatus {
  id: string;
  name: string;
  status: string;
  playerVersion: string | null;
  content: { override: { id: string } | null; expectedVersion: string | null };
  devices: { kind: string; status: 'online' | 'offline' | 'none'; info: { cachedVersion?: string; mediaDownloading?: string; mediaDownloadingBytes?: number; mediaDownloadingTotal?: number; mediaMissing?: string[] } | null }[];
}

const TONE: Record<OverrideDeviceState, string> = {
  playing: 'bg-emerald-100 text-emerald-800',
  ready: 'bg-emerald-50 text-emerald-700',
  downloading: 'bg-amber-100 text-amber-800',
  scheduled: 'bg-navy/8 text-navy/60',
  expired: 'bg-navy/8 text-navy/60',
  off: 'bg-navy/8 text-navy/60',
  failed: 'bg-rust/10 text-rust',
  unknown: 'bg-navy/8 text-navy/60',
};

/**
 * Per-screen state of an override: scheduled, downloading (with the Pi's
 * progress), ready, playing, expired or failed. Reads the same live-store
 * status the Displays page polls; nothing here touches the database.
 */
export function OverrideScreens({ override, targetDisplays, displays, groups, statuses }: {
  override: OverrideWindow;
  targetDisplays: string[];
  displays: { id: string; name: string }[];
  groups: TargetGroup[];
  statuses: ScreenStatus[] | null;
}) {
  const now = Date.now();
  const targeted = expandTargets(targetDisplays, Object.fromEntries(groups.map((g) => [g.id, g.displayIds])));
  const list = displays.filter((d) => targeted === null || targeted.has(d.id));
  if (list.length === 0) return null;
  return (
    <ul className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
      {list.map((d) => {
        const s = statuses?.find((x) => x.id === d.id);
        const pi = s?.devices.find((dv) => dv.kind === 'pi');
        const st = s
          ? overrideDeviceStatus(override, {
              playerStatus: s.status,
              currentOverrideId: s.content.override?.id ?? null,
              expectedVersion: s.content.expectedVersion,
              playerVersion: s.playerVersion,
              agent: pi ? { status: pi.status, ...(pi.info ?? {}) } : null,
            }, now)
          : { state: 'unknown' as const, detail: 'loading…' };
        return (
          <li key={d.id} className="flex items-center gap-2 rounded-md border border-navy/10 px-2 py-1">
            <span className={`text-[10px] uppercase tracking-widest font-semibold px-1.5 py-0.5 rounded ${TONE[st.state]}`}>{st.state}</span>
            <span className="font-medium text-navy truncate">{d.name}</span>
            <span className="text-navy/55 truncate">{st.detail}</span>
            {st.progress !== undefined && (
              <span className="ml-auto h-1.5 w-20 rounded-full bg-navy/10 overflow-hidden"><span className="block h-full bg-amber-500" style={{ width: `${Math.round(st.progress * 100)}%` }} /></span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Poll the Displays status while something is live or coming up. */
export function useScreenStatuses(enabled: boolean, intervalMs = 30_000): ScreenStatus[] | null {
  const [statuses, setStatuses] = useState<ScreenStatus[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch('/api/displays/status', { cache: 'no-store' });
        if (res.ok && !stop) setStatuses((await res.json()) as ScreenStatus[]);
      } catch {
        /* keep the last */
      }
    };
    void tick();
    const t = setInterval(tick, intervalMs);
    return () => { stop = true; clearInterval(t); };
  }, [enabled, intervalMs]);
  return statuses;
}
