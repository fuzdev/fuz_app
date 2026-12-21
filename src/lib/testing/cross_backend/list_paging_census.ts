import '../assert_dev_env.ts';

/**
 * The list-paging census — every list method a backend mounts declares how it
 * pages, so an unbounded list can't land silently.
 *
 * A list method is one whose name ends in `_list` (`LIST_PAGING_CENSUS_SUFFIX`).
 * Each is named in a paging table with its shape (`ListPagingShape`):
 *
 * - `cursor` — the keyset page shape (`db/list_page.ts`): `{limit?, cursor?}`
 *   to `{items, next_cursor}` under a tagged cursor, over a row's sort key and
 *   id or a natural key (a member `position`, a field `name`). The one shape a
 *   growing list converts to.
 * - `offset` — `limit` / `offset`, to convert: a row inserted or deleted
 *   between fetches shifts the next page, and an offset costs its depth.
 * - `natural_key` — a keyset on the list's own monotonic key carried as a
 *   plain input (an audit `seq`), with no tagged cursor.
 * - `capped` — the newest N rows, the older ones unreachable; to convert.
 * - `unbounded` — every row at once, uncapped; to convert.
 * - `bounded` — bounded by construction (a per-account cap enforced at every
 *   write), so it needs no page.
 *
 * Every shape but `cursor` says why in its reason. A `cursor` entry names the
 * tags its cursors carry (`ListPageCursorGrammar.tags`), and no two lists, the
 * inherited and the own together, share a tag, so no list's cursor is
 * well-formed on another. A consumer passes only its
 * own table; the spine's (`SPINE_LIST_PAGING`) is inherited. As in the rate
 * census, an inherited entry naming a method the consumer doesn't mount is not
 * stale, and a consumer entry repeating one is refused, so each entry has one
 * owner. A `_testing_*` method is out of scope.
 *
 * Runs over method names, so a manifest, a spec list, or a registry serves.
 * The Rust spine (`fuz_testing::list_paging_census`) runs the same rule with
 * an identical spine table; the lines are byte-identical, in the same order.
 *
 * @module
 */

import { has_reason } from './rate_limit_census.ts';

/** How a list method pages — see the module doc. */
export type ListPagingShape =
	'cursor' | 'offset' | 'natural_key' | 'capped' | 'unbounded' | 'bounded';

/**
 * A list method's paging entry: its shape, and why, for every shape but
 * `cursor`, and for `cursor` the tags its cursors carry.
 */
export interface ListPagingEntry {
	readonly shape: ListPagingShape;
	readonly reason?: string;
	readonly tags?: ReadonlyArray<string>;
}

/** The name suffix that makes a method a list method. */
export const LIST_PAGING_CENSUS_SUFFIX = '_list';

/** The method-name prefix of the testing backdoors, which the census skips. */
export const LIST_PAGING_CENSUS_SKIPPED_PREFIX = '_testing_';

/**
 * The spine's own list methods and how each pages. The Rust spine keeps an
 * identical table.
 */
export const SPINE_LIST_PAGING: Readonly<Record<string, ListPagingEntry>> = {
	account_session_list: {
		shape: 'bounded',
		reason: "an account's live sessions, capped at DEFAULT_MAX_SESSIONS at every session creation"
	},
	account_token_list: {
		shape: 'bounded',
		reason: "an account's API tokens, capped at DEFAULT_MAX_TOKENS at every mint"
	},
	admin_account_list: { shape: 'offset', reason: 'limit and offset over every account' },
	admin_session_list: { shape: 'cursor', tags: ['session_cd'] },
	audit_log_list: {
		shape: 'offset',
		reason: 'limit and offset, with since_seq gap-fill for the audit stream'
	},
	cell_audit_list: { shape: 'natural_key', reason: 'a keyset on the event seq (seq_before)' },
	cell_field_list: { shape: 'cursor', tags: ['field_na', 'field_ca'] },
	cell_grant_list: { shape: 'cursor', tags: ['grant_ca'] },
	cell_member_list: { shape: 'cursor', tags: ['member_pa', 'member_ca'] },
	cell_list: { shape: 'cursor', tags: ['cell_cd', 'cell_ca', 'cell_ud', 'cell_ua'] },
	invite_list: { shape: 'cursor', tags: ['invite_cd'] },
	role_grant_offer_list: {
		shape: 'unbounded',
		reason: "an account's pending offers, each expiring, none capped"
	}
};

/** Options for `check_list_paging_census`. */
export interface ListPagingCensusOptions {
	/** The backend's own entries; `{}` declares none. */
	readonly table: Readonly<Record<string, ListPagingEntry>>;
	/**
	 * Entries the backend inherits, held loosely: an entry whose method isn't
	 * mounted is not stale. Default `SPINE_LIST_PAGING`.
	 */
	readonly inherited?: Readonly<Record<string, ListPagingEntry>>;
}

/**
 * Whether a method is a list method the census covers.
 *
 * @param method - a mounted method's name
 */
export const list_paging_census_covers = (method: string): boolean =>
	method.endsWith(LIST_PAGING_CENSUS_SUFFIX) &&
	!method.startsWith(LIST_PAGING_CENSUS_SKIPPED_PREFIX);

/**
 * The census's pure half — one line per problem, every problem listed: the
 * table's own (a shape other than `cursor` without a reason, a `cursor` entry
 * without tags or another shape with them, an own entry repeating an
 * inherited one), then each tag two lists share, then each mounted list
 * method with no entry,
 * then each stale own entry (no such method mounted, or not a list method).
 * Lines within each group are in method order.
 *
 * @param methods - the backend's mounted method names
 * @param options - its paging table
 * @returns one line per problem, `[]` when the census passes
 */
export const check_list_paging_census = (
	methods: ReadonlyArray<string>,
	options: ListPagingCensusOptions
): Array<string> => {
	const { table, inherited = SPINE_LIST_PAGING } = options;
	const mounted = new Set(methods);
	const problems: Array<string> = [];
	const sorted = (record: Readonly<Record<string, ListPagingEntry>>): Array<string> =>
		Object.keys(record).sort();
	const entry_problems = (method: string, entry: ListPagingEntry, prefix: string): void => {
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
				`cursor tag shared: ${tag} — ${methods.join(', ')} (a list's cursor must be refused by every other)`
			);
		}
	}
	for (const method of [...mounted].filter(list_paging_census_covers).sort()) {
		if (Object.hasOwn(table, method) || Object.hasOwn(inherited, method)) continue;
		problems.push(
			`list without a paging entry: ${method} — page it with the cursor shape, or name its shape and reason`
		);
	}
	for (const method of sorted(table)) {
		if (!mounted.has(method)) {
			problems.push(`stale paging entry: ${method} — no such method is mounted`);
		} else if (!list_paging_census_covers(method)) {
			problems.push(`stale paging entry: ${method} — not a list method`);
		}
	}
	return problems;
};

/**
 * Throw listing every problem of the list-paging census — see the module doc.
 *
 * @param methods - the backend's mounted method names
 * @param options - its paging table
 * @throws Error - naming every undeclared list and every stale or reasonless entry
 */
export const assert_list_paging_census = (
	methods: ReadonlyArray<string>,
	options: ListPagingCensusOptions
): void => {
	const problems = check_list_paging_census(methods, options);
	if (problems.length > 0) {
		throw new Error(`list paging census failed:\n  ${problems.join('\n  ')}`);
	}
};
