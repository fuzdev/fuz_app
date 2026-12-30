/**
 * Keyset paging: one page shape for every find that pages by cursor.
 *
 * A paged find verb takes `{limit?, cursor?}` and answers `{rows, next_cursor}`,
 * each page after the last row of the one before. The order is the find's own: a
 * timestamp in either direction with the id breaking ties, or a natural key.
 * Unlike an offset, a row inserted or deleted between two fetches doesn't shift the
 * next page.
 *
 * The cursor is server-minted and opaque by contract:
 * `v1.<tag>.<micros>.<id>`. The tag names the find and the order the page is
 * in, `<name>_<order>` (`invite_cd`, `cell_ua`), the order its sort field's
 * initial and its direction's (`cd` for `created_at` newest first); the
 * micros are the last row's sort key in microseconds since the epoch, within
 * `0..=FIND_PAGE_MICROS_MAX`; the id is the last row's, in the canonical form of
 * the table's id kind (`FindPageIdKind`). Each find declares its tags and id kind
 * in a `FindPageCursorGrammar` and reads only its own. Tags are unique across finds
 * (the find-paging census holds it), so no find's cursor is well-formed on another.
 *
 * A cursor is a position only: authorization stays in each query's `WHERE`, so a
 * forged one reads nothing the caller couldn't page to. A malformed cursor is
 * refused at params validation (`find_page_cursor_schema`); a find ordered
 * more than one way refuses a cursor of another of its orders in its handler.
 *
 * The cursor of a find keyed by a natural key (`FindPageNaturalKind`) carries the
 * key in place of the micros and id, or after them (`FindPageCursorGrammar`). Those
 * finds read and mint through the `*_natural*` functions.
 *
 * Twin of the Rust `fuz_db/src/find_page.rs`: the cursor grammar and the page shape
 * are the same, and a cursor minted by either reads on the other.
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
export const FIND_PAGE_CURSOR_VERSION = 'v1';

/**
 * The largest micros a cursor carries: 9999-12-31T23:59:59.999999Z, the last
 * instant an ISO 8601 year of four digits names, as decimal digits. A larger
 * one is refused at parse, and a row past it can't mint a cursor
 * (`encode_find_page_cursor`).
 */
export const FIND_PAGE_MICROS_MAX = '253402300799999999';

/**
 * The kind of id a paged table keys its rows by, which fixes the cursor's id
 * grammar and the SQL type the id is cast to: `'uuid'` (canonical lowercase
 * hyphenated, cast to `uuid`) or `'hash'` (64 lowercase hex digits, a
 * session's token digest, compared as `text`).
 */
export type FindPageIdKind = 'uuid' | 'hash';

/**
 * The natural key a cursor ends in, for a find keyed by it: `'position'`, a
 * cell item's fractional-index position (`[0-9A-Za-z]`, 1 to
 * `FRACTIONAL_INDEX_LENGTH_MAX` characters, compared bytewise), or `'name'`,
 * a cell field's name (`[a-z][a-z0-9_]{0,63}`, the `CELL_FIELD_NAME_REGEX`
 * grammar). Neither admits the cursor's `.` separator, so the key is carried
 * raw.
 */
export type FindPageNaturalKind = 'position' | 'name';

/** A cursor tag's grammar: the find's name, `_`, and the order's two letters. */
export const FIND_PAGE_CURSOR_TAG_REGEX = /^[a-z]+_[a-z]{2}$/;

/**
 * A find's cursor grammar: the tags it mints, one per order it serves, and
 * what follows the tag. A cursor is well-formed on the find only when it
 * names one of these tags.
 *
 * - `id_kind` alone: `<micros>.<id>`, a row's sort key and id (`cell_find`).
 * - `natural_kind` alone (`id_kind: null`): `<key>`, a find in its natural key's
 *   order (a forward relation find).
 * - both: `<micros>.<id>.<key>`, an edge with no id of its own, in the order
 *   of its `created_at`, its far end's id, then its key (a reverse relation
 *   find).
 */
export interface FindPageCursorGrammar {
	readonly tags: ReadonlyArray<string>;
	readonly id_kind: FindPageIdKind | null;
	readonly natural_kind?: FindPageNaturalKind;
}

const ID_PATTERN: Record<FindPageIdKind, string> = {
	uuid: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
	hash: '[0-9a-f]{64}'
};

const ID_LENGTH: Record<FindPageIdKind, number> = { uuid: 36, hash: 64 };

/** The longest cell field name, `CELL_FIELD_NAME_REGEX`'s cap. */
const FIELD_NAME_LENGTH_MAX = 64;

const KEY_PATTERN: Record<FindPageNaturalKind, string> = {
	position: `[0-9A-Za-z]{1,${FRACTIONAL_INDEX_LENGTH_MAX}}`,
	name: `[a-z][a-z0-9_]{0,${FIELD_NAME_LENGTH_MAX - 1}}`
};

const KEY_LENGTH: Record<FindPageNaturalKind, number> = {
	position: FRACTIONAL_INDEX_LENGTH_MAX,
	name: FIELD_NAME_LENGTH_MAX
};

const KEY_REGEX: Record<FindPageNaturalKind, RegExp> = {
	position: new RegExp(`^${KEY_PATTERN.position}$`),
	name: new RegExp(`^${KEY_PATTERN.name}$`)
};

/** The most digits a cursor's micros take, `FIND_PAGE_MICROS_MAX`'s. */
const MICROS_DIGITS_MAX = FIND_PAGE_MICROS_MAX.length;

const digit_range = (low: number, high: number): string =>
	low === high ? String(low) : `[${low}-${high}]`;

/**
 * The micros grammar as a regex source: `0`, or a decimal integer with no
 * leading zero up to `FIND_PAGE_MICROS_MAX`, the range spelled out digit by
 * digit so the JSON Schema `pattern` carries it whole.
 */
export const FIND_PAGE_MICROS_PATTERN: string = (() => {
	const max = FIND_PAGE_MICROS_MAX;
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

const assert_grammar = (grammar: FindPageCursorGrammar): void => {
	if (grammar.tags.length === 0) throw new Error('a find page cursor grammar names no tag');
	if (grammar.id_kind === null && grammar.natural_kind === undefined) {
		throw new Error('a find page cursor grammar names neither an id kind nor a natural kind');
	}
	for (const tag of grammar.tags) {
		if (!FIND_PAGE_CURSOR_TAG_REGEX.test(tag)) {
			throw new Error(`a find page cursor tag is off the tag grammar: ${JSON.stringify(tag)}`);
		}
	}
};

// the regex source of what follows a grammar's tag, capturing the micros and
// id when it has an id kind and the key when it has a natural kind
const tail_pattern = (grammar: FindPageCursorGrammar): string => {
	const parts: Array<string> = [];
	if (grammar.id_kind !== null) {
		parts.push(`(${FIND_PAGE_MICROS_PATTERN})`, `(${ID_PATTERN[grammar.id_kind]})`);
	}
	if (grammar.natural_kind !== undefined) parts.push(`(${KEY_PATTERN[grammar.natural_kind]})`);
	return parts.join('\\.');
};

/**
 * A find's cursor grammar as a regex, capturing the tag, then the micros
 * (`FIND_PAGE_MICROS_PATTERN`, its range included) and the id when the
 * grammar has an id kind, then the key when it has a natural kind.
 *
 * @throws Error when the grammar names no tag, a tag off `FIND_PAGE_CURSOR_TAG_REGEX`, or neither kind
 */
export const find_page_cursor_regex = (grammar: FindPageCursorGrammar): RegExp => {
	assert_grammar(grammar);
	return new RegExp(
		`^${FIND_PAGE_CURSOR_VERSION}\\.(${grammar.tags.join('|')})\\.${tail_pattern(grammar)}$`
	);
};

/**
 * The longest cursor of a find: `v1.`, its longest tag, then `.` and each
 * segment at its longest — 18 digits and the id for an id kind, the key for a
 * natural kind.
 */
export const find_page_cursor_length_max = (grammar: FindPageCursorGrammar): number =>
	FIND_PAGE_CURSOR_VERSION.length +
	1 +
	Math.max(...grammar.tags.map((t) => t.length)) +
	(grammar.id_kind !== null ? 1 + MICROS_DIGITS_MAX + 1 + ID_LENGTH[grammar.id_kind] : 0) +
	(grammar.natural_kind !== undefined ? 1 + KEY_LENGTH[grammar.natural_kind] : 0);

const MICROS_REGEX = new RegExp(`^${FIND_PAGE_MICROS_PATTERN}$`);

/**
 * A find's cursor on the wire, refused at params validation when malformed:
 * off its length cap, or off its grammar (another find's tag, no tag, micros
 * past `FIND_PAGE_MICROS_MAX`). One pattern, so the JSON Schema carries the
 * whole rule. A verb that reads both ways (a relation find, forward and
 * reverse) passes both grammars and takes a cursor of either, its handler
 * refusing one of the other direction.
 *
 * @param grammars - the find's grammar, or each of a verb's
 */
export const find_page_cursor_schema = (
	grammars: FindPageCursorGrammar | ReadonlyArray<FindPageCursorGrammar>
): PipeSchema<string, PipeSchema<string, typeof string>> => {
	const all: ReadonlyArray<FindPageCursorGrammar> = Array.isArray(grammars)
		? grammars
		: [grammars as FindPageCursorGrammar];
	const sources = all.map((g) => find_page_cursor_regex(g).source);
	return pipe(
		bounded_string({ max: Math.max(...all.map(find_page_cursor_length_max)) }),
		regex(sources.length === 1 ? new RegExp(sources[0]!) : new RegExp(sources.join('|')))
	);
};

// the cast a cursor's id, bound as text, takes in the after-predicate
const ID_SQL_CAST: Record<FindPageIdKind, string> = { uuid: '::text::uuid', hash: '::text' };

export type FindPageDirection = 'asc' | 'desc';

/**
 * A position in a find's order: a row's sort key, a timestamp in microseconds since the
 * epoch, and its id.
 */
export interface FindPagePosition {
	/** Decimal digits, so no driver's integer handling touches them. */
	micros: string;
	id: string;
}

/**
 * Mint the cursor for a position under a tag. Twin of the Rust
 * `FindPagePosition::encode`.
 *
 * @param position - the last row of a page
 * @param tag - the find's tag for the page's order
 * @throws Error when the position's micros are outside `0..=FIND_PAGE_MICROS_MAX`
 *   (a row whose sort key is before 1970 or past 9999, reachable only by
 *   data written by hand): no cursor could carry it back, so the page fails
 *   loudly rather than end early or repeat
 */
export const encode_find_page_cursor = (position: FindPagePosition, tag: string): string => {
	if (!MICROS_REGEX.test(position.micros)) {
		throw new Error(
			`a find row's sort key is outside the cursor range: ${position.micros} microseconds`
		);
	}
	return `${FIND_PAGE_CURSOR_VERSION}.${tag}.${position.micros}.${position.id}`;
};

/** A parsed cursor: the tag it names, one of its grammar's, and its position. */
export interface FindPageCursorParsed {
	tag: string;
	position: FindPagePosition;
}

/**
 * Read a cursor, or `null` when it isn't one of `grammar`'s. Also `null` for every
 * cursor of a grammar with a natural kind, which `parse_find_page_natural_cursor`
 * reads. Twin of the Rust `FindPageCursorGrammar::parse`.
 */
export const parse_find_page_cursor = (
	cursor: string,
	grammar: FindPageCursorGrammar
): FindPageCursorParsed | null => {
	if (grammar.id_kind === null || grammar.natural_kind !== undefined) return null;
	if (cursor.length > find_page_cursor_length_max(grammar)) return null;
	const match = find_page_cursor_regex(grammar).exec(cursor);
	if (!match) return null;
	return { tag: match[1]!, position: { micros: match[2]!, id: match[3]! } };
};

/**
 * Read a cursor the find's wire schema (`find_page_cursor_schema`) already
 * admitted. That it parses is an invariant: one that doesn't is a bug between
 * the schema and the grammar, so it throws rather than read as the first page.
 *
 * @param cursor - a cursor the schema admitted
 * @param grammar - the grammar the schema was built from
 * @throws Error when the cursor doesn't parse
 */
export const parse_find_page_cursor_admitted = (
	cursor: string,
	grammar: FindPageCursorGrammar
): FindPageCursorParsed => {
	const parsed = parse_find_page_cursor(cursor, grammar);
	if (parsed === null) {
		throw new Error(
			`a find cursor its schema admitted does not parse (tags ${grammar.tags.join(', ')})`
		);
	}
	return parsed;
};

/**
 * A position in a find keyed by a natural key (`FindPageNaturalKind`): the key,
 * and for an edge find the edge's `created_at` in micros and its far end's
 * id ahead of it.
 */
export interface FindPageNaturalPosition {
	/** The edge's micros and far end's id, `null` for a find keyed by the key alone. */
	edge: FindPagePosition | null;
	key: string;
}

/** A parsed natural cursor: the tag it names, one of its grammar's, and its position. */
export interface FindPageNaturalCursorParsed {
	tag: string;
	position: FindPageNaturalPosition;
}

/**
 * Mint the cursor for a natural position under a tag. Twin of the Rust
 * `FindPageNaturalPosition::encode`.
 *
 * @param position - the last row of a page
 * @param tag - the find's tag for the page's order
 * @throws Error when the key is off its kind's grammar, or the edge's micros
 *   are outside `0..=FIND_PAGE_MICROS_MAX` (a row written by hand, past the
 *   wire's checks): no cursor could carry it back, so the page fails loudly
 */
export const encode_find_page_natural_cursor = (
	position: FindPageNaturalPosition,
	tag: string,
	natural_kind: FindPageNaturalKind
): string => {
	if (!KEY_REGEX[natural_kind].test(position.key)) {
		throw new Error(
			`a find row's ${natural_kind} is off the cursor grammar: ${JSON.stringify(position.key)}`
		);
	}
	return position.edge === null
		? `${FIND_PAGE_CURSOR_VERSION}.${tag}.${position.key}`
		: `${encode_find_page_cursor(position.edge, tag)}.${position.key}`;
};

/**
 * Read a natural cursor, or `null` when it isn't one of `grammar`'s, or the
 * grammar has no natural kind. Twin of the Rust `FindPageCursorGrammar::parse_natural`.
 */
export const parse_find_page_natural_cursor = (
	cursor: string,
	grammar: FindPageCursorGrammar
): FindPageNaturalCursorParsed | null => {
	if (grammar.natural_kind === undefined) return null;
	if (cursor.length > find_page_cursor_length_max(grammar)) return null;
	const match = find_page_cursor_regex(grammar).exec(cursor);
	if (!match) return null;
	return grammar.id_kind === null
		? { tag: match[1]!, position: { edge: null, key: match[2]! } }
		: {
				tag: match[1]!,
				position: { edge: { micros: match[2]!, id: match[3]! }, key: match[4]! }
			};
};

/**
 * A find's page: up to `limit` rows, and the cursor for the next page,
 * `null` on the last.
 *
 * @param row - the row schema
 * @param cursor - the find's cursor schema (`find_page_cursor_schema`)
 */
export const find_page_output = <T extends AnySchema, C extends AnySchema>(
	row: T,
	cursor: C
): ObjectSchema<{
	rows: ArraySchema<T>;
	next_cursor: NullableSchema<C>;
}> => object({ rows: array(row), next_cursor: nullable(cursor) });

/** A page of `T`, `find_page_output`'s shape. */
export interface FindPage<T> {
	rows: Array<T>;
	next_cursor: string | null;
}

/**
 * The SQL a paged query selects `AS page_micros` over a sort key: the key, a
 * `timestamptz` expression, in microseconds since the epoch, as text.
 *
 * @param key - the sort key's SQL expression
 */
export const find_page_key_micros_sql = (key: string): string =>
	`(extract(epoch FROM ${key}) * 1000000)::bigint::text`;

/**
 * The SQL a paged query selects `AS page_micros`: the row's `created_at` in
 * microseconds since the epoch, as text.
 *
 * @param alias - the paged table's alias
 */
export const find_page_micros_sql = (alias: string): string =>
	find_page_key_micros_sql(`${alias}.created_at`);

/**
 * The `ORDER BY` terms over a sort key, the id breaking ties in the same direction.
 *
 * @param key - the sort key's SQL expression
 * @param id - the id column's SQL expression
 */
export const find_page_key_order_sql = (
	key: string,
	id: string,
	direction: FindPageDirection
): string => {
	const dir = direction === 'asc' ? 'ASC' : 'DESC';
	return `${key} ${dir}, ${id} ${dir}`;
};

/**
 * The `ORDER BY` terms of a find paged newest first, the id breaking ties.
 *
 * @param alias - the paged table's alias
 */
export const find_page_order_sql = (alias: string): string =>
	find_page_key_order_sql(`${alias}.created_at`, `${alias}.id`, 'desc');

/**
 * The instant a cursor's micros name, as a `timestamptz` expression. The whole seconds
 * and the micros left over are added apart: PostgreSQL multiplies an interval by a double,
 * and a double doesn't hold every integer past 2^53, which is the year 2255 in micros.
 *
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 */
const find_page_instant_sql = (micros_param: number): string => {
	const micros = `$${micros_param}::bigint`;
	return `('1970-01-01T00:00:00Z'::timestamptz + ${micros} / 1000000 * interval '1 second' + ${micros} % 1000000 * interval '1 microsecond')`;
};

/**
 * The predicate admitting the rows after a cursor's position in
 * `find_page_key_order_sql`'s order over the same key, id, and direction.
 *
 * The bound stands before the `OR` so PostgreSQL can start a scan of an index on the key at
 * the position, where an `OR` alone can read every row before it.
 *
 * @param key - the sort key's SQL expression
 * @param id - the id column's SQL expression
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 * @param id_param - the 1-based placeholder bound to the position's `id`
 */
export const find_page_key_after_sql = (
	key: string,
	id: string,
	micros_param: number,
	id_param: number,
	id_kind: FindPageIdKind,
	direction: FindPageDirection
): string => {
	const op = direction === 'asc' ? '>' : '<';
	const at = find_page_instant_sql(micros_param);
	// The row-value comparison `(key, id) < ($1, $2)` spelled out: pglet has none. A row
	// within the bound and not past the instant is at it, and the `OR` doesn't say so again:
	// PostgreSQL would count the bound twice, and plan a page near the end for too few rows.
	return `(${key} ${op}= ${at} AND (${key} ${op} ${at} OR ${id} ${op} $${id_param}${ID_SQL_CAST[id_kind]}))`;
};

/**
 * The predicate admitting the rows after a cursor's position in
 * `find_page_order_sql`'s order.
 *
 * @param alias - the paged table's alias
 * @param micros_param - the 1-based placeholder bound to the position's `micros`
 * @param id_param - the 1-based placeholder bound to the position's `id`
 */
export const find_page_after_sql = (
	alias: string,
	micros_param: number,
	id_param: number,
	id_kind: FindPageIdKind
): string =>
	find_page_key_after_sql(
		`${alias}.created_at`,
		`${alias}.id`,
		micros_param,
		id_param,
		id_kind,
		'desc'
	);

/** A row a paged query read: its `page_micros` column and its id, beside the rest. */
export interface FindPageRow {
	page_micros: string;
	id: string;
}

/**
 * Build a page from the rows a query read with `LIMIT limit + 1`: the first
 * `limit` become the page's rows, and a row past them means there's a next page,
 * which starts after the last of them.
 *
 * @param rows - the rows, in the page's order, at most `limit + 1`
 * @param tag - the find's tag for the page's order, which the next cursor names
 * @throws Error when the next cursor's row is outside the cursor range (`encode_find_page_cursor`)
 */
export const to_find_page = <R extends FindPageRow, T>(
	rows: ReadonlyArray<R>,
	limit: number,
	to_row: (row: R) => T,
	tag: string
): FindPage<T> => {
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		rows: page.map(to_row),
		next_cursor:
			rows.length > limit && last
				? encode_find_page_cursor({ micros: last.page_micros, id: last.id }, tag)
				: null
	};
};

/**
 * Build a page of a find keyed by a natural key from the rows a query read
 * with `LIMIT limit + 1`: `to_find_page`'s rule, the next cursor minted from
 * the page's last row by `encode_find_page_natural_cursor`.
 *
 * @param rows - the rows, in the page's order, at most `limit + 1`
 * @param tag - the find's tag for the page's order, which the next cursor names
 * @throws Error when the next cursor's row mints none (`encode_find_page_natural_cursor`)
 */
export const to_find_page_natural = <R, T>(
	rows: ReadonlyArray<R>,
	limit: number,
	to_row: (row: R) => T,
	to_position: (row: R) => FindPageNaturalPosition,
	tag: string,
	natural_kind: FindPageNaturalKind
): FindPage<T> => {
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		rows: page.map(to_row),
		next_cursor:
			rows.length > limit && last !== undefined
				? encode_find_page_natural_cursor(to_position(last), tag, natural_kind)
				: null
	};
};

/**
 * A natural key's SQL compared bytewise, `COLLATE "C"`, as a fractional-index
 * position needs: a locale's collation (`en_US.UTF-8`) sorts `a` before `B`. On a
 * column declared `COLLATE "C"` it changes nothing.
 *
 * @param key - the key column's SQL expression
 */
export const find_page_natural_collate_sql = (key: string): string => `${key} COLLATE "C"`;

/**
 * The predicate admitting the rows after a natural cursor's position: for a find
 * keyed by its key alone, the keys after `$key` in `direction`'s order, bytewise;
 * for an edge find, the rows after `(created_at, far id, key)` in
 * `find_page_natural_order_sql`'s order, bounded as `find_page_key_after_sql` is.
 *
 * @param columns - the edge's `created_at` and far-end id SQL (for an edge find) and its key's
 * @param params - the 1-based placeholders: the edge's micros and id (for an edge find) and the key
 * @throws Error when `columns` names an edge and `params` has no `micros` or no `id`
 */
export const find_page_natural_after_sql = (
	columns: { created_at?: string; id?: string; key: string },
	params: { micros?: number; id?: number; key: number },
	direction: FindPageDirection
): string => {
	const op = direction === 'asc' ? '>' : '<';
	const key_after = `${find_page_natural_collate_sql(columns.key)} ${op} $${params.key}`;
	if (columns.created_at === undefined || columns.id === undefined) return `(${key_after})`;
	if (params.micros === undefined || params.id === undefined) {
		throw new Error('an edge find position binds its micros and id');
	}
	const at = find_page_instant_sql(params.micros);
	const id_param = `$${params.id}::text::uuid`;
	return `(${columns.created_at} ${op}= ${at} AND (${columns.created_at} ${op} ${at} OR ${columns.id} ${op} ${id_param} OR (${columns.id} = ${id_param} AND ${key_after})))`;
};

/**
 * An edge find's `ORDER BY` terms: the edge's `created_at`, its far end's id, then
 * its key bytewise, all in one direction.
 *
 * @param created_at - the edge's `created_at` SQL
 * @param id - the far end's id SQL
 * @param key - the edge's key SQL
 */
export const find_page_natural_order_sql = (
	created_at: string,
	id: string,
	key: string,
	direction: FindPageDirection
): string => {
	const dir = direction === 'asc' ? 'ASC' : 'DESC';
	return `${created_at} ${dir}, ${id} ${dir}, ${find_page_natural_collate_sql(key)} ${dir}`;
};
