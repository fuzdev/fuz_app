/**
 * Keyset list paging — one page shape for every growing list.
 *
 * A paged list verb takes `{limit?, cursor?}` and answers `{items,
 * next_cursor}`, newest first: `ORDER BY created_at DESC, id DESC`, each page
 * after the last row of the one before. Unlike an offset, a row inserted or
 * deleted between two fetches doesn't shift the next page, and a page costs
 * the same at any depth.
 *
 * The cursor is server-minted and opaque by contract:
 * `v1.<tag>.<micros>.<id>`. The tag names the list and the order the page is
 * in, `<list>_<order>` (`invite_cd`, `cell_ua`), the order its sort field's
 * initial and its direction's (`cd` for `created_at` newest first); the
 * micros are the last row's sort key in microseconds since the epoch, within
 * `0..=LIST_PAGE_MICROS_MAX` (through 9999-12-31); the id is the last row's,
 * in the canonical form of the table's id kind (`ListPageIdKind`): a UUID for
 * most tables, a 64-hex digest for `auth_session`. Each list declares its
 * tags and id kind in a `ListPageCursorGrammar` and reads only its own, so no
 * list's cursor is well-formed on another: tags are unique across lists (the
 * list-paging census holds it). Wire timestamps are second precision and ids
 * are random, so a client can't build a position from what it sees. A cursor
 * is a position only: authorization stays in each query's `WHERE`, so a
 * forged one reads nothing the caller couldn't page to. A malformed cursor is
 * refused at params validation (`list_page_cursor_schema`); a list ordered
 * more than one way refuses a cursor of another of its orders in its handler.
 *
 * The SQL spells the row-value comparison `(created_at, id) < ($1, $2)` out
 * as `created_at < $1 OR (created_at = $1 AND id < $2)`, which pglet runs (it
 * has no row-value comparison) and a `(created_at, id)` index still serves;
 * the microseconds are minted and decoded with integer arithmetic, exact on
 * every driver. The `list_page_key_*` builders take the sort key as an
 * expression and the direction, for a list ordered by another timestamp
 * (`COALESCE(updated_at, created_at)`) or oldest first.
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
	type NullableSchema,
	type ObjectSchema
} from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string } from '../primitive_schemas.ts';

/** The cursor format's version, its first segment. */
export const LIST_PAGE_CURSOR_VERSION = 'v1';

/**
 * The largest micros a cursor carries: 9999-12-31T23:59:59.999999Z, the last
 * instant an ISO 8601 year of four digits names, as decimal digits. A larger
 * one is refused at parse, before it reaches a timestamp the engine may not
 * hold, and a row past it can't mint a cursor (`encode_list_page_cursor`).
 */
export const LIST_PAGE_MICROS_MAX = '253402300799999999';

/**
 * The kind of id a paged table keys its rows by, which fixes the cursor's id
 * grammar and the SQL type the id is cast to: `'uuid'` (canonical lowercase
 * hyphenated, cast to `uuid`) or `'hash'` (64 lowercase hex digits, a
 * session's token digest, compared as `text`). Twin of the Rust
 * `ListPageIdKind`.
 */
export type ListPageIdKind = 'uuid' | 'hash';

/** A cursor tag's grammar: the list's name, `_`, and the order's two letters. */
export const LIST_PAGE_CURSOR_TAG_REGEX = /^[a-z]+_[a-z]{2}$/;

/**
 * A list's cursor grammar: the tags it mints, one per order it serves, and
 * its id kind. A cursor is well-formed on the list only when it names one of
 * these tags. Twin of the Rust `ListPageCursorGrammar`.
 */
export interface ListPageCursorGrammar {
	readonly tags: ReadonlyArray<string>;
	readonly id_kind: ListPageIdKind;
}

const ID_PATTERN: Record<ListPageIdKind, string> = {
	uuid: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
	hash: '[0-9a-f]{64}'
};

const ID_LENGTH: Record<ListPageIdKind, number> = { uuid: 36, hash: 64 };

/** The most digits a cursor's micros take, `LIST_PAGE_MICROS_MAX`'s. */
const MICROS_DIGITS_MAX = LIST_PAGE_MICROS_MAX.length;

const digit_range = (low: number, high: number): string =>
	low === high ? String(low) : `[${low}-${high}]`;

/**
 * The micros grammar as a regex source: `0`, or a decimal integer with no
 * leading zero up to `LIST_PAGE_MICROS_MAX`, the range spelled out digit by
 * digit so the JSON Schema `pattern` carries it whole — shorter numbers, then
 * each 18-digit prefix of the max with a smaller next digit, then the max's
 * prefix before its run of trailing nines.
 */
export const LIST_PAGE_MICROS_PATTERN: string = (() => {
	const max = LIST_PAGE_MICROS_MAX;
	const n = max.length;
	let nines = n;
	while (nines > 0 && max[nines - 1] === '9') nines--;
	const alternatives = ['0', `[1-9][0-9]{0,${n - 2}}`];
	for (let i = 0; i < nines; i++) {
		const d = Number(max[i]);
		const low = i === 0 ? 1 : 0;
		if (d > low) {
			alternatives.push(`${max.slice(0, i)}${digit_range(low, d - 1)}[0-9]{${n - 1 - i}}`);
		}
	}
	alternatives.push(nines === n ? max : `${max.slice(0, nines)}[0-9]{${n - nines}}`);
	return `(?:${alternatives.join('|')})`;
})();

const assert_grammar = (grammar: ListPageCursorGrammar): void => {
	if (grammar.tags.length === 0) throw new Error('a list page cursor grammar names no tag');
	for (const tag of grammar.tags) {
		if (!LIST_PAGE_CURSOR_TAG_REGEX.test(tag)) {
			throw new Error(`a list page cursor tag is off the tag grammar: ${JSON.stringify(tag)}`);
		}
	}
};

/**
 * A list's cursor grammar as a regex, capturing the tag, the micros
 * (`LIST_PAGE_MICROS_PATTERN`, its range included) and the id.
 *
 * @param grammar - the list's tags and id kind
 */
export const list_page_cursor_regex = (grammar: ListPageCursorGrammar): RegExp => {
	assert_grammar(grammar);
	return new RegExp(
		`^${LIST_PAGE_CURSOR_VERSION}\\.(${grammar.tags.join('|')})\\.(${LIST_PAGE_MICROS_PATTERN})\\.(${ID_PATTERN[grammar.id_kind]})$`
	);
};

/**
 * The longest cursor of a list: `v1.`, its longest tag, `.`, 18 digits, `.`,
 * and the id (96 for a session's digest under `session_cd`).
 *
 * @param grammar - the list's tags and id kind
 */
export const list_page_cursor_length_max = (grammar: ListPageCursorGrammar): number =>
	LIST_PAGE_CURSOR_VERSION.length +
	1 +
	Math.max(...grammar.tags.map((t) => t.length)) +
	1 +
	MICROS_DIGITS_MAX +
	1 +
	ID_LENGTH[grammar.id_kind];

const MICROS_REGEX = new RegExp(`^${LIST_PAGE_MICROS_PATTERN}$`);

/**
 * A list's cursor on the wire, refused at params validation when malformed:
 * off its length cap, or off its grammar (another list's tag, no tag, micros
 * past `LIST_PAGE_MICROS_MAX`). One pattern, so the JSON Schema carries the
 * whole rule.
 *
 * @param grammar - the list's tags and id kind
 */
export const list_page_cursor_schema = (grammar: ListPageCursorGrammar) =>
	pipe(
		bounded_string({ max: list_page_cursor_length_max(grammar) }),
		regex(list_page_cursor_regex(grammar))
	);

// the cast a cursor's id, bound as text, takes in the after-predicate
const ID_SQL_CAST: Record<ListPageIdKind, string> = { uuid: '::text::uuid', hash: '::text' };

/**
 * A page order's direction: `'desc'`, newest first (the default every list
 * pages in), or `'asc'`. Twin of the Rust `ListPageDirection`.
 */
export type ListPageDirection = 'asc' | 'desc';

/** A position in a list: a row's `created_at` in microseconds since the epoch, and its id. */
export interface ListPagePosition {
	/** Decimal digits, so no driver's integer handling touches them. */
	micros: string;
	id: string;
}

/**
 * Mint the cursor for a position under a tag. Twin of the Rust
 * `ListPagePosition::encode`.
 *
 * @param position - the last row of a page
 * @param tag - the list's tag for the page's order
 * @throws Error - when the position's micros are outside `0..=LIST_PAGE_MICROS_MAX`
 *   (a row whose sort key is before 1970 or past 9999, reachable only by
 *   data written by hand): no cursor could carry it back, so the page fails
 *   loudly rather than end early or repeat
 */
export const encode_list_page_cursor = (position: ListPagePosition, tag: string): string => {
	if (!MICROS_REGEX.test(position.micros)) {
		throw new Error(
			`a list row's sort key is outside the cursor range: ${position.micros} microseconds`
		);
	}
	return `${LIST_PAGE_CURSOR_VERSION}.${tag}.${position.micros}.${position.id}`;
};

/** A parsed cursor: the tag it names, one of its grammar's, and its position. */
export interface ListPageCursorParsed {
	tag: string;
	position: ListPagePosition;
}

/**
 * Read a cursor, or `null` when it isn't one of `grammar`'s: a tag of its, a
 * micros within range, an id of its kind. Twin of the Rust
 * `ListPageCursorGrammar::parse`.
 *
 * @param cursor - a cursor from the wire
 * @param grammar - the list's tags and id kind
 */
export const parse_list_page_cursor = (
	cursor: string,
	grammar: ListPageCursorGrammar
): ListPageCursorParsed | null => {
	if (cursor.length > list_page_cursor_length_max(grammar)) return null;
	const match = list_page_cursor_regex(grammar).exec(cursor);
	if (!match) return null;
	return { tag: match[1]!, position: { micros: match[2]!, id: match[3]! } };
};

/**
 * A page of a list: up to `limit` items, and the cursor for the next page,
 * `null` on the last.
 *
 * @param item - the item schema
 * @param cursor - the list's cursor schema (`list_page_cursor_schema`)
 */
export const list_page_output = <T extends AnySchema, C extends AnySchema>(
	item: T,
	cursor: C
): ObjectSchema<{
	items: ArraySchema<T>;
	next_cursor: NullableSchema<C>;
}> => object({ items: array(item), next_cursor: nullable(cursor) });

/** A page of `T`, `list_page_output`'s shape. */
export interface ListPage<T> {
	items: Array<T>;
	next_cursor: string | null;
}

/**
 * The column a paged query selects as `page_micros` over a sort key: the
 * key, a `timestamptz` expression, in microseconds since the epoch, as text.
 *
 * @param key - the sort key's SQL expression
 */
export const list_page_key_micros_sql = (key: string): string =>
	`(extract(epoch FROM ${key}) * 1000000)::bigint::text`;

/**
 * The column a paged query selects as `page_micros`: the row's `created_at`
 * in microseconds since the epoch, as text.
 *
 * @param alias - the paged table's alias
 */
export const list_page_micros_sql = (alias: string): string =>
	list_page_key_micros_sql(`${alias}.created_at`);

/**
 * A page order over a sort key, the id breaking ties in the same direction.
 *
 * @param key - the sort key's SQL expression
 * @param id - the id column's SQL expression
 * @param direction - the order's direction
 */
export const list_page_key_order_sql = (
	key: string,
	id: string,
	direction: ListPageDirection
): string => {
	const dir = direction === 'asc' ? 'ASC' : 'DESC';
	return `${key} ${dir}, ${id} ${dir}`;
};

/**
 * The page order: newest first, the id breaking ties.
 *
 * @param alias - the paged table's alias
 */
export const list_page_order_sql = (alias: string): string =>
	list_page_key_order_sql(`${alias}.created_at`, `${alias}.id`, 'desc');

/**
 * The predicate admitting the rows after a cursor's position in
 * `list_page_key_order_sql`'s order over the same key, id, and direction.
 *
 * @param key - the sort key's SQL expression
 * @param id - the id column's SQL expression
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 * @param id_param - the 1-based placeholder bound to the position's `id`
 * @param id_kind - the paged table's id kind, which fixes the id's cast
 * @param direction - the order's direction
 */
export const list_page_key_after_sql = (
	key: string,
	id: string,
	micros_param: number,
	id_param: number,
	id_kind: ListPageIdKind,
	direction: ListPageDirection
): string => {
	const op = direction === 'asc' ? '>' : '<';
	const at = `('1970-01-01T00:00:00Z'::timestamptz + $${micros_param}::bigint * interval '1 microsecond')`;
	return `(${key} ${op} ${at} OR (${key} = ${at} AND ${id} ${op} $${id_param}${ID_SQL_CAST[id_kind]}))`;
};

/**
 * The predicate admitting the rows after a cursor's position in
 * `list_page_order_sql`'s order.
 *
 * @param alias - the paged table's alias
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 * @param id_param - the 1-based placeholder bound to the position's `id`
 * @param id_kind - the paged table's id kind, which fixes the id's cast
 */
export const list_page_after_sql = (
	alias: string,
	micros_param: number,
	id_param: number,
	id_kind: ListPageIdKind
): string =>
	list_page_key_after_sql(
		`${alias}.created_at`,
		`${alias}.id`,
		micros_param,
		id_param,
		id_kind,
		'desc'
	);

/** A row a paged query read: its `page_micros` column and its id, beside the rest. */
export interface ListPageRow {
	page_micros: string;
	id: string;
}

/**
 * Build a page from the rows a query read with `LIMIT limit + 1`: the first
 * `limit` become the items, and a row past them means there's a next page,
 * which starts after the last item. Twin of the Rust `to_list_page`.
 *
 * @param rows - the rows, in the page's order, at most `limit + 1`
 * @param limit - the page size the caller asked for
 * @param to_item - maps a row to its wire item
 * @param tag - the list's tag for the page's order, which the next cursor names
 * @throws Error - when the next cursor's row is outside the cursor range (`encode_list_page_cursor`)
 */
export const to_list_page = <R extends ListPageRow, T>(
	rows: ReadonlyArray<R>,
	limit: number,
	to_item: (row: R) => T,
	tag: string
): ListPage<T> => {
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(to_item),
		next_cursor:
			rows.length > limit && last
				? encode_list_page_cursor({ micros: last.page_micros, id: last.id }, tag)
				: null
	};
};
