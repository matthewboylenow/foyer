import { describe, it, expect } from 'vitest';
import { idsForDisplay, targetsInclude, expandTargets, targetsOverlap, groupMapOf, withoutTarget, cleanTargets } from '../targets';

const groups = { g1: ['d1', 'd2'], g2: ['d2', 'd3'] };

describe('display groups: target resolution', () => {
  it('a display answers to its own id and its groups, sorted', () => {
    expect(idsForDisplay('d2', groups)).toEqual(['d2', 'g1', 'g2']);
    expect(idsForDisplay('d9', groups)).toEqual(['d9']);
    expect(idsForDisplay('d1', undefined)).toEqual(['d1']);
  });

  it('targets match through a group; an empty list is every screen', () => {
    const ids = idsForDisplay('d3', groups);
    expect(targetsInclude([], ids)).toBe(true);
    expect(targetsInclude(['g2'], ids)).toBe(true);
    expect(targetsInclude(['g1'], ids)).toBe(false);
    expect(targetsInclude(['d3'], ids)).toBe(true);
    expect(targetsInclude(null, ids)).toBe(true);
  });

  it('expands to displays; unknown ids are kept as displays; empty is null (all)', () => {
    expect(expandTargets(['g1', 'd3'], groups)).toEqual(new Set(['d1', 'd2', 'd3']));
    expect(expandTargets([], groups)).toBeNull();
    expect(expandTargets(['zz'], groups)).toEqual(new Set(['zz']));
  });

  it('overlap: shared member through groups, or either side being everything', () => {
    expect(targetsOverlap(['g1'], ['d2'], groups)).toBe(true);
    expect(targetsOverlap(['g1'], ['d3'], groups)).toBe(false);
    expect(targetsOverlap(['g1'], ['g2'], groups)).toBe(true);
    expect(targetsOverlap([], ['d9'], groups)).toBe(true);
    expect(targetsOverlap(['d1'], ['d2'], {})).toBe(false);
  });

  it('the group map is canonical: sorted ids, deduplicated sorted members', () => {
    expect(groupMapOf([{ id: 'b', displayIds: ['y', 'x', 'x'] }, { id: 'a', displayIds: [] }])).toEqual({ a: [], b: ['x', 'y'] });
    expect(Object.keys(groupMapOf([{ id: 'b', displayIds: [] }, { id: 'a', displayIds: [] }]))).toEqual(['a', 'b']);
  });

  it('removing a target never widens: the last one stays as a dangling id', () => {
    expect(withoutTarget(['g1', 'd3'], 'g1')).toEqual(['d3']);
    expect(withoutTarget(['g1'], 'g1')).toBeNull();
    expect(withoutTarget(['d1'], 'g1')).toBeNull();
    expect(withoutTarget([], 'g1')).toBeNull();
  });

  it('request targets are filtered to known ids and deduplicated', () => {
    expect(cleanTargets(['d1', 'd1', 'g1', '', 'nope', 7, null], ['d1', 'g1'])).toEqual(['d1', 'g1']);
    expect(cleanTargets(null, ['d1'])).toEqual([]);
    expect(cleanTargets('d1', ['d1'])).toEqual([]);
  });
});
