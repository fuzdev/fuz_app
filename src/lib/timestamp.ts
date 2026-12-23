/**
 * The canonical wire timestamp shape shared by the two spine implementations:
 * second-precision UTC, `YYYY-MM-DDTHH:MM:SSZ`, exactly 20 characters. A row sent
 * as the driver returns it, such as the table browser's (`http/db_routes.ts`),
 * doesn't have it.
 *
 * Timestamps read from Postgres get that shape from the SQL projection
 * (`iso8601_timestamp_column` in `db/sql_columns.ts`, twin of
 * `fuz_db::iso8601_timestamp_column`); this module is the same shape for the
 * stamps minted in TS rather than read back from a row, so the two sources
 * agree and the two backends serialize the same instant to the same bytes.
 *
 * @module
 */

/** The canonical wire timestamp shape as a regex. */
export const ISO8601_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The width of one wire timestamp, in milliseconds.
 *
 * A wire stamp is truncated, not rounded, so the instant it names lies
 * anywhere in `[stamp, stamp + ISO8601_SECOND_MS)`. A predicate that must
 * not fire early against a stamp — "has this expiry passed?" — adds this to
 * reach the end of the second the stamp stands for.
 */
export const ISO8601_SECOND_MS = 1000;

/**
 * Whether the second a wire timestamp names has not yet ended
 * (`ISO8601_SECOND_MS`), so it never calls expired what the server's
 * `expires_at > NOW()` would still accept at the same instant. A stamp that does
 * not parse is never live.
 *
 * @param stamp - a second-precision wire timestamp
 * @param now_ms - the current time in epoch milliseconds
 */
export const is_iso8601_seconds_live = (stamp: string, now_ms: number): boolean =>
	Date.parse(stamp) + ISO8601_SECOND_MS > now_ms;

/**
 * A `Date` as the canonical wire timestamp, `YYYY-MM-DDTHH:MM:SSZ`. A year
 * outside 0 to 9999 gives another shape.
 *
 * Truncates rather than rounds, as Postgres'
 * `to_char(…, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')` and the Rust spine's
 * `fuz_sys::rfc3339_now` do.
 *
 * @throws RangeError when `date` is invalid
 */
export const to_iso8601_seconds = (date: Date): string => `${date.toISOString().slice(0, 19)}Z`;
