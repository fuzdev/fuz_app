/**
 * Role-scope matching in the SQL forms, held to the stated cases of
 * `../cell_role_scope_cases.ts`, as `../auth/cell_authorize.role_scope.test.ts` holds the
 * in-memory predicates. Each case's caller is bound through
 * `cell_viewer_from_auth`, and each form must answer as the case says:
 *
 * - `query_cell_list`, general and `shared_with_caller_only`,
 *   `query_cell_load_many_within`, and `query_cell_item_list_for_parent` (every
 *   relation list embeds the same `can_view_cell_sql`): the case's cell exactly
 *   when it says view. The cell is another actor's, so a grant that gives view
 *   also puts it in the caller's `shared_with: 'me'` list.
 * - `query_cell_grants_for_caller_in_cells`: the case's grant exactly when it
 *   names the caller, whatever its level or the cell's review marker: the
 *   statement's `shared_with: 'me'` line, every grant naming the caller.
 * - `cell_access_sql`: `'edit'` when the case says edit, else `'view'` when it
 *   says view, else `'none'`; never `'manage'`, since the cell is another
 *   actor's and no case holds the global `admin` grant.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_create_account_with_actor } from '#lib/auth/account_queries.ts';
import { cell_viewer_from_auth } from '#lib/auth/cell_authorize.ts';
import type { RequestContext } from '#lib/auth/request_context.ts';
import {
	query_cell_create,
	query_cell_list,
	query_cell_load_many_within
} from '#lib/db/cell_queries.ts';
import {
	query_cell_grant_create,
	query_cell_grants_for_caller_in_cells
} from '#lib/db/cell_grant_queries.ts';
import {
	query_cell_item_insert,
	query_cell_item_list_for_parent
} from '#lib/db/cell_item_queries.ts';
import {
	caller_role_grants_cte,
	cell_access_sql,
	cell_viewer_params,
	type CellViewer
} from '#lib/db/cell_access_sql.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_test_context } from '#lib/testing/entities.ts';

import { SCOPE_CASES, type ScopeCase, type ScopeCaseSym } from '../cell_role_scope_cases.ts';
import { describe_db } from '../cell_db_fixture.ts';

const SCOPE_ID: Record<ScopeCaseSym, Uuid> = {
	S: '05000000-0000-4000-8000-000000000005' as Uuid,
	T: '07000000-0000-4000-8000-000000000007' as Uuid
};

const scope_id = (sym: ScopeCaseSym | null): Uuid | null => (sym === null ? null : SCOPE_ID[sym]);

/** No bound a test's rows reach. */
const UNBOUNDED = 1_000_000;

interface Seeded {
	readonly c: ScopeCase;
	readonly cell_id: Uuid;
	readonly grant_id: Uuid;
	readonly viewer: CellViewer;
}

interface Seed {
	readonly hub: Uuid;
	readonly cases: Array<Seeded>;
}

/**
 * Seeds a cell per case, private and owned by another actor, with the case's
 * grant, each an item of a public system hub; and binds each case's caller.
 */
const seed = async (deps: QueryDeps): Promise<Seed> => {
	const { actor: owner } = await query_create_account_with_actor(deps, {
		username: 'scope_owner',
		password_hash: 'x'
	});
	const { actor: caller } = await query_create_account_with_actor(deps, {
		username: 'scope_caller',
		password_hash: 'x'
	});
	const hub = (await query_cell_create(deps, { data: {}, visibility: 'public', created_by: null }))
		.id;
	const cases: Array<Seeded> = [];
	for (const [i, c] of SCOPE_CASES.entries()) {
		const cell = await query_cell_create(deps, {
			data: {},
			visibility: 'private',
			review_state: c.review,
			created_by: owner.id
		});
		const grant = await query_cell_grant_create(deps, {
			cell_id: cell.id,
			level: c.grant.level,
			principal: { kind: 'role', role: c.grant.role, scope_id: scope_id(c.grant.scope) },
			granted_by: owner.id
		});
		await query_cell_item_insert(deps, {
			parent_id: hub,
			position: `p${String(i).padStart(3, '0')}`,
			child_id: cell.id
		});
		const base = create_test_context([
			{
				actor_id: caller.id,
				role: c.held.role,
				scope_kind: c.held.scope === null ? null : 'space',
				scope_id: scope_id(c.held.scope)
			}
		]);
		const auth: RequestContext = { ...base, actor: { ...base.actor, id: caller.id } };
		cases.push({ c, cell_id: cell.id, grant_id: grant.id, viewer: cell_viewer_from_auth(auth) });
	}
	return { hub, cases };
};

/**
 * Checks one form over every case: `answer` is what the form gave the case's
 * caller, `want` what the case says. Fails naming every case it departs on.
 */
const check_cases = async (
	seeded: Seed,
	answer: (s: Seeded) => Promise<boolean>,
	want: (c: ScopeCase) => boolean
): Promise<void> => {
	const wrong: Array<string> = [];
	for (const s of seeded.cases) {
		const got = await answer(s);
		if (got !== want(s.c)) wrong.push(`${s.c.name}: got ${got}`);
	}
	assert.deepEqual(wrong, [], 'cases the form answers otherwise than stated');
};

const view = (c: ScopeCase): boolean => c.view;

describe_db('role-scope matching, the SQL forms', (get_db) => {
	test('query_cell_list lists the cell exactly when the case gives view', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		await check_cases(
			seeded,
			async (s) =>
				(
					await query_cell_list(deps, {
						viewer: s.viewer,
						moderator_roles: [],
						ids: [s.cell_id],
						limit: UNBOUNDED
					})
				).some((r) => r.id === s.cell_id),
			view
		);
	});

	test('shared_with: me lists the cell exactly when the case gives view', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		await check_cases(
			seeded,
			async (s) =>
				(
					await query_cell_list(deps, {
						viewer: s.viewer,
						moderator_roles: [],
						ids: [s.cell_id],
						limit: UNBOUNDED,
						shared_with_caller_only: true
					})
				).some((r) => r.id === s.cell_id),
			view
		);
	});

	test('query_cell_load_many_within loads the cell exactly when the case gives view', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		await check_cases(
			seeded,
			async (s) => {
				const rows = await query_cell_load_many_within(deps, s.viewer, [s.cell_id], UNBOUNDED);
				assert.ok(rows, 'the load refused a set within its bound');
				return rows.some((r) => r.id === s.cell_id);
			},
			view
		);
	});

	test('a relation list shows the cell exactly when the case gives view', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		await check_cases(
			seeded,
			async (s) =>
				(await query_cell_item_list_for_parent(deps, s.viewer, seeded.hub)).some(
					(i) => i.child_id === s.cell_id
				),
			view
		);
	});

	test('query_cell_grants_for_caller_in_cells returns the grant exactly when it names the caller', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		await check_cases(
			seeded,
			async (s) => {
				const ids = (await query_cell_grants_for_caller_in_cells(deps, [s.cell_id], s.viewer)).map(
					(g) => g.id
				);
				assert.ok(
					ids.every((id) => id === s.grant_id),
					`${s.c.name}: a grant no case seeded on its cell`
				);
				return ids.length > 0;
			},
			(c) => c.names_caller
		);
	});
	test('cell_access_sql answers the level the case gives, never manage', async () => {
		const deps = { db: get_db() };
		const seeded = await seed(deps);
		const wrong: Array<string> = [];
		for (const s of seeded.cases) {
			const rows = await deps.db.query<{ access: string }>(
				`WITH ${caller_role_grants_cte('$3', '$4')}
				 SELECT ${cell_access_sql('c', { is_admin: '$1', actor_id: '$2' })} AS access
				 FROM cell c WHERE c.id = $5`,
				[...cell_viewer_params(s.viewer), s.cell_id]
			);
			assert.strictEqual(rows.length, 1, `${s.c.name}: the level read missed the cell`);
			const want = s.c.edit ? 'edit' : s.c.view ? 'view' : 'none';
			if (rows[0]!.access !== want) wrong.push(`${s.c.name}: got ${rows[0]!.access}, want ${want}`);
		}
		assert.deepEqual(wrong, [], 'cases the level answers otherwise than stated');
	});
});
