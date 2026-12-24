import { describe, it, expect } from 'vitest';
import { isUuid, onlyUuids } from '../uuid';

describe('uuid guard', () => {
  it('keeps only real UUIDs, so synthetic slide ids never reach a uuid column', () => {
    const real = 'a742bfcd-0873-4316-ac8f-f6cf58d49462';
    expect(isUuid(real)).toBe(true);
    expect(isUuid('override:ca9c2ae0-12dc-4b5b-b354-c08cf097a9b8')).toBe(false);
    expect(isUuid('default:475a58d2-679f-48a9-b940-5be9a712d6f1')).toBe(false);
    expect(isUuid('__fallback__')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(onlyUuids([real, 'override:x', null, undefined, real])).toEqual([real]);
  });
});
