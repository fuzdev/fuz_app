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
 * A list keyed by a natural key carries it in place of the position
 * (`ListPageNaturalKind`): a relation list's forward cursor is
 * `v1.<tag>.<key>` (a member's `position`, a field's `name`), and its reverse
 * cursor, over edges that have no id of their own, is
 * `v1.<tag>.<micros>.<id>.<key>`: the edge row's `created_at`, the far end's
 * id, and the edge's key. Neither natural grammar admits a `.`, so every segment
 * is carried raw. Those lists read and mint through the `*_key_*` forms.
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
	type ObjectSchema,
	type PipeSchema,
	type string
} from '@fuzdev/fuz_schema/schema.ts';

import { FRACTIONAL_INDEX_LENGTH_MAX } from '@fuzdev/fuz_util/fractional_index.ts';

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

/**
 * The natural key a cursor ends in, for a list keyed by it: `'position'`, a
 * cell member's fractional-index position (`[0-9A-Za-z]`, 1 to
 * `FRACTIONAL_INDEX_LENGTH_MAX` characters, compared bytewise), or `'name'`,
 * a cell field's name (`[a-z][a-z0-9_]{0,63}`, the `CELL_FIELD_NAME_REGEX`
 * grammar). Neither admits the cursor's `.` separator, so the key is carried
 * raw. Twin of the Rust `ListPageNaturalKind`.
 */
export type ListPageNaturalKind = 'position' | 'name';

/** A cursor tag's grammar: the list's name, `_`, and the order's two letters. */
export const LIST_PAGE_CURSOR_TAG_REGEX = /^[a-z]+_[a-z]{2}$/;

/**
 * A list's cursor grammar: the tags it mints, one per order it serves, and
 * what follows the tag. A cursor is well-formed on the list only when it
 * names one of these tags. Twin of the Rust `ListPageCursorGrammar`.
 *
 * - `id_kind` alone: `<micros>.<id>`, a row's sort key and id (`cell_list`).
 * - `natural_kind` alone (`id_kind: null`): `<key>`, a list in its natural key's
 *   order (a forward relation list).
 * - both: `<micros>.<id>.<key>`, an edge with no id of its own, in the order
 *   of its `created_at`, its far end's id, then its key (a reverse relation
 *   list).
 */
export interface ListPageCursorGrammar {
	readonly tags: ReadonlyArray<string>;
	readonly id_kind: ListPageIdKind | null;
	readonly natural_kind?: ListPageNaturalKind;
}

const ID_PATTERN: Record<ListPageIdKind, string> = {
	uuid: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
	hash: '[0-9a-f]{64}'
};

const ID_LENGTH: Record<ListPageIdKind, number> = { uuid: 36, hash: 64 };

/** The longest cell field name, `CELL_FIELD_NAME_REGEX`'s cap. */
const FIELD_NAME_LENGTH_MAX = 64;

const KEY_PATTERN: Record<ListPageNaturalKind, string> = {
	position: `[0-9A-Za-z]{1,${FRACTIONAL_INDEX_LENGTH_MAX}}`,
	name: `[a-z][a-z0-9_]{0,${FIELD_NAME_LENGTH_MAX - 1}}`
};

const KEY_LENGTH: Record<ListPageNaturalKind, number> = {
	position: FRACTIONAL_INDEX_LENGTH_MAX,
	name: FIELD_NAME_LENGTH_MAX
};

const KEY_REGEX: Record<ListPageNaturalKind, RegExp> = {
	position: new RegExp(`^${KEY_PATTERN.position}$`),
	name: new RegExp(`^${KEY_PATTERN.name}$`)
};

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
	if (grammar.id_kind === null && grammar.natural_kind === undefined) {
		throw new Error('a list page cursor grammar names neither an id kind nor a natural kind');
	}
	for (const tag of grammar.tags) {
		if (!LIST_PAGE_CURSOR_TAG_REGEX.test(tag)) {
			throw new Error(`a list page cursor tag is off the tag grammar: ${JSON.stringify(tag)}`);
		}
	}
};

// the regex source of what follows a grammar's tag, capturing the micros and
// id when it has an id kind and the key when it has a natural kind
const tail_pattern = (grammar: ListPageCursorGrammar): string => {
	const parts: Array<string> = [];
	if (grammar.id_kind !== null) {
		parts.push(`(${LIST_PAGE_MICROS_PATTERN})`, `(${ID_PATTERN[grammar.id_kind]})`);
	}
	if (grammar.natural_kind !== undefined) parts.push(`(${KEY_PATTERN[grammar.natural_kind]})`);
	return parts.join('\\.');
};

/**
 * A list's cursor grammar as a regex, capturing the tag, then the micros
 * (`LIST_PAGE_MICROS_PATTERN`, its range included) and the id when the
 * grammar has an id kind, then the key when it has a natural kind.
 *
 * @param grammar - the list's tags and tail
 */
export const list_page_cursor_regex = (grammar: ListPageCursorGrammar): RegExp => {
	assert_grammar(grammar);
	return new RegExp(
		`^${LIST_PAGE_CURSOR_VERSION}\\.(${grammar.tags.join('|')})\\.${tail_pattern(grammar)}$`
	);
};

/**
 * The longest cursor of a list: `v1.`, its longest tag, then `.` and each
 * segment at its longest — 18 digits and the id for an id kind (96 for a
 * session's digest under `session_cd`), the key for a natural kind.
 *
 * @param grammar - the list's tags and tail
 */
export const list_page_cursor_length_max = (grammar: ListPageCursorGrammar): number =>
	LIST_PAGE_CURSOR_VERSION.length +
	1 +
	Math.max(...grammar.tags.map((t) => t.length)) +
	(grammar.id_kind !== null ? 1 + MICROS_DIGITS_MAX + 1 + ID_LENGTH[grammar.id_kind] : 0) +
	(grammar.natural_kind !== undefined ? 1 + KEY_LENGTH[grammar.natural_kind] : 0);

const MICROS_REGEX = new RegExp(`^${LIST_PAGE_MICROS_PATTERN}$`);

/**
 * A list's cursor on the wire, refused at params validation when malformed:
 * off its length cap, or off its grammar (another list's tag, no tag, micros
 * past `LIST_PAGE_MICROS_MAX`). One pattern, so the JSON Schema carries the
 * whole rule. A verb that reads a list both ways (a relation list, forward and
 * reverse) passes both grammars and takes a cursor of either, its handler
 * refusing one of the other direction.
 *
 * @param grammars - the list's grammar, or each of a verb's
 */
export const list_page_cursor_schema = (
	grammars: ListPageCursorGrammar | ReadonlyArray<ListPageCursorGrammar>
): PipeSchema<string, PipeSchema<string, typeof string>> => {
	const all: ReadonlyArray<ListPageCursorGrammar> = Array.isArray(grammars)
		? grammars
		: [grammars as ListPageCursorGrammar];
	const sources = all.map((g) => list_page_cursor_regex(g).source);
	return pipe(
		bounded_string({ max: Math.max(...all.map(list_page_cursor_length_max)) }),
		regex(sources.length === 1 ? new RegExp(sources[0]!) : new RegExp(sources.join('|')))
	);
};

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
 * micros within range, an id of its kind. A grammar with a natural kind reads
 * through `parse_list_page_natural_cursor`, and here reads nothing. Twin of the
 * Rust `ListPageCursorGrammar::parse`.
 *
 * @param cursor - a cursor from the wire
 * @param grammar - the list's tags and id kind
 */
export const parse_list_page_cursor = (
	cursor: string,
	grammar: ListPageCursorGrammar
): ListPageCursorParsed | null => {
	if (grammar.id_kind === null || grammar.natural_kind !== undefined) return null;
	if (cursor.length > list_page_cursor_length_max(grammar)) return null;
	const match = list_page_cursor_regex(grammar).exec(cursor);
	if (!match) return null;
	return { tag: match[1]!, position: { micros: match[2]!, id: match[3]! } };
};

/**
 * Read a cursor the list's wire schema (`list_page_cursor_schema`) already
 * admitted. That it parses is an invariant: one that doesn't is a bug between
 * the schema and the grammar, so it throws rather than read as the first page.
 *
 * @param cursor - a cursor the schema admitted
 * @param grammar - the grammar the schema was built from
 * @throws Error - when the cursor doesn't parse
 */
export const parse_list_page_cursor_admitted = (
	cursor: string,
	grammar: ListPageCursorGrammar
): ListPageCursorParsed => {
	const parsed = parse_list_page_cursor(cursor, grammar);
	if (parsed === null) {
		throw new Error(
			`a list cursor its schema admitted does not parse (tags ${grammar.tags.join(', ')})`
		);
	}
	return parsed;
};

/**
 * A position in a list keyed by a natural key (`ListPageNaturalKind`): the key,
 * and for an edge list the edge's `created_at` in micros and its far end's
 * id ahead of it. Twin of the Rust `ListPageNaturalPosition`.
 */
export interface ListPageNaturalPosition {
	/** The edge's micros and far end's id, `null` for a list keyed by the key alone. */
	edge: ListPagePosition | null;
	key: string;
}

/** A parsed natural cursor: the tag it names, one of its grammar's, and its position. */
export interface ListPageNaturalCursorParsed {
	tag: string;
	position: ListPageNaturalPosition;
}

/**
 * Mint the cursor for a natural position under a tag. Twin of the Rust
 * `ListPageNaturalPosition::encode`.
 *
 * @param position - the last row of a page
 * @param tag - the list's tag for the page's order
 * @param natural_kind - the list's natural kind
 * @throws Error - when the key is off its kind's grammar, or the edge's micros
 *   are outside `0..=LIST_PAGE_MICROS_MAX` (a row written by hand, past the
 *   wire's checks): no cursor could carry it back, so the page fails loudly
 */
export const encode_list_page_natural_cursor = (
	position: ListPageNaturalPosition,
	tag: string,
	natural_kind: ListPageNaturalKind
): string => {
	if (!KEY_REGEX[natural_kind].test(position.key)) {
		throw new Error(
			`a list row's ${natural_kind} is off the cursor grammar: ${JSON.stringify(position.key)}`
		);
	}
	return position.edge === null
		? `${LIST_PAGE_CURSOR_VERSION}.${tag}.${position.key}`
		: `${encode_list_page_cursor(position.edge, tag)}.${position.key}`;
};

/**
 * Read a natural cursor, or `null` when it isn't one of `grammar`'s, or the
 * grammar has no natural kind. Twin of the Rust `ListPageCursorGrammar::parse_natural`.
 *
 * @param cursor - a cursor from the wire
 * @param grammar - the list's tags and tail
 */
export const parse_list_page_natural_cursor = (
	cursor: string,
	grammar: ListPageCursorGrammar
): ListPageNaturalCursorParsed | null => {
	if (grammar.natural_kind === undefined) return null;
	if (cursor.length > list_page_cursor_length_max(grammar)) return null;
	const match = list_page_cursor_regex(grammar).exec(cursor);
	if (!match) return null;
	return grammar.id_kind === null
		? { tag: match[1]!, position: { edge: null, key: match[2]! } }
		: {
				tag: match[1]!,
				position: { edge: { micros: match[2]!, id: match[3]! }, key: match[4]! }
			};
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

/**
 * Build a page of a list keyed by a natural key from the rows a query read
 * with `LIMIT limit + 1`: `to_list_page`'s rule, the next cursor minted from
 * the last item's row by `encode_list_page_natural_cursor`. Twin of the Rust
 * `to_list_page_natural`.
 *
 * @param rows - the rows, in the page's order, at most `limit + 1`
 * @param limit - the page size the caller asked for
 * @param to_item - maps a row to its wire item
 * @param to_position - a row's position in the list
 * @param tag - the cursor's tag, the list and its order
 * @param natural_kind - the key's kind
 * @throws Error - when the next cursor's row mints none
 */
export const to_list_page_natural = <R, T>(
	rows: ReadonlyArray<R>,
	limit: number,
	to_item: (row: R) => T,
	to_position: (row: R) => ListPageNaturalPosition,
	tag: string,
	natural_kind: ListPageNaturalKind
): ListPage<T> => {
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(to_item),
		next_cursor:
			rows.length > limit && last !== undefined
				? encode_list_page_natural_cursor(to_position(last), tag, natural_kind)
				: null
	};
};

/**
 * A natural key's SQL compared bytewise, `COLLATE "C"`, as a fractional-index
 * position and the twins' engines need: a database's own collation
 * (`en_US.UTF-8`) sorts `a` before `B`, which misorders a position and would
 * order the two spines' engines differently. `cell_member.position` carries
 * `COLLATE "C"` on its column, so a read of it alone needs none of this and
 * keeps its index; a name and an edge list's composite order still do. Twin of
 * the Rust `list_page_natural_collate_sql`.
 *
 * @param key - the key column's SQL expression
 */
export const list_page_natural_collate_sql = (key: string): string => `${key} COLLATE "C"`;

/**
 * The predicate admitting the rows after a natural cursor's position: for a list
 * keyed by its key alone, `key > $key` bytewise; for an edge list, the rows
 * after `(created_at, far id, key)` in `list_page_natural_order_sql`'s order.
 * Twin of the Rust `list_page_natural_after_sql`.
 *
 * @param columns - the edge's `created_at` and far-end id SQL (for an edge list) and its key's
 * @param params - the 1-based placeholders: the edge's micros and id (for an edge list) and the key
 * @param direction - the order's direction
 */
export const list_page_natural_after_sql = (
	columns: { created_at?: string; id?: string; key: string },
	params: { micros?: number; id?: number; key: number },
	direction: ListPageDirection
): string => {
	const op = direction === 'asc' ? '>' : '<';
	const key_after = `${list_page_natural_collate_sql(columns.key)} ${op} $${params.key}`;
	if (columns.created_at === undefined || columns.id === undefined) return `(${key_after})`;
	if (params.micros === undefined || params.id === undefined) {
		throw new Error('an edge list position binds its micros and id');
	}
	const at = `('1970-01-01T00:00:00Z'::timestamptz + $${params.micros}::bigint * interval '1 microsecond')`;
	const id_param = `$${params.id}::text::uuid`;
	return `(${columns.created_at} ${op} ${at} OR (${columns.created_at} = ${at} AND (${columns.id} ${op} ${id_param} OR (${columns.id} = ${id_param} AND ${key_after}))))`;
};

/**
 * An edge list's page order: the edge's `created_at`, its far end's id, then
 * its key bytewise, all in one direction. Twin of the Rust
 * `list_page_natural_order_sql`.
 *
 * @param created_at - the edge's `created_at` SQL
 * @param id - the far end's id SQL
 * @param key - the edge's key SQL
 * @param direction - the order's direction
 */
export const list_page_natural_order_sql = (
	created_at: string,
	id: string,
	key: string,
	direction: ListPageDirection
): string => {
	const dir = direction === 'asc' ? 'ASC' : 'DESC';
	return `${created_at} ${dir}, ${id} ${dir}, ${list_page_natural_collate_sql(key)} ${dir}`;
};
