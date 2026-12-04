import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({ db: {} }));
vi.mock('@/lib/manifest/pointer', () => ({ touchPubOverrides: async () => {} }));
process.env.NEXT_PUBLIC_APP_URL = 'https://signage.example.org';
const { parseOverrideInput, checkWebPageUrl } = await import('../store');

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';

describe('parseOverrideInput', () => {
  it('accepts group ids as targets and deduplicates', () => {
    const r = parseOverrideInput({ name: 'G', kind: 'url', url: 'https://example.org/x', targetDisplays: ['grp', 'grp', D1, 'nope'] }, [D1, 'grp']);
    expect(typeof r).not.toBe('string');
    if (typeof r !== 'string') expect(r.targetDisplays).toEqual(['grp', D1]);
  });

  it('accepts a slides override and normalises priority, targets and dates', () => {
    const r = parseOverrideInput({ name: '  Mission  ', kind: 'slides', slideIds: [D1, D1, 'junk'], targetDisplays: [D2, 'nope'], priority: '75', startAt: '2026-12-24T22:00:00Z', endAt: '2026-12-25T06:00:00Z' }, [D1, D2]);
    expect(r).toMatchObject({ name: 'Mission', kind: 'slides', content: { kind: 'slides', slideIds: [D1] }, targetDisplays: [D2], priority: 75, active: true, recurrence: null });
    expect((r as { startAt: Date }).startAt.toISOString()).toBe('2026-12-24T22:00:00.000Z');
  });
  it('rejects bad input with a message', () => {
    expect(parseOverrideInput({ kind: 'slides', slideIds: [D1] }, [])).toBe('A name is required');
    expect(parseOverrideInput({ name: 'x', kind: 'slides', slideIds: [] }, [])).toBe('Choose at least one slide');
    expect(parseOverrideInput({ name: 'x', kind: 'url', url: 'javascript:alert(1)' }, [])).toMatch(/https/);
    expect(parseOverrideInput({ name: 'x', kind: 'url', url: 'https://ok.example', startAt: '2026-12-25T00:00:00Z', endAt: '2026-12-24T00:00:00Z' }, [])).toBe('The end must be after the start');
    expect(parseOverrideInput({ name: 'x', kind: 'url', url: 'https://ok.example', recurrence: { days: [9], start: '1:00', end: '2:00' } }, [])).toMatch(/weekly rule/);
    expect(parseOverrideInput({ name: 'x', kind: 'mystery' }, [])).toBe('Unknown override kind');
    expect(parseOverrideInput({ name: 'x', kind: 'url', url: 'http://plain.example' }, [])).toMatch(/https/);
    expect(parseOverrideInput({ name: 'x', kind: 'url', url: 'https://signage.example.org/admin' }, [])).toMatch(/cannot show this app/);
  });
  it('checkWebPageUrl normalises and refuses this app and long addresses', () => {
    expect(checkWebPageUrl(' https://Prayer.Example/wall ')).toEqual({ url: 'https://prayer.example/wall' });
    expect(checkWebPageUrl('https://signage.example.org/display/x')).toHaveProperty('error');
    expect(checkWebPageUrl('https://x.example/' + 'a'.repeat(2001))).toHaveProperty('error');
  });
  it('a web page override keeps a sane refresh and a sorted, unique weekly rule', () => {
    const r = parseOverrideInput({ name: 'Wall', kind: 'url', url: ' https://prayer.example/wall ', refreshMin: 99999, recurrence: { days: [6, 0, 6], start: '09:00', end: '10:00' }, priority: 500 }, []);
    expect(r).toMatchObject({ content: { kind: 'url', url: 'https://prayer.example/wall', refreshMin: 1440 }, recurrence: { days: [0, 6], start: '09:00', end: '10:00' }, priority: 100 });
  });
});
