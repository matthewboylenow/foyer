import { describe, it, expect } from 'vitest';
import { MemoryStore, healthFields } from '../store';
import { summariseHealthHours, isThrottledNow } from '@/lib/monitoring';

describe('device health detail', () => {
  it('a tick adds a beat, folds temperature and counts throttled minutes', async () => {
    const s = new MemoryStore();
    await s.healthTick('h', { tempC: 50, throttled: false }, 3600);
    await s.healthTick('h', { tempC: 60.5, throttled: true }, 3600);
    await s.healthTick('h', { tempC: null, throttled: false }, 3600);
    expect(await s.hgetall('h')).toEqual({ beats: '3', tempSum: '110.5', tempN: '2', tempMax: '60.5', throttled: '1' });
    expect(healthFields(null, { tempC: 42, throttled: false })).toEqual({ beats: '1', tempSum: '42', tempN: '1', tempMax: '42' });
  });

  it('summarises a day: uptime from beats, mean and max temperature, offline minutes', () => {
    const hours = Array.from({ length: 24 }, (_, h) => (h < 12 ? { beats: '60', tempSum: '3000', tempN: '60', tempMax: h === 3 ? '71' : '55', throttled: h === 5 ? '2' : '0' } : null));
    expect(summariseHealthHours(hours)).toEqual({ beats: 720, uptimePct: 50, tempMeanC: 50, tempMaxC: 71, throttledMin: 2, offlineMin: 720 });
    expect(summariseHealthHours(Array(24).fill(null))).toEqual({ beats: 0, uptimePct: 0, tempMeanC: null, tempMaxC: null, throttledMin: 0, offlineMin: 1440 });
  });
});

describe('check-in folds health in the same round trip', () => {
  it('memory store: a check-in ticks the hourly hash, a rate-limited one does not', async () => {
    const s = new MemoryStore();
    const req = { agentKey: 'a', cmdKey: 'c', getKeys: [], now: 1000, info: '{}', minIntervalMs: 500, ttlSec: 60, health: { key: 'h', tick: { tempC: 50, throttled: false }, ttlSec: 60 } };
    await s.checkin(req);
    await s.checkin({ ...req, now: 1200 }); // limited
    await s.checkin({ ...req, now: 2000, health: { key: 'h', tick: { tempC: 52, throttled: true }, ttlSec: 60 } });
    expect(await s.hgetall('h')).toEqual({ beats: '2', tempSum: '102', tempN: '2', tempMax: '52', throttled: '1' });
  });

  it('only the "now" throttle bits count, not "since boot"', () => {
    expect(isThrottledNow('0x0')).toBe(false);
    expect(isThrottledNow('0x50000')).toBe(false); // under-voltage + throttled since boot only
    expect(isThrottledNow('0x50005')).toBe(true);
    expect(isThrottledNow('throttled=0x4')).toBe(true);
    expect(isThrottledNow(undefined)).toBe(false);
    expect(isThrottledNow('garbage')).toBe(false);
  });
});
