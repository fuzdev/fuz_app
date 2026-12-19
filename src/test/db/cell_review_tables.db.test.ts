/**
 * The review record's tables, `cell_proposal` and `cell_review_decision`, which
 * no verb reads or writes but the schema still carries: their CHECKs, their
 * cascade with the cell, and their place on the db-admin delete floor. Twin of
 * the Rust `fuz_cell` `cell_review_reads` constraint tests.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { query_cell_create } from '#lib/db/cell_queries.ts';
import { NON_DELETABLE_TABLES } from '#lib/http/db_routes.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../cell_db_fixture.ts';

/** A stamp with no FK: the tables name their actors by provenance alone. */
const ACTOR = '11111111-1111-4111-8111-111111111111' as Uuid;

describe_db('the review tables', (get_db) => {
	/** A root, a contribution under it, and an open proposal on the contribution. */
	const seed = async () => {
		const deps = { db: get_db() };
		const root = await query_cell_create(deps, { data: {} });
		const cell = await query_cell_create(deps, {
			data: {},
			parent_id: root.id,
			root_id: root.id
		});
		const proposal = await get_db().query_one<{ id: Uuid }>(
			`INSERT INTO cell_proposal (cell_id, root_id, created_by, base_revision, ops, state)
			 VALUES ($1, $2, $3, 0, '[]'::jsonb, 'open') RETURNING id`,
			[cell.id, root.id, ACTOR]
		);
		assert.ok(proposal);
		return { cell_id: cell.id, proposal_id: proposal.id };
	};

	const refuses = async (sql: string, params: Array<unknown>, constraint: string) => {
		try {
			await get_db().query(sql, params);
		} catch (err) {
			assert.include(String(err), constraint);
			return;
		}
		assert.fail(`${constraint} admitted it`);
	};

	const decide = (cell_id: Uuid, proposal_id: Uuid | null, reason: string | null, revision = 0) =>
		get_db().query(
			`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
			 VALUES ($1, $2, $3, 'reject', $4, $5)`,
			[cell_id, proposal_id, ACTOR, reason, revision]
		);

	test('a hard delete of the cell cascades its proposals and decisions', async () => {
		const { cell_id, proposal_id } = await seed();
		await decide(cell_id, null, null);
		await decide(cell_id, proposal_id, null);
		const count = async (table: string) =>
			(
				await get_db().query<{ n: number }>(
					`SELECT COUNT(*)::int AS n FROM ${table} WHERE cell_id = $1`,
					[cell_id]
				)
			)[0]!.n;
		assert.strictEqual(await count('cell_proposal'), 1);
		assert.strictEqual(await count('cell_review_decision'), 2);
		await get_db().query('DELETE FROM cell WHERE id = $1', [cell_id]);
		assert.strictEqual(await count('cell_proposal'), 0);
		assert.strictEqual(await count('cell_review_decision'), 0);
	});

	test('the CHECKs hold revisions non-negative, ops an array and a reason to its bound', async () => {
		const { cell_id, proposal_id } = await seed();
		await refuses(
			'UPDATE cell_proposal SET revision = -1 WHERE id = $1',
			[proposal_id],
			'cell_proposal_revision_nonnegative'
		);
		await refuses(
			'UPDATE cell_proposal SET base_revision = -1 WHERE id = $1',
			[proposal_id],
			'cell_proposal_base_revision_nonnegative'
		);
		for (const ops of ['{}', '1', '"x"', 'null']) {
			await refuses(
				'UPDATE cell_proposal SET ops = $2::jsonb WHERE id = $1',
				[proposal_id, ops],
				'cell_proposal_ops_array'
			);
		}
		// the reason's bound, 2000 characters
		await decide(cell_id, proposal_id, 'x'.repeat(2000));
		await refuses(
			`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
			 VALUES ($1, $2, $3, 'reject', $4, 0)`,
			[cell_id, proposal_id, ACTOR, 'x'.repeat(2001)],
			'cell_review_decision_reason_length'
		);
		await refuses(
			`INSERT INTO cell_review_decision (cell_id, proposal_id, decided_by, verdict, reason, decided_revision)
			 VALUES ($1, $2, $3, 'reject', NULL, -1)`,
			[cell_id, proposal_id, ACTOR],
			'cell_review_decision_revision_nonnegative'
		);
	});

	test('both sit on the db-admin delete floor', () => {
		assert.include(NON_DELETABLE_TABLES, 'cell_proposal');
		assert.include(NON_DELETABLE_TABLES, 'cell_review_decision');
	});
});
