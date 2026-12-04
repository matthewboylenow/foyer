import { describe, it, expect } from 'vitest';
import { expandRecurrence, overrideInEffect, activeOverrideFor, nextOverrideChange, occurrenceEndAt, conflictsWith, zonedTime, validRecurrence, overridesFingerprint, compactOverride, expand } from '../schedule';

const NOW = new Date('2026-12-03T15:00:00Z');

const NY = 'America/New_York';
const base = { active: true, endedAt: null, targetDisplays: [] as string[], createdAt: new Date('2026-11-01T00:00:00Z'), recurrence: null, startAt: null, endAt: null };
const mk = (over: Record<string, unknown>) => ({ id: 'x', name: 'x', priority: 50, ...base, ...over });

describe('overrides scheduling', () => {
  it('zonedTime handles standard and daylight time', () => {
    expect(zonedTime(NY, 2026, 12, 24, 18, 0).toISOString()).toBe('2026-12-24T23:00:00.000Z');
    expect(zonedTime(NY, 2026, 7, 4, 18, 0).toISOString()).toBe('2026-07-04T22:00:00.000Z');
  });

  it('expands a weekly rule inside its window, spanning midnight and the DST change', () => {
    // Every Saturday and Sunday 23:00–01:00 local; window Oct 31 – Nov 9 2026; DST ends Nov 1.
    const o = mk({ id: 'r', recurrence: { days: [0, 6], start: '23:00', end: '01:00' }, startAt: new Date('2026-10-31T00:00:00Z'), endAt: new Date('2026-11-09T00:00:00Z') });
    const occ = expandRecurrence(o, NY, new Date('2026-10-30T00:00:00Z'), new Date('2026-11-10T00:00:00Z'));
    expect(occ.map((x) => [x.start.toISOString(), x.end.toISOString()])).toEqual([
      ['2026-11-01T03:00:00.000Z', '2026-11-01T05:00:00.000Z'], // Sat 23:00 EDT → Sun 01:00 EDT
      ['2026-11-02T04:00:00.000Z', '2026-11-02T06:00:00.000Z'], // Sun 23:00 EST → Mon 01:00 EST
      ['2026-11-08T04:00:00.000Z', '2026-11-08T06:00:00.000Z'], // Sat Nov 7; Sun Nov 8's start is past the window
    ]);
  });

  it('a rule with an explicit nightly window', () => {
    const o = mk({ id: 'r', recurrence: { days: [1, 2, 3], start: '19:00', end: '20:30' }, startAt: new Date('2026-12-07T00:00:00Z'), endAt: new Date('2026-12-10T00:00:00Z') });
    const occ = expandRecurrence(o, NY, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-31T00:00:00Z'));
    expect(occ.map((x) => x.start.toISOString())).toEqual(['2026-12-08T00:00:00.000Z', '2026-12-09T00:00:00.000Z', '2026-12-10T00:00:00.000Z'].slice(0, 2));
    expect(overrideInEffect(o, NY, new Date('2026-12-08T00:30:00Z'))).toBe(true); // Mon 19:30 local
    expect(overrideInEffect(o, NY, new Date('2026-12-08T02:00:00Z'))).toBe(false); // Mon 21:00 local
    expect(overrideInEffect(o, NY, new Date('2026-12-11T00:30:00Z'))).toBe(false); // Thu
  });

  it('plain windows, manual end, inactive', () => {
    const o = mk({ startAt: new Date('2026-12-24T22:00:00Z'), endAt: new Date('2026-12-25T06:00:00Z') });
    expect(overrideInEffect(o, NY, new Date('2026-12-24T21:59:00Z'))).toBe(false);
    expect(overrideInEffect(o, NY, new Date('2026-12-24T22:00:00Z'))).toBe(true);
    expect(overrideInEffect(o, NY, new Date('2026-12-25T06:00:00Z'))).toBe(false);
    expect(overrideInEffect(mk({ endedAt: new Date('2026-12-01T00:00:00Z') }), NY, new Date('2026-12-02T00:00:00Z'))).toBe(false);
    expect(overrideInEffect(mk({ active: false }), NY, new Date())).toBe(false);
    expect(overrideInEffect(mk({}), NY, new Date())).toBe(true);
  });

  it('highest priority wins, then the newest; targets respected', () => {
    const a = mk({ id: 'a', priority: 50, createdAt: new Date('2026-01-01T00:00:00Z') });
    const b = mk({ id: 'b', priority: 50, createdAt: new Date('2026-02-01T00:00:00Z') });
    const e = mk({ id: 'e', priority: 100, targetDisplays: ['d2'] });
    expect(activeOverrideFor([a, b, e], 'd1', NY, new Date())?.id).toBe('b');
    expect(activeOverrideFor([a, b, e], 'd2', NY, new Date())?.id).toBe('e');
    expect(activeOverrideFor([mk({ active: false })], 'd1', NY, new Date())).toBeNull();
    // Same priority and the same creation instant: the id decides, whatever the input order.
    const x = mk({ id: 'x', createdAt: new Date('2026-01-01T00:00:00Z') });
    const y = mk({ id: 'y', createdAt: new Date('2026-01-01T00:00:00Z') });
    expect(activeOverrideFor([y, x], 'd1', NY, new Date())?.id).toBe('x');
    expect(activeOverrideFor([x, y], 'd1', NY, new Date())?.id).toBe('x');
  });

  it('next change for a display: its own overrides only, nearest start or end', () => {
    const all = [
      mk({ id: 'w', startAt: new Date('2026-12-24T22:00:00Z'), endAt: new Date('2026-12-25T06:00:00Z') }),
      mk({ id: 'm', endedAt: new Date('2026-12-02T00:00:00Z') }),
      mk({ id: 'r', recurrence: { days: [0], start: '09:00', end: '10:00' }, startAt: new Date('2026-12-05T00:00:00Z'), endAt: new Date('2026-12-14T00:00:00Z') }),
      mk({ id: 'other', targetDisplays: ['d9'], startAt: new Date('2026-12-04T00:00:00Z') }),
      mk({ id: 'off', active: false, startAt: new Date('2026-12-04T01:00:00Z') }),
    ];
    expect(nextOverrideChange(all, 'd1', NY, NOW)?.toISOString()).toBe('2026-12-06T14:00:00.000Z'); // Sun 09:00 EST
    expect(nextOverrideChange(all, 'd9', NY, NOW)?.toISOString()).toBe('2026-12-04T00:00:00.000Z');
    expect(nextOverrideChange(all, 'd1', NY, new Date('2026-12-26T00:00:00Z'))).toBeNull();
  });

  it('occurrence end: the end of the current occurrence for a rule, the window end otherwise', () => {
    const r = mk({ id: 'r', recurrence: { days: [2], start: '19:00', end: '20:30' }, startAt: new Date('2026-12-01T00:00:00Z'), endAt: new Date('2026-12-31T00:00:00Z') });
    expect(occurrenceEndAt(r, NY, new Date('2026-12-09T00:30:00Z'))?.toISOString()).toBe('2026-12-09T01:30:00.000Z');
    expect(occurrenceEndAt(mk({ endAt: new Date('2026-12-25T06:00:00Z') }), NY, NOW)?.toISOString()).toBe('2026-12-25T06:00:00.000Z');
    expect(occurrenceEndAt(mk({}), NY, NOW)).toBeNull();
  });

  it('compact form round-trips and the winner is chosen the same way from it', () => {
    const o = mk({ id: 'r', priority: 60, targetDisplays: ['d1'], recurrence: { days: [2], start: '19:00', end: '20:30' }, startAt: new Date('2026-12-01T00:00:00Z'), endAt: null });
    const c = compactOverride(o);
    expect(JSON.parse(JSON.stringify(c))).toEqual(c);
    const back = expand(c);
    expect(activeOverrideFor([back], 'd1', NY, new Date('2026-12-09T00:30:00Z'))?.id).toBe('r');
    expect(activeOverrideFor([back], 'd1', NY, new Date('2026-12-09T02:00:00Z'))).toBeNull();
    expect(activeOverrideFor([back], 'd2', NY, new Date('2026-12-09T00:30:00Z'))).toBeNull();
  });

  it('groups: a display answers to its groups; conflicts expand group targets', () => {
    const g = mk({ id: 'g', targetDisplays: ['grp'], startAt: new Date('2026-12-01T00:00:00Z'), endAt: null });
    expect(activeOverrideFor([g], ['d1', 'grp'], NY, NOW)?.id).toBe('g');
    expect(activeOverrideFor([g], 'd1', NY, NOW)).toBeNull();
    expect(nextOverrideChange([g], ['d1', 'grp'], NY, new Date('2026-11-30T00:00:00Z'))?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    const groups = { grp: ['d1', 'd2'] };
    const onD1 = mk({ id: 'x', targetDisplays: ['d1'], startAt: new Date('2026-12-01T00:00:00Z'), endAt: null });
    const onD3 = mk({ id: 'y', targetDisplays: ['d3'], startAt: new Date('2026-12-01T00:00:00Z'), endAt: null });
    expect(conflictsWith(onD1, [g], NY, NOW, groups).map((o) => o.id)).toEqual(['g']);
    expect(conflictsWith(onD3, [g], NY, NOW, groups)).toEqual([]);
    // Without the map a group id is just an id nobody else names.
    expect(conflictsWith(onD1, [g], NY, NOW)).toEqual([]);
  });

  it('conflicts: same priority, overlapping effect, shared target', () => {
    const a = mk({ id: 'a', startAt: new Date('2026-12-24T22:00:00Z'), endAt: new Date('2026-12-25T06:00:00Z') });
    const b = mk({ id: 'b', startAt: new Date('2026-12-25T00:00:00Z'), endAt: new Date('2026-12-26T00:00:00Z') });
    const c = mk({ id: 'c', startAt: new Date('2026-12-25T06:00:00Z'), endAt: new Date('2026-12-26T00:00:00Z') });
    const other = mk({ id: 'o', priority: 100, startAt: new Date('2026-12-24T22:00:00Z'), endAt: new Date('2026-12-25T06:00:00Z') });
    const elsewhere = mk({ id: 'z', targetDisplays: ['d9'], startAt: new Date('2026-12-24T22:00:00Z'), endAt: new Date('2026-12-25T06:00:00Z') });
    // `a` targets every display, so it also clashes with the d9-only one.
    expect(conflictsWith(a, [b, c, other, elsewhere], NY, NOW).map((o) => o.id)).toEqual(['b', 'z']);
    expect(conflictsWith({ ...a, targetDisplays: ['d1'] }, [elsewhere], NY, NOW)).toEqual([]);
    expect(conflictsWith({ ...a, targetDisplays: ['d9'] }, [elsewhere], NY, NOW).map((o) => o.id)).toEqual(['z']);
    // A nightly rule only clashes when its hours overlap.
    const nightly = mk({ id: 'n', recurrence: { days: [0, 1, 2, 3, 4, 5, 6], start: '19:00', end: '20:00' }, startAt: new Date('2026-12-20T00:00:00Z'), endAt: new Date('2026-12-31T00:00:00Z') });
    const morning = mk({ id: 'mo', recurrence: { days: [0, 1, 2, 3, 4, 5, 6], start: '08:00', end: '09:00' }, startAt: new Date('2026-12-20T00:00:00Z'), endAt: new Date('2026-12-31T00:00:00Z') });
    expect(conflictsWith(nightly, [morning], NY, NOW)).toEqual([]);
    expect(conflictsWith(nightly, [a], NY, NOW).map((o) => o.id)).toEqual(['a']);
  });

  it('validates rules and fingerprints the set', () => {
    expect(validRecurrence({ days: [1], start: '09:00', end: '10:00' })).toBe(true);
    expect(validRecurrence({ days: [], start: '09:00', end: '10:00' })).toBe(false);
    expect(validRecurrence({ days: [7], start: '09:00', end: '10:00' })).toBe(false);
    expect(validRecurrence({ days: [1], start: '9:00', end: '9:00' })).toBe(false);
    const f1 = overridesFingerprint([{ id: 'a', updatedAt: new Date(1), endedAt: null, active: true }, { id: 'b', updatedAt: new Date(2), endedAt: null, active: true }]);
    const f2 = overridesFingerprint([{ id: 'b', updatedAt: new Date(2), endedAt: null, active: true }, { id: 'a', updatedAt: new Date(1), endedAt: null, active: true }]);
    expect(f1).toBe(f2);
    expect(overridesFingerprint([{ id: 'a', updatedAt: new Date(1), endedAt: new Date(5), active: true }])).not.toBe(f1);
  });
});
