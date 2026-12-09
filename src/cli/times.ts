/*
 * Times for a script (review round 2, C2-11). Through a pipe and in --json a
 * time is ISO 8601 with its offset, such as 2026-11-28T17:08:17+00:00, so a
 * script can sort and compare it without guessing the year, today's date or
 * the zone. Siren writes some times with a zone and some without, such as
 * 2026-11-28 17:08:17, and it stores every one in UTC. The text for people
 * names the zone instead, through each view's own formatter.
 */

/** Siren's time with no zone, which it stores in UTC: `2026-11-28 17:08:17`. */
const ZONELESS = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?$/;
/** A time with its zone, as Siren writes `createdAt`: `2026-11-25T17:42:15+00:00`. */
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** True for a string in either of Siren's time shapes. */
export function isSirenTime(value: unknown): value is string {
  return typeof value === 'string' && (ZONELESS.test(value.trim()) || ZONED.test(value.trim()));
}

/**
 * `value` as ISO 8601 in UTC with a `+00:00` offset, the form Siren uses for
 * `createdAt`, or undefined when it is not a time. A time without a zone is
 * read as UTC, as Siren stores it, never as the machine's own time.
 */
export function isoTime(value: unknown): string | undefined {
  if (!isSirenTime(value)) return undefined;
  const text = value.trim();
  const bare = ZONELESS.exec(text);
  const date = new Date(bare === null ? text : `${bare[1]}T${bare[2]!.length === 5 ? `${bare[2]}:00` : bare[2]}Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.toISOString().slice(0, 19)}+00:00`;
}

/**
 * A copy of a record from Siren with each time field written as
 * {@link isoTime}, for --json. Only strings in Siren's time shapes change, so
 * ids, amounts and words stay as Siren sent them.
 */
export function withIsoTimes<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => withIsoTimes(item)) as T;
  if (typeof value === 'string') return (isoTime(value) ?? value) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, withIsoTimes(item)])) as T;
}
