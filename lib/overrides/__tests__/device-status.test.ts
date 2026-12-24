import { describe, it, expect } from 'vitest';
import { overrideDeviceStatus } from '../device-status';

const URL = 'https://x.public.blob.vercel-storage.com/scroll.mp4';
const now = Date.parse('2026-12-24T20:00:00Z');
const o = { id: 'o1', active: true, startAt: '2026-12-24T19:00:00Z', endAt: '2027-01-04T05:00:00Z', endedAt: null, mediaUrl: URL };
const base = { playerStatus: 'online', currentOverrideId: 'o1', expectedVersion: 'v2', playerVersion: 'v1' };

describe('override state per screen', () => {
  it('walks scheduled → downloading (with progress) → ready → playing → expired', () => {
    expect(overrideDeviceStatus({ ...o, startAt: '2026-12-25T00:00:00Z' }, base, now).state).toBe('scheduled');
    const dl = overrideDeviceStatus(o, { ...base, agent: { status: 'online', cachedVersion: 'v1', mediaDownloading: URL, mediaDownloadingBytes: 250 * 1048576, mediaDownloadingTotal: 1000 * 1048576 } }, now);
    expect(dl.state).toBe('downloading');
    expect(dl.progress).toBeCloseTo(0.25);
    expect(dl.detail).toMatch(/25%/);
    expect(overrideDeviceStatus(o, { ...base, agent: { status: 'online', cachedVersion: 'v2' } }, now)).toMatchObject({ state: 'ready' });
    expect(overrideDeviceStatus(o, { ...base, playerVersion: 'v2', agent: { status: 'online', cachedVersion: 'v2' } }, now)).toMatchObject({ state: 'playing' });
    expect(overrideDeviceStatus({ ...o, endAt: '2026-12-24T19:30:00Z' }, base, now).state).toBe('expired');
    expect(overrideDeviceStatus({ ...o, endedAt: '2026-12-24T19:30:00Z' }, base, now).state).toBe('expired');
    expect(overrideDeviceStatus({ ...o, active: false }, base, now).state).toBe('off');
  });
  it('reports a failed download with its reason, and another override winning', () => {
    expect(overrideDeviceStatus(o, { ...base, agent: { status: 'online', cachedVersion: 'v1', mediaMissing: [`${URL} (no space)`] } }, now)).toMatchObject({ state: 'failed', detail: expect.stringMatching(/disk space/) });
    expect(overrideDeviceStatus(o, { ...base, agent: { status: 'online', cachedVersion: 'v1', mediaMissing: [`${URL} (bad hash)`] } }, now)).toMatchObject({ state: 'failed', detail: expect.stringMatching(/checksum/) });
    expect(overrideDeviceStatus(o, { ...base, currentOverrideId: 'o9' }, now).state).toBe('unknown');
  });
  it('a browser screen with no agent is ready when online and playing once on the version', () => {
    expect(overrideDeviceStatus(o, { ...base, agent: null }, now).state).toBe('ready');
    expect(overrideDeviceStatus(o, { ...base, agent: null, playerVersion: 'v2' }, now).state).toBe('playing');
    expect(overrideDeviceStatus(o, { ...base, agent: null, playerStatus: 'offline' }, now).state).toBe('unknown');
  });
});
