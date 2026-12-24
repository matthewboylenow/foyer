import type { AgentInfo } from '@/lib/db/schema';

/** Keep only known keys, coerce types, cap string lengths. Shared by the
 *  v1 (display) and v2 (device) agent routes. */
export function sanitizeAgentInfo(body: Record<string, unknown>): AgentInfo {
  const str = (k: string, max = 120) => (typeof body[k] === 'string' ? (body[k] as string).slice(0, max) : undefined);
  const num = (k: string) => {
    const v = body[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return undefined;
  };
  const bool = (k: string) => {
    const v = body[k];
    if (typeof v === 'boolean') return v;
    if (v === 'true' || v === 1 || v === '1') return true;
    if (v === 'false' || v === 0 || v === '0') return false;
    return undefined;
  };
  const link = str('linkType', 16);
  const out: AgentInfo = {
    agentVersion: str('agentVersion', 32),
    hostname: str('hostname'),
    ip: str('ip', 64),
    model: str('model'),
    os: str('os'),
    uptimeSec: num('uptimeSec'),
    cpuTempC: num('cpuTempC'),
    memUsedPct: num('memUsedPct'),
    diskUsedPct: num('diskUsedPct'),
    chromiumRunning: bool('chromiumRunning'),
    throttled: str('throttled', 32),
    linkType: link === 'ethernet' || link === 'wifi' || link === 'other' ? link : undefined,
    ssid: str('ssid', 64),
    signalDbm: num('signalDbm'),
    tailscaleIp: str('tailscaleIp', 64),
    rotation: num('rotation'),
    resolution: str('resolution', 32),
    chromiumVersion: str('chromiumVersion', 32),
    gatewayMs: num('gatewayMs'),
    foyerMs: num('foyerMs'),
    lossPct: num('lossPct'),
    cachedVersion: (() => { const v = str('cachedVersion', 16); return v && /^[0-9a-f]{16}$/.test(v) ? v : undefined; })(),
    mediaReady: num('mediaReady'),
    mediaTotal: num('mediaTotal'),
    mediaMissing: Array.isArray(body.mediaMissing) ? (body.mediaMissing as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 10).map((x) => x.slice(0, 120)) : undefined,
    mediaDownloading: str('mediaDownloading', 160),
    mediaDownloadingBytes: num('mediaDownloadingBytes'),
    mediaDownloadingTotal: num('mediaDownloadingTotal'),
    mediaFreeMb: num('mediaFreeMb'),
    lastStuckRecoveryAt: (() => { const v = str('lastStuckRecoveryAt', 40); return v && !Number.isNaN(Date.parse(v)) ? v : undefined; })(),
    dnsMs: num('dnsMs'),
    cecLastAction: (() => { const v = str('cecLastAction', 16); return v === 'on' || v === 'standby' ? v : undefined; })(),
    cecLastAt: (() => { const v = str('cecLastAt', 40); return v && !Number.isNaN(Date.parse(v)) ? v : undefined; })(),
    cecLastOk: bool('cecLastOk'),
    cecError: str('cecError', 80),
    // remoteIp is set by the server, never taken from the body.
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as AgentInfo;
}
