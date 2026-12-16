// Matches the 8-4-4-4-12 hex form Postgres accepts for `uuid` columns, without
// requiring an RFC 4122 version or variant. Use it to reject a path segment
// before it reaches a `uuid` comparison, where Postgres would raise 22P02.
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidShaped(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_SHAPE.test(value);
}
