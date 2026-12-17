/**
 * The pair check of the SQL cell forms: each held to its own single-grant
 * answers (`../cell_pairs.ts`), as `auth/cell_authorize.pairs.test.ts` holds
 * the in-memory predicates.
 *
 * - The view forms, each over every pair of cell grants with at most one held
 *   role grant and every pair of held role grants with at most one cell
 *   grant: a cell is listed for a pair when it is listed for either single.
 *   `query_cell_list` (its general predicate), `query_cell_list` with
 *   `shared_with_caller_only`, `query_cell_load_many_within`, and
 *   `query_cell_item_list_for_parent` for the relation lists: every relation
 *   list embeds the same `can_view_cell_sql` text, aliased, so one stands for
 *   them all.
 * - `query_cell_grants_for_caller_in_cells`: the grants returned for a pair
 *   are the union of those returned for each single. And, across two forms,
 *   over the singles: on another actor's private cell, unreviewed or
 *   admitted, for a caller without the global `admin` grant, it returns the
 *   cell's lone grant exactly when `query_cell_list` lists the cell, since
 *   there the grant is the only arm that can admit, at either level. A
 *   mistake planted in both at once passes it; the stated cases of
 *   `cell_view_sql.role_scope.db.test.ts` hold the shared rule.
 * - The reviewer domain: `query_cell_list`'s steward arm over contributions
 *   under a real root, and `query_cell_proposal_list`, each over every pair of
 *   held role grants.
 *
 * Every pair of held grants runs in both orders, since they bind as parallel
 * arrays whose order a query could favor. Each pair of cell grants is seeded
 * once, every other one second grant first, so neither grant of a pair is
 * always the one stored first. Each cell shape (and each root shape) gets
 * fresh forks of a pglet-wasm database migrated once, seeded in bulk with
 * `unnest`; the cell-grant pairs of a shape are split over several small
 * forks, since pglet probes every grant for every cell a query scans. The
 * driver is pinned rather than run under `describe_db`'s four: the check is
 * of the SQL text, and one engine answers it. One `beforeAll` seeds each fork
 * once and records every form's answers on it; each test then checks one
 * form.
 *
 * Each seed is read back off the database — the fields the forms read — and
 * its labels compared with the cases', and each pair check must meet a pair
 * whose two singles differ (`assert_pair_witnessed`; for held pairs, one
 * without the global `admin` grant, which binds as a flag apart from the role
 * grants). The read back catches a seed built wrong, and the floor a readout
 * that answers alike everywhere, such as one reading the wrong column of a
 * returned row or a viewer binding that drops the role grants. A readout wrong
 * on only some cases is caught by neither.
 *
 * @module
 */

import { describe, test, assert, beforeAll } from 'vitest';

import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_viewer_from_auth } from '#lib/auth/cell_authorize.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_ddl.ts';
import { FACT_MIGRATION_NS } from '#lib/db/fact_ddl.ts';
import type { Db } from '#lib/db/db.ts';
import { run_migrations } from '#lib/db/migrate.ts';
import { query_cell_list, query_cell_load_many_within } from '#lib/db/cell_queries.ts';
import { query_cell_grants_for_caller_in_cells } from '#lib/db/cell_grant_queries.ts';
import { query_cell_item_list_for_parent } from '#lib/db/cell_item_queries.ts';
import { query_cell_proposal_list } from '#lib/db/cell_proposal_queries.ts';
import type { CellViewer } from '#lib/db/cell_view_sql.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_pglet_wasm_factory } from '#lib/testing/db.ts';
import {
	create_test_account,
	create_test_actor,
	create_test_role_grant
} from '#lib/testing/entities.ts';

import {
	assert_no_pair_failures,
	assert_pair_witnessed,
	pair_held_witness_eligible,
	pair_caller_label,
	pair_cell_label,
	pair_compare_bool,
	pair_compare_sets,
	pair_contribution_label,
	pair_grant_label,
	pair_grant_pairs,
	pair_grants_label,
	pair_held_halves,
	pair_held_pair_callers,
	pair_root_label,
	pair_set_label,
	pair_single_callers,
	pair_union,
	PAIR_ACCESS_HELD,
	PAIR_CELLS,
	PAIR_CONTRIBUTIONS,
	PAIR_GRANTS,
	PAIR_GRANT_LISTS_AT_MOST_ONE,
	PAIR_MODERATOR_ROLE,
	PAIR_REVIEW_HELD,
	PAIR_ROOTS,
	type PairActorSym,
	type PairCaller,
	type PairDirection,
	type PairCell,
	type PairContribution,
	type PairFailure,
	type PairGrant,
	type PairHeld,
	type PairRoot,
	type PairSym
} from '../cell_pairs.ts';

const CALLER_USERNAME = 'pair_caller';
const OTHER_USERNAME = 'pair_other';

/** Migrates the spine and seeds the two actors once; every fork starts from it. */
const init_schema = async (db: Db): Promise<void> => {
	await run_migrations(db, [AUTH_MIGRATION_NS, CELL_MIGRATION_NS, FACT_MIGRATION_NS]);
	for (const username of [CALLER_USERNAME, OTHER_USERNAME]) {
		await query_create_account_with_actor({ db }, { username, password_hash: 'x' });
	}
};

const factory = create_pglet_wasm_factory(init_schema);

const MODERATOR_ROLES: ReadonlyArray<string> = [PAIR_MODERATOR_ROLE];

/** No bound a test's rows reach. */
const UNBOUNDED = 1_000_000;

/** The one pass that seeds every shape and answers every form. */
const RECORD_TIMEOUT_MS = 300_000;

/** The ids each symbol stands for in one database: `A` and `O` are its actor rows. */
type SymIds = Record<PairSym, Uuid>;

/** Runs `fn` on a fresh fork, with the symbol ids its actors took. */
const with_fork = async <T>(fn: (db: Db, ids: SymIds) => Promise<T>): Promise<T> => {
	const db = await factory.create();
	try {
		const actors = await db.query<{ id: Uuid; username: string }>(
			`SELECT actor.id, account.username FROM actor JOIN account ON account.id = actor.account_id`
		);
		const actor_id = (username: string): Uuid => {
			const row = actors.find((a) => a.username === username);
			assert.ok(row, `no actor ${username}`);
			return row.id;
		};
		const ids: SymIds = {
			A: actor_id(CALLER_USERNAME),
			O: actor_id(OTHER_USERNAME),
			S: '05000000-0000-4000-8000-000000000005' as Uuid,
			T: '07000000-0000-4000-8000-000000000007' as Uuid,
			R: '0e000000-0000-4000-8000-00000000000e' as Uuid,
			X: '0f000000-0000-4000-8000-00000000000f' as Uuid
		};
		return await fn(db, ids);
	} finally {
		await factory.close(db);
	}
};

/** Reads ids back to symbols; `?` for one no seed minted. */
const create_sym_reader = (ids: SymIds) => {
	const by_id: Map<string, PairSym> = new Map(
		Object.entries(ids).map(([sym, id]) => [id, sym as PairSym])
	);
	return (id: string | null): PairSym | null => {
		if (id === null) return null;
		return by_id.get(id) ?? ('?' as PairSym);
	};
};

// --- the caller adapter: a case into a request context, bound by `cell_viewer_from_auth`

const to_context = (caller: PairCaller, ids: SymIds): RequestContext | null => {
	if (caller.kind === 'anonymous') return null;
	const account = create_test_account({ id: '0d000000-0000-4000-8000-00000000000d' });
	if (caller.kind === 'account') return { account, actor: null, role_grants: [] };
	return {
		account,
		actor: create_test_actor({ id: ids.A }),
		role_grants: caller.held.map((h, i) =>
			create_test_role_grant({
				id: `01000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
				actor_id: ids.A,
				role: h.role,
				scope_kind: h.scope === null ? null : 'space',
				scope_id: h.scope === null ? null : ids[h.scope]
			})
		)
	};
};

const read_context = (ctx: RequestContext | null, ids: SymIds): string => {
	if (ctx === null) return 'anonymous';
	if (ctx.actor === null) return pair_caller_label({ kind: 'account', held: [] });
	const read = create_sym_reader(ids);
	const held: Array<PairHeld> = ctx.role_grants.map((g) => ({
		role: g.role,
		scope: read(g.scope_id)
	}));
	return read(ctx.actor.id) === 'A'
		? pair_caller_label({ kind: 'actor', held })
		: `actor(${read(ctx.actor.id)})`;
};

/** The viewer a case binds, its context's label read back first. */
const to_viewer = (caller: PairCaller, ids: SymIds): CellViewer => {
	const ctx = to_context(caller, ids);
	assert.strictEqual(
		read_context(ctx, ids),
		pair_caller_label(caller),
		'the adapter read back another caller'
	);
	return cell_viewer_from_auth(ctx);
};

// --- the access domain

const ACCESS_SINGLE_CALLERS = pair_single_callers(PAIR_ACCESS_HELD);
const ACCESS_PAIR_CALLERS = pair_held_pair_callers(PAIR_ACCESS_HELD);
const ACCESS_CALLERS = [...ACCESS_SINGLE_CALLERS, ...ACCESS_PAIR_CALLERS];
const GRANT_PAIRS = pair_grant_pairs(false);

/** Each pair's place in `GRANT_PAIRS`, which decides its insert order. */
const GRANT_PAIR_INDEX: Map<ReadonlyArray<PairGrant>, number> = new Map(
	GRANT_PAIRS.map((pair, i) => [pair, i])
);

const NO_GRANTS = PAIR_GRANT_LISTS_AT_MOST_ONE[0]!;

/** Each grant's single list, the object answers are keyed by. */
const SINGLE_LISTS: Map<PairGrant, ReadonlyArray<PairGrant>> = new Map(
	PAIR_GRANT_LISTS_AT_MOST_ONE.slice(1).map((list) => [list[0]!, list])
);

const single_list = (g: PairGrant): ReadonlyArray<PairGrant> => {
	const list = SINGLE_LISTS.get(g);
	assert.ok(list, `no single list for ${pair_grant_label(g)}`);
	return list;
};

/** Every grant list a cell shape seeds: none, each single, each pair once. */
const GRANT_LISTS: ReadonlyArray<ReadonlyArray<PairGrant>> = [
	...PAIR_GRANT_LISTS_AT_MOST_ONE,
	...GRANT_PAIRS
];

const BARE_ACTOR: PairCaller = ACCESS_SINGLE_CALLERS.find(
	(c) => c.kind === 'actor' && c.held.length === 0
)!;

/** A seeded cell: its id and grant ids, by grant list. */
interface AccessSeed {
	readonly hub: Uuid;
	/** Cell id by grant list, the list objects of `GRANT_LISTS`. */
	readonly cell_by_grants: Map<ReadonlyArray<PairGrant>, Uuid>;
	readonly cell_ids: Array<Uuid>;
	/** Grant label by grant row id. */
	readonly grant_label_by_id: Map<string, string>;
	/** Cell id by grant row id. */
	readonly grant_cell_by_id: Map<string, string>;
}

/** Each case's label, sorted grants, so a read back of an unordered set compares. */
const seeded_label = (cell: PairCell, grant_labels: ReadonlyArray<string>): string =>
	`${pair_cell_label(cell)} [${[...grant_labels].sort().join('+')}]`;

/**
 * Seeds one cell shape: a cell per grant list, every one an item of a public
 * system hub, then reads every row back and compares its label.
 */
const seed_access = async (
	db: Db,
	ids: SymIds,
	cell: PairCell,
	lists: ReadonlyArray<ReadonlyArray<PairGrant>>
): Promise<AccessSeed> => {
	const hub = crypto.randomUUID() as Uuid;
	await db.query(`INSERT INTO cell (id, data, visibility) VALUES ($1, '{}'::jsonb, 'public')`, [
		hub
	]);
	const cell_by_grants: Map<ReadonlyArray<PairGrant>, Uuid> = new Map();
	const want_label: Map<string, string> = new Map();
	const grant_rows: Array<{ id: Uuid; cell_id: Uuid; grant: PairGrant }> = [];
	for (const grants of lists) {
		const id = crypto.randomUUID() as Uuid;
		cell_by_grants.set(grants, id);
		want_label.set(id, seeded_label(cell, grants.map(pair_grant_label)));
		// every other pair is inserted second grant first, so neither grant of a
		// pair is always the one stored first
		const reversed = (GRANT_PAIR_INDEX.get(grants) ?? 0) % 2 === 1;
		for (const grant of reversed ? [...grants].reverse() : grants) {
			grant_rows.push({ id: crypto.randomUUID() as Uuid, cell_id: id, grant });
		}
	}
	const cell_ids = [...cell_by_grants.values()];
	const sym_id = (sym: PairSym | null): Uuid | null => (sym === null ? null : ids[sym]);
	await db.query(
		`INSERT INTO cell (id, data, visibility, review_state, created_by)
		 SELECT id, '{}'::jsonb, $2::cell_visibility, $3::text, $4::uuid FROM unnest($1::uuid[]) AS t(id)`,
		[cell_ids, cell.visibility, cell.review, sym_id(cell.created_by)]
	);
	await db.query(
		`INSERT INTO cell_grant (id, cell_id, level, actor_id, role, scope_id)
		 SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::uuid[], $5::text[], $6::uuid[])`,
		[
			grant_rows.map((r) => r.id),
			grant_rows.map((r) => r.cell_id),
			grant_rows.map((r) => r.grant.level),
			grant_rows.map((r) => sym_id(r.grant.actor)),
			grant_rows.map((r) => r.grant.role),
			grant_rows.map((r) => sym_id(r.grant.scope))
		]
	);
	await db.query(
		`INSERT INTO cell_item (parent_id, position, child_id)
		 SELECT $1::uuid, lpad(n::text, 6, '0'), id FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id, n)`,
		[hub, cell_ids]
	);

	// read every row back, and compare its label with the case's
	const read = create_sym_reader(ids);
	const cells = await db.query<{
		id: Uuid;
		visibility: PairCell['visibility'];
		review_state: PairCell['review'];
		created_by: Uuid | null;
		live: boolean;
	}>(
		`SELECT id, visibility, review_state, created_by, deleted_at IS NULL AS live FROM cell WHERE id = ANY($1::uuid[])`,
		[cell_ids]
	);
	const grants = await db.query<{
		id: Uuid;
		cell_id: Uuid;
		level: PairGrant['level'];
		actor_id: Uuid | null;
		role: string | null;
		scope_id: Uuid | null;
	}>(`SELECT id, cell_id, level, actor_id, role, scope_id FROM cell_grant`);
	const items = await db.query<{ child_id: Uuid }>(
		`SELECT child_id FROM cell_item WHERE parent_id = $1`,
		[hub]
	);
	assert.strictEqual(cells.length, cell_ids.length);
	assert.strictEqual(grants.length, grant_rows.length);
	assert.deepEqual(
		items.map((i) => i.child_id).sort(),
		[...cell_ids].sort(),
		'the hub holds another set of cells'
	);
	const grant_label_by_id: Map<string, string> = new Map();
	const grant_cell_by_id: Map<string, string> = new Map();
	const grant_labels_by_cell: Map<string, Array<string>> = new Map();
	for (const g of grants) {
		const label = pair_grant_label({
			level: g.level,
			actor: read(g.actor_id) as PairActorSym | null,
			role: g.role,
			scope: read(g.scope_id)
		});
		grant_label_by_id.set(g.id, label);
		grant_cell_by_id.set(g.id, g.cell_id);
		grant_labels_by_cell.set(g.cell_id, [...(grant_labels_by_cell.get(g.cell_id) ?? []), label]);
	}
	for (const c of cells) {
		assert.ok(c.live, 'a seeded cell read back tombstoned');
		const got = seeded_label(
			{
				created_by: read(c.created_by) as PairActorSym | null,
				visibility: c.visibility,
				review: c.review_state
			},
			grant_labels_by_cell.get(c.id) ?? []
		);
		assert.strictEqual(got, want_label.get(c.id), 'a seeded cell read back as another case');
	}
	return { hub, cell_by_grants, cell_ids, grant_label_by_id, grant_cell_by_id };
};

/**
 * A form over the access domain: its answer for one caller on each seeded
 * cell, by cell id, and how two answers join and compare.
 */
interface AccessForm<T> {
	readonly name: string;
	readonly run: (db: Db, viewer: CellViewer, seed: AccessSeed) => Promise<Map<string, T>>;
	/** The answer on a cell `run` names no answer for. */
	readonly empty: T;
	readonly join: (a: T, b: T) => T;
	readonly compare: (got: T, want: T) => PairDirection | null;
	readonly label: (a: T) => string;
}

/** A view form's answer: the cells it admits. */
const view_form = (
	name: string,
	run: (db: Db, viewer: CellViewer, seed: AccessSeed) => Promise<ReadonlyArray<string>>
): AccessForm<boolean> => ({
	name,
	run: async (db, viewer, seed) => new Map((await run(db, viewer, seed)).map((id) => [id, true])),
	empty: false,
	join: (a, b) => a || b,
	compare: pair_compare_bool,
	label: String
});

/**
 * The cell-grant pairs' half of a shape seeds this many grant lists per
 * database. A query's cost grows with the cells it scans times the grants each
 * one probes, so several small databases answer faster than one large one.
 */
const GRANT_LISTS_PER_DB = 15;

type AccessHalf = 'grant' | 'held';

/** One database's seed: a cell shape, the grant lists it holds, the callers that query it. */
interface AccessUnit {
	readonly lists: ReadonlyArray<ReadonlyArray<PairGrant>>;
	readonly callers: ReadonlyArray<PairCaller>;
}

/**
 * The cell-grant pairs' half, `grant`: every grant list, in chunks, queried by
 * the callers with at most one held grant. The held pairs' half, `held`: the
 * lists of at most one grant, queried by every caller.
 */
const ACCESS_UNITS: Record<AccessHalf, ReadonlyArray<AccessUnit>> = {
	grant: Array.from({ length: Math.ceil(GRANT_LISTS.length / GRANT_LISTS_PER_DB) }, (_, i) => ({
		lists: GRANT_LISTS.slice(i * GRANT_LISTS_PER_DB, (i + 1) * GRANT_LISTS_PER_DB),
		callers: ACCESS_SINGLE_CALLERS
	})),
	held: [{ lists: PAIR_GRANT_LISTS_AT_MOST_ONE, callers: ACCESS_CALLERS }]
};

/** A form's answers on one cell shape: per caller, per grant list (the objects of `GRANT_LISTS`). */
type AccessAnswers<T> = Map<PairCaller, Map<ReadonlyArray<PairGrant>, T>>;

/**
 * Checks a form on one cell shape against the join of its singles: over the
 * cell-grant pairs with the grant half's answers, over the held pairs with
 * the held half's. A pair of none and one is checked in each. Counts, per
 * half, the pairs whose two singles differ.
 */
const check_access_joins = <T>(
	form: AccessForm<T>,
	cell: PairCell,
	halves: Record<AccessHalf, AccessAnswers<T>>,
	failures: Array<PairFailure>,
	witnesses: Record<AccessHalf, number>
): number => {
	let checked = 0;
	const answer_of =
		(half: AccessAnswers<T>) =>
		(caller: PairCaller, grants: ReadonlyArray<PairGrant>): T => {
			const got = half.get(caller)?.get(grants);
			// the message is built only on a miss: this runs for every case
			if (got === undefined) {
				assert.fail(`no answer for ${pair_caller_label(caller)} ${pair_grants_label(grants)}`);
			}
			return got;
		};
	const check = (
		answer: (caller: PairCaller, grants: ReadonlyArray<PairGrant>) => T,
		check_name: string,
		caller: PairCaller,
		grants: ReadonlyArray<PairGrant>,
		want: T
	): void => {
		checked++;
		const got = answer(caller, grants);
		const direction = form.compare(got, want);
		if (direction === null) return;
		failures.push({
			form: form.name,
			check: check_name,
			direction,
			case: `${pair_caller_label(caller)} ${pair_cell_label(cell)} ${pair_grants_label(grants)}`,
			got: form.label(got),
			want: form.label(want),
			grants: grants.length + caller.held.length,
			caller
		});
	};
	const by_grant = answer_of(halves.grant);
	for (const caller of ACCESS_SINGLE_CALLERS) {
		const none = by_grant(caller, NO_GRANTS);
		for (const g of PAIR_GRANTS) {
			const single = single_list(g);
			check(
				by_grant,
				'none and one grant',
				caller,
				single,
				form.join(none, by_grant(caller, single))
			);
		}
		for (const pair of GRANT_PAIRS) {
			const [a, b] = pair;
			const answer_a = by_grant(caller, single_list(a));
			const answer_b = by_grant(caller, single_list(b));
			if (form.compare(answer_a, answer_b) !== null) witnesses.grant++;
			check(by_grant, 'grant pair', caller, pair, form.join(answer_a, answer_b));
		}
	}
	const by_held = answer_of(halves.held);
	for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) {
		for (const caller of ACCESS_SINGLE_CALLERS) {
			if (caller.held.length !== 1) continue;
			check(
				by_held,
				'none and one held',
				caller,
				grants,
				form.join(by_held(BARE_ACTOR, grants), by_held(caller, grants))
			);
		}
		for (const caller of ACCESS_PAIR_CALLERS) {
			const [c1, c2] = pair_held_halves(caller, ACCESS_SINGLE_CALLERS);
			const answer_1 = by_held(c1, grants);
			const answer_2 = by_held(c2, grants);
			if (form.compare(answer_1, answer_2) !== null && pair_held_witness_eligible(c1, c2)) {
				witnesses.held++;
			}
			check(by_held, 'held pair', caller, grants, form.join(answer_1, answer_2));
		}
	}
	return checked;
};

/**
 * An access form bound to the store of its answers: `record` runs it for one
 * caller over one seed, and `check` holds every recorded shape to its joins.
 * One seed serves every form, so each unit is seeded once.
 */
interface AccessFormRun {
	readonly name: string;
	readonly record: (
		db: Db,
		viewer: CellViewer,
		seed: AccessSeed,
		cell: PairCell,
		half: AccessHalf,
		caller: PairCaller
	) => Promise<void>;
	readonly check: () => void;
}

/** An access form run with its recorded answers readable, for a check across two forms. */
interface BoundAccessForm<T> extends AccessFormRun {
	/** The form's answer on a cell shape for a caller and a list of at most one grant. */
	readonly single_answer: (
		cell: PairCell,
		caller: PairCaller,
		grants: ReadonlyArray<PairGrant>
	) => T;
}

const bind_access_form = <T>(form: AccessForm<T>): BoundAccessForm<T> => {
	const answers: Map<PairCell, Record<AccessHalf, AccessAnswers<T>>> = new Map();
	// a form that throws stops recording and fails its own test, not the others'
	let failed: { error: unknown } | null = null;
	return {
		name: form.name,
		record: async (db, viewer, seed, cell, half, caller) => {
			if (failed) return;
			let by_cell: Map<string, T>;
			try {
				by_cell = await form.run(db, viewer, seed);
			} catch (error) {
				failed = { error };
				return;
			}
			let halves = answers.get(cell);
			if (!halves) answers.set(cell, (halves = { grant: new Map(), held: new Map() }));
			let by_list = halves[half].get(caller);
			if (!by_list) halves[half].set(caller, (by_list = new Map()));
			for (const [list, cell_id] of seed.cell_by_grants) {
				by_list.set(list, by_cell.get(cell_id) ?? form.empty);
			}
		},
		single_answer: (cell, caller, grants) => {
			if (failed) throw failed.error;
			// the held half seeds every list of at most one grant, for every caller
			const got = answers.get(cell)?.held.get(caller)?.get(grants);
			if (got === undefined) {
				assert.fail(
					`${form.name}: no answer for ${pair_caller_label(caller)} ${pair_cell_label(cell)} ${pair_grants_label(grants)}`
				);
			}
			return got;
		},
		check: () => {
			if (failed) throw failed.error;
			const failures: Array<PairFailure> = [];
			const witnesses: Record<AccessHalf, number> = { grant: 0, held: 0 };
			let checked = 0;
			for (const cell of PAIR_CELLS) {
				const halves = answers.get(cell);
				assert.ok(halves, `no answers recorded for ${pair_cell_label(cell)}`);
				checked += check_access_joins(form, cell, halves, failures, witnesses);
			}
			assert_no_pair_failures(failures, checked);
			assert_pair_witnessed(form.name, 'grant pair', witnesses.grant);
			assert_pair_witnessed(form.name, 'held pair', witnesses.held);
		}
	};
};

const LIST_FORM = bind_access_form(
	view_form('query_cell_list', async (db, viewer) =>
		(
			await query_cell_list({ db }, { viewer, moderator_roles: MODERATOR_ROLES, limit: UNBOUNDED })
		).map((r) => r.id)
	)
);

const GRANTS_FOR_CALLER_FORM = bind_access_form<ReadonlySet<string>>({
	name: 'query_cell_grants_for_caller_in_cells',
	// the labels of the grants returned, by the seeded cell holding them
	run: async (db, viewer, seed) => {
		const by_cell: Map<string, Set<string>> = new Map();
		for (const { id } of await query_cell_grants_for_caller_in_cells(
			{ db },
			seed.cell_ids,
			viewer
		)) {
			const cell_id = seed.grant_cell_by_id.get(id);
			const label = seed.grant_label_by_id.get(id);
			assert.ok(cell_id && label, `a returned grant no seed wrote: ${id}`);
			by_cell.set(cell_id, (by_cell.get(cell_id) ?? new Set()).add(label));
		}
		return by_cell;
	},
	empty: new Set(),
	join: pair_union,
	compare: pair_compare_sets,
	label: pair_set_label
});

/** The SQL access forms, each answering one caller over a seed. */
const ACCESS_FORMS: ReadonlyArray<AccessFormRun> = [
	LIST_FORM,
	bind_access_form(
		view_form('query_cell_list shared_with', async (db, viewer) =>
			(
				await query_cell_list(
					{ db },
					{
						viewer,
						moderator_roles: MODERATOR_ROLES,
						limit: UNBOUNDED,
						shared_with_caller_only: true
					}
				)
			).map((r) => r.id)
		)
	),
	bind_access_form(
		view_form('query_cell_load_many_within', async (db, viewer, seed) => {
			const rows = await query_cell_load_many_within({ db }, viewer, seed.cell_ids, UNBOUNDED);
			assert.ok(rows, 'the load refused a set within its bound');
			return rows.map((r) => r.id);
		})
	),
	bind_access_form(
		view_form('query_cell_item_list_for_parent', async (db, viewer, seed) =>
			(await query_cell_item_list_for_parent({ db }, viewer, seed.hub)).map((r) => r.child_id)
		)
	),
	GRANTS_FOR_CALLER_FORM
];

/**
 * The single-grant cases the cross-form check reads: another actor's private
 * cell, unreviewed or admitted, where a grant of either level is the only arm
 * that can admit; a caller without the global `admin` grant, whose bypass
 * lists every cell; and each grant alone.
 */
const cross_form_cases = (): Array<[PairCell, PairCaller, ReadonlyArray<PairGrant>]> =>
	PAIR_CELLS.filter(
		(cell) =>
			cell.created_by === 'O' &&
			cell.visibility === 'private' &&
			(cell.review === null || cell.review === 'admitted')
	).flatMap((cell) =>
		ACCESS_SINGLE_CALLERS.filter(
			(caller) => !caller.held.some((h) => h.role === 'admin' && h.scope === null)
		).flatMap((caller) =>
			PAIR_GRANTS.map((g): [PairCell, PairCaller, ReadonlyArray<PairGrant>] => [
				cell,
				caller,
				single_list(g)
			])
		)
	);

/** Seeds every unit of every cell shape once, and records every access form's answers on it. */
const record_access_forms = async (): Promise<void> => {
	for (const cell of PAIR_CELLS) {
		for (const half of ['grant', 'held'] as const) {
			for (const unit of ACCESS_UNITS[half]) {
				await with_fork(async (db, ids) => {
					const seed = await seed_access(db, ids, cell, unit.lists);
					for (const caller of unit.callers) {
						const viewer = to_viewer(caller, ids);
						for (const form of ACCESS_FORMS) {
							await form.record(db, viewer, seed, cell, half, caller);
						}
					}
				});
			}
		}
	}
};

// --- the reviewer domain

const REVIEW_SINGLE_CALLERS = pair_single_callers(PAIR_REVIEW_HELD);
const REVIEW_PAIR_CALLERS = pair_held_pair_callers(PAIR_REVIEW_HELD);
const REVIEW_CALLERS = [...REVIEW_SINGLE_CALLERS, ...REVIEW_PAIR_CALLERS];
const PROPOSAL_AUTHORS: ReadonlyArray<PairActorSym> = ['A', 'O'];
const REVIEW_BARE_ACTOR: PairCaller = REVIEW_SINGLE_CALLERS.find(
	(c) => c.kind === 'actor' && c.held.length === 0
)!;

interface ReviewSeed {
	readonly contribution_by_id: Map<string, PairContribution>;
	readonly contribution_ids: Array<Uuid>;
	/** Proposal label by proposal id. */
	readonly proposal_label_by_id: Map<string, string>;
}

const proposal_label = (c: PairContribution, author: PairActorSym): string =>
	`${pair_contribution_label(c)} by ${author}`;

/**
 * Seeds one root shape: `R` as the shape says, `X` a live root of `O`'s, a
 * contribution by `O` per contribution shape, and an open proposal on each
 * contribution under a root by each author; then reads them back.
 */
const seed_review = async (db: Db, ids: SymIds, root: PairRoot): Promise<ReviewSeed> => {
	await db.query(
		`INSERT INTO cell (id, data, visibility, created_by, deleted_at)
		 VALUES ($1, '{}'::jsonb, 'public', $2, CASE WHEN $3::bool THEN NULL ELSE NOW() END),
		        ($4, '{}'::jsonb, 'public', $5, NULL)`,
		[ids.R, root.created_by === null ? null : ids[root.created_by], root.live, ids.X, ids.O]
	);
	const contribution_by_id: Map<string, PairContribution> = new Map();
	for (const c of PAIR_CONTRIBUTIONS) contribution_by_id.set(crypto.randomUUID(), c);
	const contribution_ids = [...contribution_by_id.keys()] as Array<Uuid>;
	const contributions = [...contribution_by_id.values()];
	await db.query(
		`INSERT INTO cell (id, data, visibility, review_state, created_by, root_id, parent_id)
		 SELECT id, '{}'::jsonb, vis::cell_visibility, rs, $4::uuid, root, root
		 FROM unnest($1::uuid[], $2::text[], $3::text[], $5::uuid[]) AS t(id, vis, rs, root)`,
		[
			contribution_ids,
			contributions.map((c) => c.visibility),
			contributions.map((c) => c.review),
			ids.O,
			contributions.map((c) => (c.root === null ? null : ids[c.root]))
		]
	);
	const proposals: Array<{ id: Uuid; cell_id: Uuid; root_id: Uuid; author: PairActorSym }> = [];
	for (const [cell_id, c] of contribution_by_id) {
		if (c.root === null) continue;
		for (const author of PROPOSAL_AUTHORS) {
			proposals.push({
				id: crypto.randomUUID() as Uuid,
				cell_id: cell_id as Uuid,
				root_id: ids[c.root],
				author
			});
		}
	}
	await db.query(
		`INSERT INTO cell_proposal (id, cell_id, root_id, created_by, base_revision, ops, state)
		 SELECT id, cell_id, root_id, created_by, 0, '[]'::jsonb, 'open'
		 FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[]) AS t(id, cell_id, root_id, created_by)`,
		[
			proposals.map((p) => p.id),
			proposals.map((p) => p.cell_id),
			proposals.map((p) => p.root_id),
			proposals.map((p) => ids[p.author])
		]
	);

	// read every row back, and compare its label with the case's
	const read = create_sym_reader(ids);
	const roots = await db.query<{ created_by: Uuid | null; deleted_at: string | null }>(
		`SELECT created_by, deleted_at FROM cell WHERE id = $1`,
		[ids.R]
	);
	assert.strictEqual(roots.length, 1);
	assert.strictEqual(
		pair_root_label({
			created_by: read(roots[0]!.created_by) as PairActorSym | null,
			live: roots[0]!.deleted_at === null
		}),
		pair_root_label(root),
		'the root read back as another case'
	);
	const cells = await db.query<{
		id: Uuid;
		visibility: PairContribution['visibility'];
		review_state: PairContribution['review'];
		created_by: Uuid | null;
		root_id: Uuid | null;
		parent_id: Uuid | null;
		live: boolean;
	}>(
		`SELECT id, visibility, review_state, created_by, root_id, parent_id, deleted_at IS NULL AS live FROM cell WHERE id = ANY($1::uuid[])`,
		[contribution_ids]
	);
	assert.strictEqual(cells.length, contribution_ids.length);
	const read_contribution = (row: (typeof cells)[number]): string =>
		read(row.created_by) === 'O' && row.parent_id === row.root_id && row.live
			? pair_contribution_label({
					root: read(row.root_id) as PairContribution['root'],
					review: row.review_state,
					visibility: row.visibility
				})
			: `contrib(by ${read(row.created_by)})`;
	const label_by_cell: Map<string, string> = new Map();
	for (const row of cells) {
		const seeded = contribution_by_id.get(row.id);
		assert.ok(seeded, `a contribution no seed wrote: ${row.id}`);
		label_by_cell.set(row.id, read_contribution(row));
		assert.strictEqual(
			label_by_cell.get(row.id),
			pair_contribution_label(seeded),
			'a contribution read back as another case'
		);
	}
	const proposal_rows = await db.query<{
		id: Uuid;
		cell_id: Uuid;
		root_id: Uuid;
		created_by: Uuid;
		state: string;
	}>(`SELECT id, cell_id, root_id, created_by, state FROM cell_proposal`);
	assert.strictEqual(proposal_rows.length, proposals.length);
	const proposal_label_by_id: Map<string, string> = new Map();
	for (const p of proposal_rows) {
		const c = contribution_by_id.get(p.cell_id);
		const want = proposals.find((x) => x.id === p.id);
		assert.ok(c && want, `a proposal no seed wrote: ${p.id}`);
		assert.strictEqual(p.state, 'open', 'a proposal read back in another state');
		assert.strictEqual(read(p.root_id), c.root, 'a proposal read back under another root');
		const label = `${label_by_cell.get(p.cell_id)} by ${read(p.created_by)}`;
		assert.strictEqual(
			label,
			proposal_label(c, want.author),
			'a proposal read back as another case'
		);
		proposal_label_by_id.set(p.id, label);
	}
	return { contribution_by_id, contribution_ids, proposal_label_by_id };
};

/** Checks a set answer over the held pairs of the reviewer domain, counting the pairs whose singles differ. */
const check_review_joins = (
	form: string,
	root: PairRoot,
	answer: (caller: PairCaller) => ReadonlySet<string>,
	failures: Array<PairFailure>,
	witnesses: { held: number }
): number => {
	let checked = 0;
	const check = (check_name: string, caller: PairCaller, want: ReadonlySet<string>): void => {
		checked++;
		const got = answer(caller);
		const direction = pair_compare_sets(got, want);
		if (direction === null) return;
		const extra = new Set([...got].filter((x) => !want.has(x)));
		const missing = new Set([...want].filter((x) => !got.has(x)));
		failures.push({
			form,
			check: check_name,
			direction,
			case: `${pair_caller_label(caller)} ${pair_root_label(root)}`,
			got: `${pair_set_label(extra)} more`,
			want: `${pair_set_label(missing)} more`,
			grants: caller.held.length,
			caller
		});
	};
	for (const caller of REVIEW_SINGLE_CALLERS) {
		if (caller.held.length !== 1) continue;
		check('none and one held', caller, pair_union(answer(REVIEW_BARE_ACTOR), answer(caller)));
	}
	for (const caller of REVIEW_PAIR_CALLERS) {
		const [c1, c2] = pair_held_halves(caller, REVIEW_SINGLE_CALLERS);
		const answer_1 = answer(c1);
		const answer_2 = answer(c2);
		if (pair_compare_sets(answer_1, answer_2) !== null && pair_held_witness_eligible(c1, c2)) {
			witnesses.held++;
		}
		check('held pair', caller, pair_union(answer_1, answer_2));
	}
	return checked;
};

/** A review form bound to the store of its answers, as `AccessFormRun`. */
interface ReviewFormRun {
	readonly name: string;
	readonly record: (
		db: Db,
		viewer: CellViewer,
		seed: ReviewSeed,
		root: PairRoot,
		caller: PairCaller
	) => Promise<void>;
	readonly check: () => void;
}

/** Binds a review form, its answer a set of labels. */
const bind_review_form = (
	name: string,
	run: (db: Db, viewer: CellViewer, seed: ReviewSeed) => Promise<Set<string>>
): ReviewFormRun => {
	const answers: Map<PairRoot, Map<PairCaller, Set<string>>> = new Map();
	// a form that throws stops recording and fails its own test, not the others'
	let failed: { error: unknown } | null = null;
	return {
		name,
		record: async (db, viewer, seed, root, caller) => {
			if (failed) return;
			let answer: Set<string>;
			try {
				answer = await run(db, viewer, seed);
			} catch (error) {
				failed = { error };
				return;
			}
			let by_caller = answers.get(root);
			if (!by_caller) answers.set(root, (by_caller = new Map()));
			by_caller.set(caller, answer);
		},
		check: () => {
			if (failed) throw failed.error;
			const failures: Array<PairFailure> = [];
			const witnesses = { held: 0 };
			let checked = 0;
			for (const root of PAIR_ROOTS) {
				const by_caller = answers.get(root);
				assert.ok(by_caller, `no answers recorded for ${pair_root_label(root)}`);
				const answer = (caller: PairCaller): ReadonlySet<string> => {
					const got = by_caller.get(caller);
					assert.ok(got, `no answer for ${pair_caller_label(caller)}`);
					return got;
				};
				checked += check_review_joins(name, root, answer, failures, witnesses);
			}
			assert_no_pair_failures(failures, checked);
			assert_pair_witnessed(name, 'held pair', witnesses.held);
		}
	};
};

const REVIEW_FORMS: ReadonlyArray<ReviewFormRun> = [
	bind_review_form('query_cell_list steward', async (db, viewer, seed) => {
		const rows = await query_cell_list(
			{ db },
			{ viewer, moderator_roles: MODERATOR_ROLES, ids: seed.contribution_ids, limit: UNBOUNDED }
		);
		return new Set(
			rows.map((r) => {
				const contribution = seed.contribution_by_id.get(r.id);
				assert.ok(contribution, `a listed cell no seed wrote: ${r.id}`);
				return pair_contribution_label(contribution);
			})
		);
	}),
	bind_review_form('query_cell_proposal_list', async (db, viewer, seed) => {
		const rows = await query_cell_proposal_list(
			{ db },
			{ state: 'open', viewer, moderator_roles: MODERATOR_ROLES, limit: UNBOUNDED }
		);
		return new Set(
			rows.map((r) => {
				const label = seed.proposal_label_by_id.get(r.id);
				assert.ok(label, `a listed proposal no seed wrote: ${r.id}`);
				return label;
			})
		);
	})
];

/** Seeds every root shape once, and records every review form's answers on it. */
const record_review_forms = async (): Promise<void> => {
	for (const root of PAIR_ROOTS) {
		await with_fork(async (db, ids) => {
			const seed = await seed_review(db, ids, root);
			for (const caller of REVIEW_CALLERS) {
				const viewer = to_viewer(caller, ids);
				for (const form of REVIEW_FORMS) await form.record(db, viewer, seed, root, caller);
			}
		});
	}
};

const form_named = <F extends { readonly name: string }>(
	forms: ReadonlyArray<F>,
	name: string
): F => {
	const form = forms.find((f) => f.name === name);
	assert.ok(form, `no form ${name}`);
	return form;
};

describe('the SQL cell forms against their own singles', () => {
	// one pass over the seeds answers every form; each test then checks one
	beforeAll(async () => {
		await record_access_forms();
		await record_review_forms();
	}, RECORD_TIMEOUT_MS);

	test('query_cell_list', () => {
		form_named(ACCESS_FORMS, 'query_cell_list').check();
	});

	test('query_cell_list with shared_with_caller_only', () => {
		form_named(ACCESS_FORMS, 'query_cell_list shared_with').check();
	});

	test('query_cell_load_many_within', () => {
		form_named(ACCESS_FORMS, 'query_cell_load_many_within').check();
	});

	test('query_cell_item_list_for_parent, for the relation lists', () => {
		form_named(ACCESS_FORMS, 'query_cell_item_list_for_parent').check();
	});

	test('query_cell_grants_for_caller_in_cells', () => {
		form_named(ACCESS_FORMS, 'query_cell_grants_for_caller_in_cells').check();
	});

	test('query_cell_grants_for_caller_in_cells returns a lone grant exactly when query_cell_list lists its cell', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		const seen = { listed: 0, unlisted: 0 };
		const scoped = { listed: 0, unlisted: 0 };
		for (const [cell, caller, grants] of cross_form_cases()) {
			checked++;
			const listed = LIST_FORM.single_answer(cell, caller, grants);
			seen[listed ? 'listed' : 'unlisted']++;
			// a role grant at a scope, on a caller holding its role: where a scope compare decides
			const [g] = grants;
			if (
				g !== undefined &&
				g.role !== null &&
				g.scope !== null &&
				caller.held.some((h) => h.role === g.role)
			) {
				scoped[listed ? 'listed' : 'unlisted']++;
			}
			const want: ReadonlySet<string> = new Set(listed ? grants.map(pair_grant_label) : []);
			const got = GRANTS_FOR_CALLER_FORM.single_answer(cell, caller, grants);
			const direction = pair_compare_sets(got, want);
			if (direction === null) continue;
			failures.push({
				form: 'query_cell_grants_for_caller_in_cells',
				check: 'against query_cell_list',
				direction,
				case: `${pair_caller_label(caller)} ${pair_cell_label(cell)} ${pair_grants_label(grants)}`,
				got: pair_set_label(got),
				want: pair_set_label(want),
				grants: grants.length + caller.held.length,
				caller
			});
		}
		assert_no_pair_failures(failures, checked);
		assert.ok(seen.listed > 0 && seen.unlisted > 0, 'the cases meet listed and unlisted cells');
		assert.ok(
			scoped.listed > 0 && scoped.unlisted > 0,
			'the cases meet a scoped role grant both matching and missing the held scope'
		);
	});

	test('query_cell_list, the steward arm', () => {
		form_named(REVIEW_FORMS, 'query_cell_list steward').check();
	});

	test('query_cell_proposal_list', () => {
		form_named(REVIEW_FORMS, 'query_cell_proposal_list').check();
	});
});
