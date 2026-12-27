import '../assert_dev_env.ts';

/**
 * The find-paging census: every find method a backend mounts (a name ending in
 * `_find`, `_testing_*` aside) is named in a paging table with its shape
 * (`FindPagingShape`), so an unbounded find can't land silently.
 *
 * A method that lists rows under another name, such as a `_history`, is declared in
 * the table by hand: the census can't tell it from a method that answers one thing,
 * so nothing fails until someone adds it.
 *
 * A consumer passes only its own table and inherits the spine's
 * (`SPINE_FIND_PAGING`), so each entry has one owner. No two finds share a
 * cursor tag (`FindPageCursorGrammar.tags`), inherited ones included, so no
 * find's cursor is well-formed on another.
 *
 * Runs over method names, so a manifest, a spec list, or a registry serves.
 * The Rust spine (`fuz_testing::find_paging_census`) runs the same rule with
 * an identical spine table; the lines are byte-identical, in the same order.
 *
 * @module
 */

import { has_reason } from './rate_limit_census.ts';

/**
 * How a find method pages:
 *
 * - `cursor` — the keyset page shape (`db/find_page.ts`): `{limit?, cursor?}`
 *   to `{rows, next_cursor}` under a tagged cursor, over a row's sort key and
 *   id or a natural key (an item `position`, a field `name`). The one shape a
 *   growing find converts to.
 * - `offset` — `limit` / `offset`, to convert: a row inserted or deleted
 *   between fetches shifts the next page, and an offset costs its depth.
 * - `natural_key` — a keyset on the find's own monotonic key carried as a
 *   plain input (an audit `seq`), with no tagged cursor.
 * - `capped` — the first N rows of the find's order, the rest unreachable; to
 *   convert, unless a narrower query reaches them.
 * - `unbounded` — every row at once, uncapped; to convert.
 * - `bounded` — bounded by construction (a per-account cap enforced at every
 *   write), so it needs no page.
 */
export type FindPagingShape =
	'cursor' | 'offset' | 'natural_key' | 'capped' | 'unbounded' | 'bounded';

/**
 * A paging entry, for a find method or another that lists rows: its shape, and why, for every shape but
 * `cursor`, and for `cursor` the tags its cursors carry.
 */
export interface FindPagingEntry {
	readonly shape: FindPagingShape;
	readonly reason?: string;
	readonly tags?: ReadonlyArray<string>;
}

/** The name suffix that makes a method a find method. */
export const FIND_PAGING_CENSUS_SUFFIX = '_find';

/** The method-name prefix of the testing backdoors, which the census skips. */
export const FIND_PAGING_CENSUS_SKIPPED_PREFIX = '_testing_';

/**
 * The spine's own find methods, and its lists of another name, and how each pages.
 * The Rust spine keeps an identical table.
 */
export const SPINE_FIND_PAGING: Readonly<Record<string, FindPagingEntry>> = {
	account_session_find: {
		shape: 'bounded',
		reason: "an account's live sessions, capped at DEFAULT_MAX_SESSIONS at every session creation"
	},
	account_token_find: {
		shape: 'bounded',
		reason: "an account's API tokens, capped at DEFAULT_MAX_TOKENS at every mint"
	},
	actor_search: {
		shape: 'capped',
		reason: 'a prefix search: the first matches by name, capped at ACTOR_SEARCH_LIMIT_MAX'
	},
	admin_account_find: { shape: 'offset', reason: 'limit and offset over every account' },
	admin_session_find: { shape: 'cursor', tags: ['session_cd'] },
	audit_log_find: {
		shape: 'offset',
		reason: 'limit and offset, with since_seq gap-fill for the audit stream'
	},
	audit_log_role_grant_history: {
		shape: 'offset',
		reason: 'limit and offset over the role_grant_create and role_grant_revoke events'
	},
	cell_audit_find: { shape: 'natural_key', reason: 'a keyset on the event seq (seq_before)' },
	cell_field_find: { shape: 'cursor', tags: ['field_na', 'field_ca'] },
	cell_find: { shape: 'cursor', tags: ['cell_cd', 'cell_ca', 'cell_ud', 'cell_ua'] },
	cell_grant_find: { shape: 'cursor', tags: ['grant_ca'] },
	cell_item_find: { shape: 'cursor', tags: ['item_pa', 'item_ca'] },
	invite_find: { shape: 'cursor', tags: ['invite_cd'] },
	role_grant_offer_find: {
		shape: 'unbounded',
		reason: "an account's pending offers, each expiring, none capped"
	},
	role_grant_offer_history: {
		shape: 'offset',
		reason: 'limit and offset over every offer to or from an account'
	}
};

export interface FindPagingCensusOptions {
	/** The backend's own entries; `{}` declares none. */
	readonly table: Readonly<Record<string, FindPagingEntry>>;
	/**
	 * Entries the backend inherits, held loosely: an entry whose method isn't
	 * mounted is not stale.
	 *
	 * @default SPINE_FIND_PAGING
	 */
	readonly inherited?: Readonly<Record<string, FindPagingEntry>>;
}

/** Whether a method is a find method, which the census fails when no entry names it. */
export const find_paging_census_covers = (method: string): boolean =>
	method.endsWith(FIND_PAGING_CENSUS_SUFFIX) &&
	!method.startsWith(FIND_PAGING_CENSUS_SKIPPED_PREFIX);

/**
 * The census's pure half: one line per problem, every problem listed, `[]` when
 * it passes. In order:
 *
 * - the entries' own problems, the inherited table's (each line prefixed
 *   `inherited `) then `options.table`'s: a shape other than `cursor` without a
 *   reason or with tags, a `cursor` entry without tags, an own entry repeating
 *   an inherited one
 * - each tag two finds share, by tag
 * - each mounted find method with no entry
 * - each stale own entry: no such method mounted
 *
 * Within each group, lines sort by method name except where stated.
 *
 * @param methods - the backend's mounted method names
 */
export const check_find_paging_census = (
	methods: ReadonlyArray<string>,
	options: FindPagingCensusOptions
): Array<string> => {
	const { table, inherited = SPINE_FIND_PAGING } = options;
	const mounted = new Set(methods);
	const problems: Array<string> = [];
	const sorted = (record: Readonly<Record<string, FindPagingEntry>>): Array<string> =>
		Object.keys(record).sort();
	const entry_problems = (method: string, entry: FindPagingEntry, prefix: string): void => {
		if (entry.shape !== 'cursor' && !has_reason(entry.reason)) {
			problems.push(`${prefix}paging entry without a reason: ${method} (${entry.shape})`);
		}
		const tagged = (entry.tags?.length ?? 0) > 0;
		if (entry.shape === 'cursor' && !tagged) {
			problems.push(`${prefix}cursor paging entry without tags: ${method}`);
		} else if (entry.shape !== 'cursor' && tagged) {
			problems.push(
				`${prefix}paging entry with tags but not the cursor shape: ${method} (${entry.shape})`
			);
		}
	};
	for (const method of sorted(inherited)) entry_problems(method, inherited[method]!, 'inherited ');
	for (const method of sorted(table)) {
		entry_problems(method, table[method]!, '');
		if (Object.hasOwn(inherited, method)) {
			problems.push(
				`paging entry already inherited: ${method} — the spine's table declares it, pass only your own`
			);
		}
	}
	const owners: Map<string, Set<string>> = new Map();
	for (const record of [inherited, table]) {
		for (const method of sorted(record)) {
			for (const tag of record[method]!.tags ?? []) {
				let methods = owners.get(tag);
				if (!methods) owners.set(tag, (methods = new Set()));
				methods.add(method);
			}
		}
	}
	for (const tag of [...owners.keys()].sort()) {
		const methods = [...owners.get(tag)!].sort();
		if (methods.length > 1) {
			problems.push(
				`cursor tag shared: ${tag} — ${methods.join(', ')} (a find's cursor must be refused by every other)`
			);
		}
	}
	for (const method of [...mounted].filter(find_paging_census_covers).sort()) {
		if (Object.hasOwn(table, method) || Object.hasOwn(inherited, method)) continue;
		problems.push(
			`find without a paging entry: ${method} — page it with the cursor shape, or name its shape and reason`
		);
	}
	for (const method of sorted(table)) {
		if (!mounted.has(method)) {
			problems.push(`stale paging entry: ${method} — no such method is mounted`);
		}
	}
	return problems;
};

/**
 * `check_find_paging_census`, throwing.
 *
 * @param methods - the backend's mounted method names
 * @throws Error listing every problem, one per line
 */
export const assert_find_paging_census = (
	methods: ReadonlyArray<string>,
	options: FindPagingCensusOptions
): void => {
	const problems = check_find_paging_census(methods, options);
	if (problems.length > 0) {
		throw new Error(`find paging census failed:\n  ${problems.join('\n  ')}`);
	}
};
