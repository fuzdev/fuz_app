/**
 * The pages of whole cells that end where their `data` passes a bound:
 * `query_cell_find`, and `query_cell_load_many_in_order` behind `with_cells`.
 *
 * The model is the definition: the longest prefix of the matching rows, in the page's
 * order, whose `data` is within the bound, or the first row when it alone is past it.
 *
 * @module
 */

import { assert, test } from 'vitest';

import type { CellCaller } from '#lib/db/cell_access_sql.ts';
import { query_cell_grant_create } from '#lib/db/cell_grant_queries.ts';
import {
	query_cell_create,
	query_cell_data_bytes,
	query_cell_delete,
	query_cell_find,
	query_cell_load_many_in_order,
	type CellFindRow
} from '#lib/db/cell_queries.ts';
import type { FindPagePosition } from '#lib/db/find_page.ts';
import type { QueryDeps } from '#lib/db/query_deps.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { describe_db, seed_actor } from '../cell_db_fixture.ts';

const to_caller = (actor_id: Uuid): CellCaller => ({
	kind: 'actor',
	actor_id,
	is_admin: false,
	role_grants: []
});

/** `data` of an exact size, which `query_cell_data_bytes` confirms in the seed. */
const data_of_bytes = (bytes: number): { s: string } => {
	const room = bytes - '{"s": ""}'.length;
	// two bytes a character, so a bound that counted characters would differ
	return { s: 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2) };
};

const seed_cell = async (deps: QueryDeps, created_by: Uuid, bytes: number): Promise<Uuid> => {
	const data = data_of_bytes(bytes);
	assert.strictEqual(await query_cell_data_bytes(deps, data), bytes);
	return (await query_cell_create(deps, { data, created_by })).id;
};

/** How many of `sizes` a page holds: the longest prefix within `max`, and at least one. */
const model_page_length = (sizes: ReadonlyArray<number>, max: number): number => {
	let total = 0;
	let length = 0;
	for (const size of sizes) {
		total += size;
		if (length > 0 && total > max) break;
		length++;
		if (total > max) break;
	}
	return length;
};

/** The bounds worth asking of `sizes`: each prefix's total, and one either side of it. */
const edge_bounds = (sizes: ReadonlyArray<number>): Array<number> => {
	const bounds = new Set([0]);
	let total = 0;
	for (const size of sizes) {
		total += size;
		for (const bound of [total - 1, total, total + 1]) bounds.add(bound);
	}
	return [...bounds];
};

/** Assert `rows` is the page the model gives of `window`, each row naming the one after it. */
const assert_page = (
	rows: ReadonlyArray<Pick<CellFindRow, 'id' | 'page_next_id'>>,
	window: ReadonlyArray<Uuid>,
	sizes: ReadonlyMap<Uuid, number>,
	max: number,
	label: string
): void => {
	const length = model_page_length(
		window.map((id) => sizes.get(id)!),
		max
	);
	assert.deepEqual(
		rows.map((r) => [r.id, r.page_next_id]),
		window.slice(0, length).map((id, i) => [id, window[i + 1] ?? null]),
		label
	);
};

/** What the seeded cells' times count from. */
const EPOCH_MS = Date.UTC(2026, 0, 1);

describe_db('a page bounded by its data', (get_db) => {
	test('query_cell_find gives the longest prefix within the bound, in every order', async () => {
		const deps = { db: get_db() };
		const own = await seed_actor(deps, 'page_bytes_own');
		const other = await seed_actor(deps, 'page_bytes_other');
		const caller = to_caller(own);

		// `created` and `updated` are seconds, with ties that only the id orders
		const seeds: ReadonlyArray<{
			bytes: number;
			created: number;
			updated: number | null;
			view: 'own' | 'granted' | 'hidden';
		}> = [
			{ bytes: 20, created: 1, updated: null, view: 'own' },
			{ bytes: 35, created: 2, updated: 9, view: 'granted' },
			{ bytes: 5000, created: 2, updated: null, view: 'hidden' },
			{ bytes: 300, created: 2, updated: null, view: 'granted' },
			{ bytes: 21, created: 3, updated: 3, view: 'own' },
			{ bytes: 5000, created: 3, updated: 9, view: 'hidden' },
			{ bytes: 64, created: 3, updated: 9, view: 'granted' },
			{ bytes: 10, created: 4, updated: null, view: 'granted' },
			{ bytes: 47, created: 5, updated: null, view: 'own' }
		];
		const sizes: Map<Uuid, number> = new Map();
		const cells: Array<{ id: Uuid; created: number; updated: number; view: string }> = [];
		for (const { bytes, created, updated, view } of seeds) {
			const id = await seed_cell(deps, view === 'own' ? own : other, bytes);
			if (view === 'granted') {
				await query_cell_grant_create(deps, {
					cell_id: id,
					level: 'viewer',
					principal: { kind: 'actor', actor_id: own },
					granted_by: other
				});
			}
			const to_time = (seconds: number): string =>
				new Date(EPOCH_MS + seconds * 1000).toISOString();
			await deps.db.query(
				`UPDATE cell SET created_at = $2::timestamptz, updated_at = $3::timestamptz WHERE id = $1`,
				[id, to_time(created), updated === null ? null : to_time(updated)]
			);
			sizes.set(id, bytes);
			cells.push({ id, created, updated: updated ?? created, view });
		}

		let cut_short = 0;
		for (const shared_with_caller_only of [false, true]) {
			const listed = cells.filter((c) =>
				shared_with_caller_only ? c.view === 'granted' : c.view !== 'hidden'
			);
			for (const order_by of ['created_at', 'updated_at'] as const) {
				for (const order_direction of ['asc', 'desc'] as const) {
					const key = order_by === 'created_at' ? 'created' : 'updated';
					const expected = [...listed]
						.sort((a, b) => a[key] - b[key] || (a.id < b.id ? -1 : 1))
						.map((c) => c.id);
					if (order_direction === 'desc') expected.reverse();

					for (const data_bytes_max of edge_bounds(expected.map((id) => sizes.get(id)!))) {
						for (const limit of [2, 4, null]) {
							// every page, each after the last row of the one before
							let after: FindPagePosition | null = null;
							let given = 0;
							do {
								const rows: Array<CellFindRow> = await query_cell_find(deps, {
									caller,
									shared_with_caller_only,
									order_by,
									order_direction,
									limit,
									data_bytes_max,
									after
								});
								const window = expected.slice(given, limit === null ? undefined : given + limit);
								const label = JSON.stringify({
									shared_with_caller_only,
									order_by,
									order_direction,
									limit,
									data_bytes_max,
									given
								});
								assert_page(rows, window, sizes, data_bytes_max, label);
								if (rows.length < window.length) cut_short++;
								given += rows.length;
								const last = rows.at(-1)!;
								after = { micros: last.page_micros, id: last.id };
							} while (given < expected.length);
						}
					}
				}
			}
		}
		assert.isAbove(cut_short, 0, 'no page ended at the bound');
	}, 30_000);

	test('query_cell_find with nothing to list gives no row', async () => {
		const deps = { db: get_db() };
		const caller = to_caller(await seed_actor(deps, 'page_bytes_empty'));
		assert.deepEqual(await query_cell_find(deps, { caller, data_bytes_max: 0 }), []);
	});

	test('query_cell_load_many_in_order keeps the order given, each cell once', async () => {
		const deps = { db: get_db() };
		const own = await seed_actor(deps, 'in_order_own');
		const other = await seed_actor(deps, 'in_order_other');
		const caller = to_caller(own);
		const [a, b, c, d] = [
			await seed_cell(deps, own, 40),
			await seed_cell(deps, own, 25),
			await seed_cell(deps, own, 300),
			await seed_cell(deps, own, 12)
		];
		const hidden = await seed_cell(deps, other, 5000);
		const dead = await seed_cell(deps, own, 5000);
		await query_cell_delete(deps, dead);
		const unknown = '00000000-0000-4000-8000-000000000000' as Uuid;
		const sizes = new Map([
			[a, 40],
			[b, 25],
			[c, 300],
			[d, 12]
		]);

		// neither the order they were created in nor its reverse
		const ids = [hidden, c, dead, a, c, unknown, d, a, b, hidden];
		const expected = [c, a, d, b];
		for (const max of edge_bounds(expected.map((id) => sizes.get(id)!))) {
			const rows = await query_cell_load_many_in_order(deps, caller, ids, max);
			assert_page(rows, expected, sizes, max, `bound ${max}`);
		}
		assert.deepEqual(await query_cell_load_many_in_order(deps, caller, [], 1000), []);
		assert.deepEqual(await query_cell_load_many_in_order(deps, caller, [hidden, dead], 1000), []);
	});
});
