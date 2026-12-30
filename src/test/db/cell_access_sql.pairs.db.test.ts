/**
 * The pair check of the SQL cell forms: each held to the model of the cell
 * rules (`../cell_model.ts`) over the pair domain (`../cell_pairs.ts`).
 *
 * - The access forms, each over every caller with at most one held role grant
 *   and every list of at most two cell grants, and every caller holding two
 *   role grants with at most one cell grant: `cell_access_sql` (the level),
 *   `query_cell_for_caller`'s level (called the one read below: a read
 *   the cell gates decide on, run once a cell), `query_cell_access_for_caller`
 *   (that statement's level alone, the read after a row lock),
 *   `query_cell_find` (its general predicate), `query_cell_find` with
 *   `shared_with_caller_only`, `query_cell_load_many_within`,
 *   `query_cell_load_many_in_order`, and
 *   `query_cell_item_find_for_list` for the relation finds (every relation
 *   find embeds the same `can_view_cell_sql` text, aliased, so one stands for
 *   them all), and `query_cell_grants_for_caller_in_cells` against the grants
 *   the model says name the caller. And, across two forms, over the singles:
 *   on another actor's private cell, for a caller without the global `admin`
 *   grant, grants-for-caller returns the cell's lone grant exactly when
 *   `query_cell_find` lists the cell.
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
 * whose two singles differ in the form's own answers (`assert_pair_witnessed`;
 * for held pairs, one without the global `admin` grant, which binds as a flag
 * apart from the role grants). The read back catches a seed built wrong, and
 * the floor a readout that answers alike everywhere. The one read takes a
 * request context, built back from the case's caller
 * (`../cell_caller_context.ts`), which asserts the context binds that same
 * caller.
 *
 * @module
 */

import { describe, test, assert, beforeAll } from 'vitest';

import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import { CELL_MIGRATION_NS } from '#lib/db/cell_migrations.ts';
import { FACT_MIGRATION_NS } from '#lib/db/fact_migrations.ts';
import type { Db } from '#lib/db/db.ts';
import { run_migrations } from '#lib/db/migrate.ts';
import {
	query_cell_access_for_caller,
	query_cell_for_caller,
	query_cell_find,
	query_cell_load_many_in_order,
	query_cell_load_many_within
} from '#lib/db/cell_queries.ts';
import { query_cell_grants_for_caller_in_cells } from '#lib/db/cell_grant_queries.ts';
import { query_cell_item_find_for_list } from '#lib/db/cell_item_queries.ts';
import {
	caller_role_grants_cte,
	cell_access_sql,
	cell_caller_from_auth,
	cell_caller_params,
	type CellCaller
} from '#lib/db/cell_access_sql.ts';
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
	pair_grant_label,
	pair_grant_pairs,
	pair_grants_label,
	pair_held_halves,
	pair_held_pair_callers,
	pair_set_label,
	pair_single_callers,
	PAIR_ACCESS_HELD,
	PAIR_CELLS,
	PAIR_GRANTS,
	PAIR_GRANT_LISTS_AT_MOST_ONE,
	type PairActorSym,
	type PairCaller,
	type PairDirection,
	type PairCell,
	type PairFailure,
	type PairGrant,
	type PairHeld,
	type PairSym
} from '../cell_pairs.ts';
import {
	model_access,
	model_access_includes,
	model_grants_naming,
	model_shared_with,
	type ModelAccess
} from '../cell_model.ts';
import { cell_caller_context } from '../cell_caller_context.ts';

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
			T: '07000000-0000-4000-8000-000000000007' as Uuid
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

// --- the caller adapter: a case into a request context, bound by `cell_caller_from_auth`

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

/** The caller a case binds, its context's label read back first. */
const to_caller = (caller: PairCaller, ids: SymIds): CellCaller => {
	const ctx = to_context(caller, ids);
	assert.strictEqual(
		read_context(ctx, ids),
		pair_caller_label(caller),
		'the adapter read back another caller'
	);
	return cell_caller_from_auth(ctx);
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
		`INSERT INTO cell (id, data, visibility, created_by)
		 SELECT id, '{}'::jsonb, $2::text, $3::uuid FROM unnest($1::uuid[]) AS t(id)`,
		[cell_ids, cell.visibility, sym_id(cell.created_by)]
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
		`INSERT INTO cell_item (list_id, position, item_id)
		 SELECT $1::uuid, lpad(n::text, 6, '0'), id FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id, n)`,
		[hub, cell_ids]
	);

	// read every row back, and compare its label with the case's
	const read = create_sym_reader(ids);
	const cells = await db.query<{
		id: Uuid;
		visibility: PairCell['visibility'];
		created_by: Uuid | null;
		live: boolean;
	}>(
		`SELECT id, visibility, created_by, deleted_at IS NULL AS live FROM cell WHERE id = ANY($1::uuid[])`,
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
	const items = await db.query<{ item_id: Uuid }>(
		`SELECT item_id FROM cell_item WHERE list_id = $1`,
		[hub]
	);
	assert.strictEqual(cells.length, cell_ids.length);
	assert.strictEqual(grants.length, grant_rows.length);
	assert.deepEqual(
		items.map((i) => i.item_id).sort(),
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
				visibility: c.visibility
			},
			grant_labels_by_cell.get(c.id) ?? []
		);
		assert.strictEqual(got, want_label.get(c.id), 'a seeded cell read back as another case');
	}
	return { hub, cell_by_grants, cell_ids, grant_label_by_id, grant_cell_by_id };
};

/**
 * A form over the access domain: its answer for one caller on each seeded
 * cell, by cell id, the model's answer on a case, and how two answers compare.
 */
interface AccessForm<T> {
	readonly name: string;
	readonly run: (db: Db, caller: CellCaller, seed: AccessSeed) => Promise<Map<string, T>>;
	/** The answer on a cell `run` names no answer for. */
	readonly empty: T;
	readonly model: (caller: PairCaller, cell: PairCell, grants: ReadonlyArray<PairGrant>) => T;
	readonly compare: (got: T, want: T) => PairDirection | null;
	readonly label: (a: T) => string;
}

/** The model's view of a cell. */
const model_views = (
	caller: PairCaller,
	cell: PairCell,
	grants: ReadonlyArray<PairGrant>
): boolean => model_access_includes(model_access(caller, cell, grants), 'view');

/** A list form's answer: the cells it lists, the model's view unless it says otherwise. */
const view_form = (
	name: string,
	run: (db: Db, caller: CellCaller, seed: AccessSeed) => Promise<ReadonlyArray<string>>,
	model: AccessForm<boolean>['model'] = model_views
): AccessForm<boolean> => ({
	name,
	run: async (db, caller, seed) => new Map((await run(db, caller, seed)).map((id) => [id, true])),
	empty: false,
	model,
	compare: pair_compare_bool,
	label: String
});

const ACCESS_RANK: Record<ModelAccess, number> = { none: 0, view: 1, edit: 2, manage: 3 };

const compare_access_level = (got: ModelAccess, want: ModelAccess): PairDirection | null =>
	ACCESS_RANK[got] > ACCESS_RANK[want]
		? 'too_much'
		: ACCESS_RANK[got] < ACCESS_RANK[want]
			? 'too_little'
			: null;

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
 * Checks a form on one cell shape against the model: the grant half's answers
 * on every list of at most two grants, the held half's for the callers holding
 * two role grants. Counts, per half, the pairs whose two singles differ in the
 * form's own answers.
 */
const check_access_model = <T>(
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
		grants: ReadonlyArray<PairGrant>
	): void => {
		checked++;
		const got = answer(caller, grants);
		const want = form.model(caller, cell, grants);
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
		for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) check(by_grant, 'single', caller, grants);
		for (const pair of GRANT_PAIRS) {
			const [a, b] = pair;
			if (
				form.compare(by_grant(caller, single_list(a)), by_grant(caller, single_list(b))) !== null
			) {
				witnesses.grant++;
			}
			check(by_grant, 'grant pair', caller, pair);
		}
	}
	const by_held = answer_of(halves.held);
	for (const grants of PAIR_GRANT_LISTS_AT_MOST_ONE) {
		for (const caller of ACCESS_PAIR_CALLERS) {
			const [c1, c2] = pair_held_halves(caller, ACCESS_SINGLE_CALLERS);
			if (
				form.compare(by_held(c1, grants), by_held(c2, grants)) !== null &&
				pair_held_witness_eligible(c1, c2)
			) {
				witnesses.held++;
			}
			check(by_held, 'held pair', caller, grants);
		}
	}
	return checked;
};

/**
 * An access form bound to the store of its answers: `record` runs it for one
 * caller over one seed, and `check` holds every recorded shape to the model.
 * One seed serves every form, so each unit is seeded once.
 */
interface AccessFormRun {
	readonly name: string;
	readonly record: (
		db: Db,
		caller: CellCaller,
		seed: AccessSeed,
		cell: PairCell,
		half: AccessHalf,
		pair_caller: PairCaller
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
		record: async (db, caller, seed, cell, half, pair_caller) => {
			if (failed) return;
			let by_cell: Map<string, T>;
			try {
				by_cell = await form.run(db, caller, seed);
			} catch (error) {
				failed = { error };
				return;
			}
			let halves = answers.get(cell);
			if (!halves) answers.set(cell, (halves = { grant: new Map(), held: new Map() }));
			let by_list = halves[half].get(pair_caller);
			if (!by_list) halves[half].set(pair_caller, (by_list = new Map()));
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
				checked += check_access_model(form, cell, halves, failures, witnesses);
			}
			assert_no_pair_failures(failures, checked);
			assert_pair_witnessed(form.name, 'grant pair', witnesses.grant);
			assert_pair_witnessed(form.name, 'held pair', witnesses.held);
		}
	};
};

const FIND_FORM = bind_access_form(
	view_form('query_cell_find', async (db, caller) =>
		(await query_cell_find({ db }, { caller, limit: UNBOUNDED, data_bytes_max: UNBOUNDED })).map(
			(r) => r.id
		)
	)
);

const GRANTS_FOR_CALLER_FORM = bind_access_form<ReadonlySet<string>>({
	name: 'query_cell_grants_for_caller_in_cells',
	// the labels of the grants returned, by the seeded cell holding them
	run: async (db, caller, seed) => {
		const by_cell: Map<string, Set<string>> = new Map();
		for (const { id } of await query_cell_grants_for_caller_in_cells(
			{ db },
			seed.cell_ids,
			caller
		)) {
			const cell_id = seed.grant_cell_by_id.get(id);
			const label = seed.grant_label_by_id.get(id);
			assert.ok(cell_id && label, `a returned grant no seed wrote: ${id}`);
			by_cell.set(cell_id, (by_cell.get(cell_id) ?? new Set()).add(label));
		}
		return by_cell;
	},
	empty: new Set(),
	model: (caller, cell, grants) =>
		new Set(model_grants_naming(caller, cell, grants).map(pair_grant_label)),
	compare: pair_compare_sets,
	label: pair_set_label
});

/** `cell_access_sql` over every seeded cell: the level the one read will answer. */
const ACCESS_LEVEL_FORM = bind_access_form<ModelAccess>({
	name: 'cell_access_sql',
	run: async (db, caller, seed) => {
		const rows = await db.query<{ id: Uuid; access: ModelAccess }>(
			`WITH ${caller_role_grants_cte('$3', '$4')}
			 SELECT c.id, ${cell_access_sql('c', { is_admin: '$1', actor_id: '$2' })} AS access
			 FROM cell c WHERE c.id = ANY($5::uuid[])`,
			[...cell_caller_params(caller), seed.cell_ids]
		);
		assert.strictEqual(rows.length, seed.cell_ids.length, 'the level read missed a cell');
		return new Map(rows.map((r) => [r.id, r.access]));
	},
	empty: 'none',
	model: model_access,
	compare: compare_access_level,
	label: String
});

/** `query_cell_for_caller`'s level, one read a seeded cell: a read the cell gates decide on. */
const ONE_READ_FORM = bind_access_form<ModelAccess>({
	name: 'query_cell_for_caller',
	run: async (db, caller, seed) => {
		const by_cell: Map<string, ModelAccess> = new Map();
		for (const id of seed.cell_ids) {
			const read = await query_cell_for_caller({ db }, cell_caller_context(caller), id);
			assert.ok(read, 'the one read missed a cell');
			by_cell.set(id, read.access);
		}
		return by_cell;
	},
	empty: 'none',
	model: model_access,
	compare: compare_access_level,
	label: String
});

/**
 * `query_cell_access_for_caller`, one read a seeded cell: the one read's
 * statement projecting the level alone, what a gate reads after a row lock.
 */
const LEVEL_ONLY_FORM = bind_access_form<ModelAccess>({
	name: 'query_cell_access_for_caller',
	run: async (db, caller, seed) => {
		const by_cell: Map<string, ModelAccess> = new Map();
		for (const id of seed.cell_ids) {
			const access = await query_cell_access_for_caller({ db }, cell_caller_context(caller), id);
			assert.ok(access, 'the level-only read missed a cell');
			by_cell.set(id, access);
		}
		return by_cell;
	},
	empty: 'none',
	model: model_access,
	compare: compare_access_level,
	label: String
});

/** The SQL access forms, each answering one caller over a seed. */
const ACCESS_FORMS: ReadonlyArray<AccessFormRun> = [
	ACCESS_LEVEL_FORM,
	ONE_READ_FORM,
	LEVEL_ONLY_FORM,
	FIND_FORM,
	bind_access_form(
		view_form(
			'query_cell_find shared_with',
			async (db, caller) =>
				(
					await query_cell_find(
						{ db },
						{
							caller,
							limit: UNBOUNDED,
							data_bytes_max: UNBOUNDED,
							shared_with_caller_only: true
						}
					)
				).map((r) => r.id),
			model_shared_with
		)
	),
	bind_access_form(
		view_form('query_cell_load_many_in_order', async (db, caller, seed) =>
			(await query_cell_load_many_in_order({ db }, caller, seed.cell_ids, UNBOUNDED)).map(
				(r) => r.id
			)
		)
	),
	bind_access_form(
		view_form('query_cell_load_many_within', async (db, caller, seed) => {
			const rows = await query_cell_load_many_within({ db }, caller, seed.cell_ids, UNBOUNDED);
			assert.ok(rows, 'the load refused a set within its bound');
			return rows.map((r) => r.id);
		})
	),
	bind_access_form(
		view_form('query_cell_item_find_for_list', async (db, caller, seed) =>
			(await query_cell_item_find_for_list({ db }, caller, seed.hub)).map((r) => r.item_id)
		)
	),
	GRANTS_FOR_CALLER_FORM
];

/**
 * The single-grant cases the cross-form check reads: another actor's private
 * cell, where a grant of either level is the only arm
 * that can admit; a caller without the global `admin` grant, whose bypass
 * lists every cell; and each grant alone.
 */
const cross_form_cases = (): Array<[PairCell, PairCaller, ReadonlyArray<PairGrant>]> =>
	PAIR_CELLS.filter((cell) => cell.created_by === 'O' && cell.visibility === 'private').flatMap(
		(cell) =>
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
					for (const pair_caller of unit.callers) {
						const caller = to_caller(pair_caller, ids);
						for (const form of ACCESS_FORMS) {
							await form.record(db, caller, seed, cell, half, pair_caller);
						}
					}
				});
			}
		}
	}
};

/** The form of `forms` named `name`. */
const form_named = <F extends { readonly name: string }>(
	forms: ReadonlyArray<F>,
	name: string
): F => {
	const form = forms.find((f) => f.name === name);
	assert.ok(form, `no form ${name}`);
	return form;
};

describe('the SQL cell forms against the model', () => {
	// one pass over the seeds answers every form; each test then checks one
	beforeAll(async () => {
		await record_access_forms();
	}, RECORD_TIMEOUT_MS);

	test('cell_access_sql', () => {
		form_named(ACCESS_FORMS, 'cell_access_sql').check();
	});

	test('query_cell_for_caller, the level', () => {
		form_named(ACCESS_FORMS, 'query_cell_for_caller').check();
	});

	test('query_cell_access_for_caller, the level alone', () => {
		form_named(ACCESS_FORMS, 'query_cell_access_for_caller').check();
	});

	test('query_cell_find', () => {
		form_named(ACCESS_FORMS, 'query_cell_find').check();
	});

	test('query_cell_find with shared_with_caller_only', () => {
		form_named(ACCESS_FORMS, 'query_cell_find shared_with').check();
	});

	test('query_cell_load_many_in_order', () => {
		form_named(ACCESS_FORMS, 'query_cell_load_many_in_order').check();
	});

	test('query_cell_load_many_within', () => {
		form_named(ACCESS_FORMS, 'query_cell_load_many_within').check();
	});

	test('query_cell_item_find_for_list, for the relation finds', () => {
		form_named(ACCESS_FORMS, 'query_cell_item_find_for_list').check();
	});

	test('query_cell_grants_for_caller_in_cells', () => {
		form_named(ACCESS_FORMS, 'query_cell_grants_for_caller_in_cells').check();
	});

	test('query_cell_grants_for_caller_in_cells returns a lone grant exactly when query_cell_find lists its cell', () => {
		const failures: Array<PairFailure> = [];
		let checked = 0;
		const seen = { listed: 0, unlisted: 0 };
		const scoped = { listed: 0, unlisted: 0 };
		for (const [cell, caller, grants] of cross_form_cases()) {
			checked++;
			const listed = FIND_FORM.single_answer(cell, caller, grants);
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
				check: 'against query_cell_find',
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
});
