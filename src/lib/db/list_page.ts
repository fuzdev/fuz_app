/**
 * Keyset list paging — one page shape for every growing list.
 *
 * A paged list verb takes `{limit?, cursor?}` and answers `{items,
 * next_cursor}`, newest first: `ORDER BY created_at DESC, id DESC`, each page
 * after the last row of the one before. Unlike an offset, a row inserted or
 * deleted between two fetches doesn't shift the next page, and a page costs
 * the same at any depth.
 *
 * The cursor is server-minted and opaque by contract: `v1.<micros>.<id>`, the
 * last row's `created_at` in microseconds since the epoch and its id. Wire
 * timestamps are second precision and ids are random, so a client can't build
 * a position from what it sees. A cursor is a position only: authorization
 * stays in each query's `WHERE`, so a forged one reads nothing the caller
 * couldn't page to. A malformed cursor is refused at params validation
 * (`ListPageCursor`).
 *
 * The SQL spells the row-value comparison `(created_at, id) < ($1, $2)` out
 * as `created_at < $1 OR (created_at = $1 AND id < $2)`, which pglet runs (it
 * has no row-value comparison) and a `(created_at, id)` index still serves;
 * the microseconds are minted and decoded with integer arithmetic, exact on
 * every driver.
 *
 * Twin of the Rust `fuz_db::list_page`: the cursor grammar, the SQL, and the
 * page shape are the same.
 *
 * @module
 */

import {
	array,
	nullable,
	object,
	pipe,
	regex,
	type AnySchema,
	type ArraySchema,
	type Infer,
	type NullableSchema,
	type ObjectSchema
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string } from '../primitive_schemas.ts';

/** The cursor format's version, its first segment. */
export const LIST_PAGE_CURSOR_VERSION = 'v1';

/**
 * A `v1` cursor: the version, the microseconds (a non-negative decimal
 * integer of at most 18 digits, no leading zero, so it fits a signed 64-bit
 * integer), and the id in its canonical lowercase hyphenated form.
 */
export const LIST_PAGE_CURSOR_REGEX =
	/^v1\.(0|[1-9][0-9]{0,17})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The longest `v1` cursor: `v1.`, 18 digits, `.`, and a 36-character id. */
export const LIST_PAGE_CURSOR_LENGTH_MAX = 58;

/** A list page's cursor on the wire, refused at params validation when malformed. */
export const ListPageCursor = pipe(
	bounded_string({ max: LIST_PAGE_CURSOR_LENGTH_MAX }),
	regex(LIST_PAGE_CURSOR_REGEX)
);
export type ListPageCursor = Infer<typeof ListPageCursor>;

/** A position in a list: a row's `created_at` in microseconds since the epoch, and its id. */
export interface ListPagePosition {
	/** Decimal digits, so no driver's integer handling touches them. */
	micros: string;
	id: string;
}

/**
 * Mint the cursor for a position.
 *
 * @param position - the last row of a page
 */
export const encode_list_page_cursor = (position: ListPagePosition): string =>
	`${LIST_PAGE_CURSOR_VERSION}.${position.micros}.${position.id}`;

/**
 * Read a cursor's position, or `null` when it isn't a `v1` cursor.
 *
 * @param cursor - a cursor from the wire
 */
export const parse_list_page_cursor = (cursor: string): ListPagePosition | null => {
	if (cursor.length > LIST_PAGE_CURSOR_LENGTH_MAX) return null;
	const match = LIST_PAGE_CURSOR_REGEX.exec(cursor);
	if (!match) return null;
	return { micros: match[1]!, id: match[2]! };
};

/**
 * A page of a list: up to `limit` items, and the cursor for the next page,
 * `null` on the last.
 *
 * @param item - the item schema
 */
export const list_page_output = <T extends AnySchema>(
	item: T
): ObjectSchema<{
	items: ArraySchema<T>;
	next_cursor: NullableSchema<typeof ListPageCursor>;
}> => object({ items: array(item), next_cursor: nullable(ListPageCursor) });

/** A page of `T`, `list_page_output`'s shape. */
export interface ListPage<T> {
	items: Array<T>;
	next_cursor: string | null;
}

/**
 * The column a paged query selects as `page_micros`: the row's `created_at`
 * in microseconds since the epoch, as text.
 *
 * @param alias - the paged table's alias
 */
export const list_page_micros_sql = (alias: string): string =>
	`(extract(epoch FROM ${alias}.created_at) * 1000000)::bigint::text`;

/**
 * The page order: newest first, the id breaking ties.
 *
 * @param alias - the paged table's alias
 */
export const list_page_order_sql = (alias: string): string =>
	`${alias}.created_at DESC, ${alias}.id DESC`;

/**
 * The predicate admitting the rows after a cursor's position in
 * `list_page_order_sql`'s order.
 *
 * @param alias - the paged table's alias
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 * @param id_param - the 1-based placeholder bound to the position's `id`
 */
export const list_page_after_sql = (
	alias: string,
	micros_param: number,
	id_param: number
): string => {
	const at = `('1970-01-01T00:00:00Z'::timestamptz + $${micros_param}::bigint * interval '1 microsecond')`;
	return `(${alias}.created_at < ${at} OR (${alias}.created_at = ${at} AND ${alias}.id < $${id_param}::uuid))`;
};

/** A row a paged query read: its `page_micros` column and its id, beside the rest. */
export interface ListPageRow {
	page_micros: string;
	id: string;
}

/**
 * Build a page from the rows a query read with `LIMIT limit + 1`: the first
 * `limit` become the items, and a row past them means there's a next page,
 * which starts after the last item.
 *
 * @param rows - the rows, in `list_page_order_sql`'s order, at most `limit + 1`
 * @param limit - the page size the caller asked for
 * @param to_item - maps a row to its wire item
 */
export const to_list_page = <R extends ListPageRow, T>(
	rows: ReadonlyArray<R>,
	limit: number,
	to_item: (row: R) => T
): ListPage<T> => {
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(to_item),
		next_cursor:
			rows.length > limit && last
				? encode_list_page_cursor({ micros: last.page_micros, id: last.id })
				: null
	};
};
