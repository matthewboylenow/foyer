import { describe, it, expect } from 'vitest';
import { sanitizeAgentInfo } from '../vitals';

describe('sanitizeAgentInfo media fields', () => {
  it('keeps well-formed media store fields and drops junk', () => {
    const out = sanitizeAgentInfo({
      cachedVersion: '0123456789abcdef', mediaReady: '3', mediaTotal: 5, mediaMissing: ['/media/x.mp4', 7, 'y'.repeat(300)],
      mediaDownloading: '/media/z.mp4', mediaFreeMb: 12000, lastStuckRecoveryAt: '2026-12-03T20:00:00-05:00', remoteIp: 'spoof',
    });
    expect(out).toMatchObject({ cachedVersion: '0123456789abcdef', mediaReady: 3, mediaTotal: 5, mediaDownloading: '/media/z.mp4', mediaFreeMb: 12000, lastStuckRecoveryAt: '2026-12-03T20:00:00-05:00' });
    expect(out.mediaMissing).toEqual(['/media/x.mp4', 'y'.repeat(120)]);
    expect(out.remoteIp).toBeUndefined();
    expect(sanitizeAgentInfo({ cachedVersion: 'not-a-version' }).cachedVersion).toBeUndefined();
  });
});
