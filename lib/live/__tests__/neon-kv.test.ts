import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The Neon HTTP driver parses jsonb before drizzle hands rows back, so a
 * stored JSON string arrives as a JS string and a stored object as an
 * object. The first draft JSON.parse'd again and produced "[object
 * Object]" for cached JSON; this pins the real shape with a fake endpoint
 * driving the real driver, plus the store's own SQL expectations.
 */
const responses: unknown[] = [];
const executed: string[] = [];
vi.mock('@/lib/db/client', async () => {
  const { neon, neonConfig } = await import('@neondatabase/serverless');
  const { drizzle } = await import('drizzle-orm/neon-http');
  neonConfig.fetchFunction = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string };
    executed.push(body.query);
    // Rows as arrays in field order, the shape the driver asks for.
    const next = (responses.shift() ?? { rows: [], fields: [] }) as { fields: { name: string }[]; rows: Record<string, unknown>[] };
    const rows = next.rows.map((r) => next.fields.map((f) => r[f.name]));
    return new Response(JSON.stringify({ command: 'SELECT', rowCount: rows.length, rowAsArray: true, fields: next.fields, rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { db: drizzle(neon('postgresql://u:p@ep-x.us-east-2.aws.neon.tech/db')) };
});
import { NeonKvStore } from '../neon-kv';

const jsonbField = (name: string) => ({ name, dataTypeID: 3802, tableID: 0, columnID: 1, dataTypeSize: -1, dataTypeModifier: -1, format: 'text' });
const textField = (name: string) => ({ name, dataTypeID: 25, tableID: 0, columnID: 1, dataTypeSize: -1, dataTypeModifier: -1, format: 'text' });

describe('NeonKvStore against the real driver shape', () => {
  beforeEach(() => {
    responses.length = 0;
    executed.length = 0;
  });

  it('get returns the stored string, including JSON text, unchanged', async () => {
    const store = new NeonKvStore();
    responses.push({ fields: [jsonbField('value')], rows: [{ value: '"{\\"a\\":1}"' }] });
    expect(await store.get('k')).toBe('{"a":1}');
    responses.push({ fields: [jsonbField('value')], rows: [{ value: '"v1"' }] });
    expect(await store.get('k')).toBe('v1');
    // A cached() value is JSON inside the string: the quotes must survive,
    // because the reader JSON.parses them back.
    responses.push({ fields: [jsonbField('value')], rows: [{ value: JSON.stringify(JSON.stringify('v1')) }] });
    expect(await store.get('k')).toBe('"v1"');
    responses.push({ fields: [jsonbField('value')], rows: [] });
    expect(await store.get('k')).toBeNull();
  });

  it('hgetall returns the stored object', async () => {
    const store = new NeonKvStore();
    responses.push({ fields: [jsonbField('value')], rows: [{ value: '{"lastBeat":"1","slideId":"s1"}' }] });
    expect(await store.hgetall('k')).toEqual({ lastBeat: '1', slideId: 's1' });
  });

  it('mget and hgetallMany keep order and nulls', async () => {
    const store = new NeonKvStore();
    responses.push({ fields: [textField('key'), jsonbField('value')], rows: [{ key: 'b', value: '"two"' }] });
    expect(await store.mget(['a', 'b'])).toEqual([null, 'two']);
    responses.push({ fields: [textField('key'), jsonbField('value')], rows: [{ key: 'a', value: '{"x":"1"}' }] });
    expect(await store.hgetallMany(['a', 'b'])).toEqual([{ x: '1' }, null]);
  });

  it('incr returns the number from the returning clause', async () => {
    const store = new NeonKvStore();
    responses.push({ fields: [jsonbField('value')], rows: [{ value: '"4"' }] });
    expect(await store.incr('k', 60)).toBe(4);
  });

  it('per-minute hashes are budgeted to one write per key per window; sets, deletes and other hashes are not', async () => {
    let t = 0;
    const store = new NeonKvStore(300_000, () => t);
    await store.hset('t:a:d:x:live', { a: '1' });
    await store.hset('t:a:d:x:live', { a: '2' });
    await store.hset('t:a:cmd:1', { state: 'queued' });
    await store.hset('t:a:cmd:1', { state: 'done' });
    await store.set('s', 'x');
    await store.set('s', 'y');
    await store.del('s');
    // One live write (second dropped), two command writes (never dropped).
    expect(executed.filter((q) => q.includes(`'h'`) && q.startsWith('insert'))).toHaveLength(3);
    expect(executed.filter((q) => q.includes("'s'")).length).toBeGreaterThanOrEqual(2);
    t += 300_001;
    await store.hset('t:a:d:x:live', { a: '3' });
    expect(executed.filter((q) => q.includes(`'h'`) && q.startsWith('insert'))).toHaveLength(4);
  });
});
