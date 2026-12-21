/**
 * Strict target-visibility on relation reads.
 *
 * A caller who can view a parent/source cell must NOT learn about private
 * linked cells they cannot themselves view. Covers:
 *
 * - `cell_get` bundle: a public parent with one public + one private child
 *   (both as `cell_item` and `cell_field`) returns only the public targets
 *   to an unauthenticated viewer.
 * - forward `cell_item_list({parent_id})` / `cell_field_list({source_id})`:
 *   same filtering on the paginating list verbs.
 * - authed-viewer variant: a viewer-grant holder on a private parent sees
 *   only the children they can independently view.
 * - the bundle's limit counts viewable edges: hidden edges ahead of visible
 *   ones neither take a slot nor set `*_truncated`, which means more edges
 *   the caller may view; and its items order bytewise (`B Z Zz a a0`).
 *
 * Inverts visiones' loose posture (it bundled all relation targets).
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { cell_get_action_spec, CELL_RELATIONS_BUNDLE_LIMIT } from '#lib/auth/cell_action_specs.ts';
import {
	cell_item_insert_action_spec,
	cell_item_list_action_spec,
	type CellItemPosition
} from '#lib/auth/cell_item_action_specs.ts';
import {
	cell_field_set_action_spec,
	cell_field_list_action_spec,
	type CellFieldName
} from '#lib/auth/cell_field_action_specs.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { fractional_indices_between } from '@fuzdev/fuz_util/fractional_index.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import type { Db } from '#lib/db/db.ts';
import type { TestApp, TestAccount } from '#lib/testing/test_app.ts';
import { create_cell_test_app, create_cell, call } from './cell_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

/**
 * Wire `pub_child` + `priv_child` under `parent` as both ordered items and
 * named fields, using `owner`'s session (owner can edit parent + view both
 * children).
 */
const wire_children = async (
	app: TestApp,
	owner: TestAccount,
	parent_id: Uuid,
	pub_child: Uuid,
	priv_child: Uuid
): Promise<void> => {
	const headers = owner.create_session_headers();
	const [p0, p1] = fractional_indices_between(null, null, 2);
	const i0 = await call(
		app,
		cell_item_insert_action_spec,
		{ parent_id, child_id: pub_child, position: p0! as CellItemPosition },
		headers
	);
	assert.ok(i0.ok, JSON.stringify(i0));
	const i1 = await call(
		app,
		cell_item_insert_action_spec,
		{ parent_id, child_id: priv_child, position: p1! as CellItemPosition },
		headers
	);
	assert.ok(i1.ok, JSON.stringify(i1));
	const f0 = await call(
		app,
		cell_field_set_action_spec,
		{ source_id: parent_id, name: 'pub_link' as CellFieldName, target_id: pub_child },
		headers
	);
	assert.ok(f0.ok, JSON.stringify(f0));
	const f1 = await call(
		app,
		cell_field_set_action_spec,
		{ source_id: parent_id, name: 'priv_link' as CellFieldName, target_id: priv_child },
		headers
	);
	assert.ok(f1.ok, JSON.stringify(f1));
};

/**
 * Put `child_id` under `parent_id` at `count` positions `<prefix>000001`…,
 * and point `count` fields `<prefix>000001`… of it at `child_id`: past the
 * RPC budget, so raw rows.
 */
const seed_edges = async (
	db: Db,
	parent_id: Uuid,
	child_id: Uuid,
	prefix: string,
	count: number
): Promise<void> => {
	await db.query(
		`INSERT INTO cell_item (parent_id, position, child_id)
		 SELECT $1, $2 || lpad(n::text, 6, '0'), $3 FROM generate_series(1, $4::int) AS n`,
		[parent_id, prefix, child_id, count]
	);
	await db.query(
		`INSERT INTO cell_field (source_id, name, target_id)
		 SELECT $1, $2 || lpad(n::text, 6, '0'), $3 FROM generate_series(1, $4::int) AS n`,
		[parent_id, prefix, child_id, count]
	);
};

describe_db('cell relation visibility', (get_db) => {
	test('public parent bundle hides the private child from an anonymous viewer', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_owner' });
		const { id: parent } = await create_cell(app, {
			kind: 'collection',
			data: {},
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: pub_child } = await create_cell(app, {
			kind: 'note',
			data: { label: 'pub' },
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: priv_child } = await create_cell(app, {
			kind: 'note',
			data: { label: 'secret' },
			headers: owner.create_session_headers()
		});
		await wire_children(app, owner, parent, pub_child, priv_child);

		// Anonymous: only the public child surfaces.
		const got = await call(app, cell_get_action_spec, { id: parent });
		assert.ok(got.ok, JSON.stringify(got));
		assert.deepStrictEqual(
			got.result.items.map((i) => i.child_id),
			[pub_child]
		);
		assert.deepStrictEqual(
			got.result.fields.map((f) => f.target_id),
			[pub_child]
		);
		// One visible edge each, well under the bundle cap.
		assert.strictEqual(got.result.items_truncated, false);
		assert.strictEqual(got.result.fields_truncated, false);
	});

	test('forward item/field list filters the private child for an anonymous viewer', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_owner_list' });
		const { id: parent } = await create_cell(app, {
			kind: 'collection',
			data: {},
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: pub_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: priv_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			headers: owner.create_session_headers()
		});
		await wire_children(app, owner, parent, pub_child, priv_child);

		const items = await call(app, cell_item_list_action_spec, { parent_id: parent });
		assert.ok(items.ok, JSON.stringify(items));
		assert.deepStrictEqual(
			items.result.items.map((i) => i.child_id),
			[pub_child]
		);

		const fields = await call(app, cell_field_list_action_spec, { source_id: parent });
		assert.ok(fields.ok, JSON.stringify(fields));
		assert.deepStrictEqual(
			fields.result.items.map((f) => f.target_id),
			[pub_child]
		);
	});

	test('owner sees both children in their own bundle', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_owner_self' });
		const { id: parent } = await create_cell(app, {
			kind: 'collection',
			data: {},
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: pub_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			visibility: 'public',
			headers: owner.create_session_headers()
		});
		const { id: priv_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			headers: owner.create_session_headers()
		});
		await wire_children(app, owner, parent, pub_child, priv_child);

		const got = await call(
			app,
			cell_get_action_spec,
			{ id: parent },
			owner.create_session_headers()
		);
		assert.ok(got.ok, JSON.stringify(got));
		assert.strictEqual(got.result.items.length, 2);
		assert.strictEqual(got.result.fields.length, 2);
	});

	test('viewer-grant on a private parent sees only independently-viewable children', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_owner_grant' });
		const viewer = await app.create_account({ username: 'rel_viewer' });
		const { id: parent } = await create_cell(app, {
			kind: 'collection',
			data: {},
			headers: owner.create_session_headers()
		});
		const { id: shared_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			headers: owner.create_session_headers()
		});
		const { id: priv_child } = await create_cell(app, {
			kind: 'note',
			data: {},
			headers: owner.create_session_headers()
		});
		await wire_children(app, owner, parent, shared_child, priv_child);

		// Grant the viewer on parent AND on shared_child (but not priv_child).
		for (const cell_id of [parent, shared_child]) {
			const g = await call(
				app,
				cell_grant_create_action_spec,
				{ cell_id, level: 'viewer', principal: { kind: 'actor', actor_id: viewer.actor.id } },
				owner.create_session_headers()
			);
			assert.ok(g.ok, JSON.stringify(g));
		}

		const got = await call(
			app,
			cell_get_action_spec,
			{ id: parent },
			viewer.create_session_headers()
		);
		assert.ok(got.ok, JSON.stringify(got));
		assert.deepStrictEqual(
			got.result.items.map((i) => i.child_id),
			[shared_child]
		);
		assert.deepStrictEqual(
			got.result.fields.map((f) => f.target_id),
			[shared_child]
		);
	});
	test('an editor linking a far end it cannot view answers what a missing id does', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_owner_link' });
		const editor = await app.create_account({ username: 'rel_editor_link' });
		const owner_headers = owner.create_session_headers();
		const { id: parent } = await create_cell(app, {
			kind: 'collection',
			data: {},
			headers: owner_headers
		});
		const g = await call(
			app,
			cell_grant_create_action_spec,
			{ cell_id: parent, level: 'editor', principal: { kind: 'actor', actor_id: editor.actor.id } },
			owner_headers
		);
		assert.ok(g.ok, JSON.stringify(g));
		// the owner's private cell exists, and the editor can't view it
		const { id: hidden } = await create_cell(app, {
			kind: 'note',
			data: {},
			headers: owner_headers
		});
		const missing = '00000000-0000-0000-0000-000000000000' as Uuid;
		const headers = editor.create_session_headers();
		const [position] = fractional_indices_between(null, null, 1);
		const field_set = (target_id: Uuid) =>
			call(
				app,
				cell_field_set_action_spec,
				{ source_id: parent, name: 'link' as CellFieldName, target_id },
				headers
			);
		const item_insert = (child_id: Uuid) =>
			call(
				app,
				cell_item_insert_action_spec,
				{ parent_id: parent, child_id, position: position! as CellItemPosition },
				headers
			);
		for (const link of [field_set, item_insert]) {
			const refused = await link(hidden);
			const absent = await link(missing);
			assert.ok(!refused.ok, JSON.stringify(refused));
			assert.ok(!absent.ok, JSON.stringify(absent));
			assert.strictEqual(refused.status, 404);
			assert.deepStrictEqual(
				{ status: refused.status, error: refused.error },
				{ status: absent.status, error: absent.error }
			);
		}
		// the owner views every far end, so an edge that landed would show
		const got = await call(app, cell_get_action_spec, { id: parent }, owner_headers);
		assert.ok(got.ok, JSON.stringify(got));
		assert.deepStrictEqual(got.result.items, []);
		assert.deepStrictEqual(got.result.fields, []);
	});

	describe('the bundle limit counts viewable edges', () => {
		const LIMIT = CELL_RELATIONS_BUNDLE_LIMIT;
		const setup = async () => {
			const app = await create_cell_test_app(get_db);
			const owner = await app.create_account({ username: 'rel_bundle_owner' });
			const headers = owner.create_session_headers();
			const make = async (visibility: 'public' | 'private'): Promise<Uuid> =>
				(await create_cell(app, { kind: 'note', data: {}, visibility, headers })).id;
			const parent = await make('public');
			const hidden = await make('private');
			const shown = await make('public');
			// more hidden edges than the limit, every one ahead of the visible ones
			await seed_edges(get_db(), parent, hidden, 'a', LIMIT + 3);
			const get = async (as_owner: boolean) => {
				const got = await call(
					app,
					cell_get_action_spec,
					{ id: parent },
					as_owner ? headers : undefined
				);
				assert.ok(got.ok, JSON.stringify(got));
				return got.result;
			};
			return { parent, hidden, shown, get };
		};

		test('hidden edges ahead neither crowd out a visible one nor count', async () => {
			const { parent, shown, get } = await setup();
			await seed_edges(get_db(), parent, shown, 'b', 1);
			const anon = await get(false);
			assert.deepStrictEqual(
				anon.items.map((i) => i.child_id),
				[shown]
			);
			assert.deepStrictEqual(
				anon.fields.map((f) => f.target_id),
				[shown]
			);
			assert.strictEqual(anon.items_truncated, false);
			assert.strictEqual(anon.fields_truncated, false);
			// the owner views every far end: past the limit, so truncated
			const owned = await get(true);
			assert.strictEqual(owned.items.length, LIMIT);
			assert.strictEqual(owned.fields.length, LIMIT);
			assert.strictEqual(owned.items_truncated, true);
			assert.strictEqual(owned.fields_truncated, true);
		});

		test('exactly the limit visible is whole; one more is truncated', async () => {
			const { parent, shown, get } = await setup();
			await seed_edges(get_db(), parent, shown, 'b', LIMIT);
			const whole = await get(false);
			assert.strictEqual(whole.items.length, LIMIT);
			assert.strictEqual(whole.fields.length, LIMIT);
			assert.ok(whole.items.every((i) => i.child_id === shown));
			assert.ok(whole.fields.every((f) => f.target_id === shown));
			assert.strictEqual(whole.items_truncated, false);
			assert.strictEqual(whole.fields_truncated, false);

			await seed_edges(get_db(), parent, shown, 'c', 1);
			const past = await get(false);
			assert.strictEqual(past.items.length, LIMIT);
			assert.strictEqual(past.fields.length, LIMIT);
			assert.strictEqual(past.items_truncated, true);
			assert.strictEqual(past.fields_truncated, true);
			// the first `LIMIT` visible, in order: the one past it is left out
			assert.strictEqual(past.items.at(-1)!.position, `b${String(LIMIT).padStart(6, '0')}`);
		});
	});

	test('the bundle orders items bytewise, whatever the database collation', async () => {
		const app = await create_cell_test_app(get_db);
		const owner = await app.create_account({ username: 'rel_bundle_order' });
		const headers = owner.create_session_headers();
		const { id: parent } = await create_cell(app, { kind: 'collection', data: {}, headers });
		const { id: child } = await create_cell(app, { kind: 'note', data: {}, headers });
		for (const position of ['a0', 'Zz', 'a', 'B', 'Z']) {
			const r = await call(
				app,
				cell_item_insert_action_spec,
				{ parent_id: parent, child_id: child, position: position as CellItemPosition },
				headers
			);
			assert.ok(r.ok, JSON.stringify(r));
		}
		const got = await call(app, cell_get_action_spec, { id: parent }, headers);
		assert.ok(got.ok, JSON.stringify(got));
		// a locale (`en_US.UTF-8`) sorts `a a0 B Z Zz`
		assert.deepStrictEqual(
			got.result.items.map((i) => i.position),
			['B', 'Z', 'Zz', 'a', 'a0']
		);
	});
});
