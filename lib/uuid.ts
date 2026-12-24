/** Postgres rejects a non-UUID string in a uuid column with a query error,
 *  which takes the whole request down. Player-reported slide ids may be
 *  synthetic (`override:<id>`, `default:<id>` for a web page or video the
 *  builder made), so anything that reaches a uuid column goes through here. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

export function onlyUuids(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter(isUuid))];
}
