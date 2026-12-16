/**
 * `cell_delete` of a cell that is a scope tears the scope down.
 *
 * A cell whose kind a registered scope kind's `cell_kind` names
 * (`create_cell_scope_kind`, read through `cell_kind_is_scope`) is a scope,
 * and its delete is the scope's teardown, in the delete's transaction: every
 * active grant at the cell revoked and every pending offer there superseded,
 * reason `scope_destroyed` (`query_role_grant_revoke_for_scope`), with a
 * `role_grant_revoke` row per grant and a `role_grant_offer_supersede` row per
 * offer ahead of the `cell_delete` row (`emit_scope_teardown_audits`). Any
 * other cell's delete — a kind no scope kind names, a cell with no kind, a
 * kind whose `exists` is hand-written with no `cell_kind` — revokes nothing,
 * and a delete is not recursive, so a scope cell beneath the deleted one
 * keeps its grants. Deleting needs manage, so an `editor` grant on a scope
 * cell tears nothing down.
 *
 * Twin of the Rust `fuz_cell_actions` `tests/cell_delete_scope_teardown.rs`.
 *
 * @module
 */

import { assert, test } from 'vitest';

import { create_role_registry, type RoleRegistry } from '#lib/auth/role_schema.ts';
import { create_scope_kind_registry } from '#lib/auth/scope_kind_schema.ts';
import { create_cell_scope_kind } from '#lib/auth/grant_scope.ts';
import { GRANT_PATH_ADMIN } from '#lib/auth/grant_path_schema.ts';
import { cell_delete_action_spec, ERROR_CELL_NOT_FOUND } from '#lib/auth/cell_action_specs.ts';
import { cell_grant_create_action_spec } from '#lib/auth/cell_grant_action_specs.ts';
import { query_role_grant_offer_create } from '#lib/auth/role_grant_offer_queries.ts';
import { query_cell_create, query_cell_live_of_kind } from '#lib/db/cell_queries.ts';
import { create_test_role_grant_direct } from '#lib/testing/db_entities.ts';
import { install_audit_drift_guard } from '#lib/testing/audit_drift_guard.ts';
import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { create_cell, create_cell_test_app, call } from './cell_test_helpers.ts';
import { error_reason } from './rpc_test_helpers.ts';
import { describe_db } from '../cell_db_fixture.ts';

/** The scope kind, and the `cell.kind` of its scopes. */
const SCOPE_KIND = 'space';

/** A cell kind no scope kind names. */
const OTHER_KIND = 'note';

/** The role granted and offered at the scopes. */
const ROLE = 'member';

const role_specs = [
	{ name: ROLE, grant_paths: [GRANT_PATH_ADMIN], applicable_scope_kinds: [SCOPE_KIND] }
];

/** `space` a cell-backed scope kind. */
const roles = create_role_registry(role_specs, {
	scope_kinds: create_scope_kind_registry({ [SCOPE_KIND]: create_cell_scope_kind(SCOPE_KIND) })
});

/** `space` resolved by a hand-written `exists` over cells, naming no `cell_kind`. */
const roles_hand_written = create_role_registry(role_specs, {
	scope_kinds: create_scope_kind_registry({
		[SCOPE_KIND]: {
			exists: (deps, scope_id) => query_cell_live_of_kind(deps, scope_id, SCOPE_KIND)
		}
	})
});

/** A grant of `ROLE` to `actor_id` at `scope_id` (`null` for global). */
const seed_grant = async (db: Db, actor_id: Uuid, scope_id: Uuid | null): Promise<Uuid> =>
	(
		await create_test_role_grant_direct(db, {
			actor_id,
			role: ROLE,
			scope_kind: scope_id === null ? null : SCOPE_KIND,
			scope_id,
			granted_by: null
		})
	).id;

/** A pending offer of `ROLE` at `scope_id`. */
const seed_offer = async (
	db: Db,
	from_actor_id: Uuid,
	to_account_id: Uuid,
	scope_id: Uuid
): Promise<Uuid> =>
	(
		await query_role_grant_offer_create(
			{ db },
			{
				from_actor_id,
				to_account_id,
				role: ROLE,
				scope_kind: SCOPE_KIND,
				scope_id,
				expires_at: new Date(Date.now() + 60 * 60 * 1000)
			}
		)
	).id;

/** `{revoked_by, revoked_reason}` of a grant, `null` while it is active. */
const grant_revocation = async (
	db: Db,
	grant_id: Uuid
): Promise<{ revoked_by: Uuid | null; revoked_reason: string | null } | null> => {
	const row = await db.query_one<{
		revoked: boolean;
		revoked_by: Uuid | null;
		revoked_reason: string | null;
	}>(
		'SELECT revoked_at IS NOT NULL AS revoked, revoked_by, revoked_reason FROM role_grant WHERE id = $1',
		[grant_id]
	);
	assert.ok(row);
	return row.revoked ? { revoked_by: row.revoked_by, revoked_reason: row.revoked_reason } : null;
};

/** Whether an offer is superseded. */
const offer_superseded = async (db: Db, offer_id: Uuid): Promise<boolean> => {
	const row = await db.query_one<{ superseded: boolean }>(
		'SELECT superseded_at IS NOT NULL AS superseded FROM role_grant_offer WHERE id = $1',
		[offer_id]
	);
	assert.ok(row);
	return row.superseded;
};

/** The newest audit seq — the rows a case writes come after it. */
const audit_seq = async (db: Db): Promise<string> => {
	const row = await db.query_one<{ seq: string }>(
		'SELECT COALESCE(max(seq), 0)::text AS seq FROM audit_log'
	);
	assert.ok(row);
	return row.seq;
};

interface AuditRow {
	event_type: string;
	actor_id: Uuid | null;
	account_id: Uuid | null;
	target_account_id: Uuid | null;
	target_actor_id: Uuid | null;
	metadata: unknown;
}

/** Every audit row after `seq`, in order. */
const audit_rows_after = async (db: Db, seq: string): Promise<Array<AuditRow>> =>
	(
		await db.query<Omit<AuditRow, 'metadata'> & { metadata: string | null }>(
			`SELECT event_type, actor_id, account_id, target_account_id, target_actor_id,
			        metadata::text AS metadata
			 FROM audit_log WHERE seq > $1::bigint ORDER BY seq`,
			[seq]
		)
	).map((row) => ({
		...row,
		metadata: row.metadata === null ? null : (JSON.parse(row.metadata) as unknown)
	}));

describe_db('cell_delete tears down a cell-backed scope', (get_db) => {
	install_audit_drift_guard();

	const setup = async (registry: RoleRegistry = roles) => {
		const app = await create_cell_test_app(get_db, { roles: registry });
		const owner = await app.create_account({ username: 'teardown_owner' });
		const owner_headers = owner.create_session_headers();
		const del = (cell_id: Uuid, headers = owner_headers) =>
			call(app, cell_delete_action_spec, { cell_id }, headers);
		const cell = async (kind?: string) =>
			(await create_cell(app, { kind, data: {}, headers: owner_headers })).id;
		return { app, owner, del, cell };
	};

	test('deleting a scope cell revokes its grants and supersedes its offers, scope_destroyed', async () => {
		const db = get_db();
		const { app, owner, del, cell } = await setup();
		try {
			const a = await app.create_account({ username: 'teardown_member_a' });
			const b = await app.create_account({ username: 'teardown_member_b' });
			const recipient = await app.create_account({ username: 'teardown_recipient' });
			const space = await cell(SCOPE_KIND);
			const other_space = await cell(SCOPE_KIND);
			const child_space = (
				await query_cell_create(
					{ db },
					{
						data: {},
						kind: SCOPE_KIND,
						parent_id: space,
						root_id: space,
						created_by: owner.actor.id
					}
				)
			).id;

			const grant_a = await seed_grant(db, a.actor.id, space);
			const grant_b = await seed_grant(db, b.actor.id, space);
			const global = await seed_grant(db, a.actor.id, null);
			const at_other = await seed_grant(db, b.actor.id, other_space);
			const at_child = await seed_grant(db, b.actor.id, child_space);
			const offer = await seed_offer(db, owner.actor.id, recipient.account.id, space);
			const offer_at_other = await seed_offer(
				db,
				owner.actor.id,
				recipient.account.id,
				other_space
			);
			const seq = await audit_seq(db);

			const res = await del(space);
			assert.ok(res.ok, JSON.stringify(res));

			const torn_down = { revoked_by: owner.actor.id, revoked_reason: 'scope_destroyed' };
			assert.deepStrictEqual(await grant_revocation(db, grant_a), torn_down);
			assert.deepStrictEqual(await grant_revocation(db, grant_b), torn_down);
			assert.ok(await offer_superseded(db, offer), 'the offer at the scope ends');
			assert.strictEqual(await grant_revocation(db, global), null, 'a global grant stays');
			assert.strictEqual(await grant_revocation(db, at_other), null, "another scope's grant stays");
			assert.ok(!(await offer_superseded(db, offer_at_other)), "another scope's offer stays");
			assert.strictEqual(
				await grant_revocation(db, at_child),
				null,
				'the delete is not recursive: a scope cell beneath keeps its grants'
			);

			// The teardown's rows, grants in id order, then the delete's.
			const acting = { actor_id: owner.actor.id, account_id: owner.account.id };
			const revoked = [
				{ id: grant_a, account: a.account.id, actor: a.actor.id },
				{ id: grant_b, account: b.account.id, actor: b.actor.id }
			].sort((x, y) => (x.id < y.id ? -1 : 1));
			const expected: Array<AuditRow> = [
				...revoked.map((r) => ({
					event_type: 'role_grant_revoke',
					...acting,
					target_account_id: r.account,
					target_actor_id: r.actor,
					metadata: {
						role: ROLE,
						role_grant_id: r.id,
						scope_kind: SCOPE_KIND,
						scope_id: space,
						reason: 'scope_destroyed'
					}
				})),
				{
					event_type: 'role_grant_offer_supersede',
					...acting,
					target_account_id: recipient.account.id,
					target_actor_id: null,
					metadata: {
						offer_id: offer,
						role: ROLE,
						scope_id: space,
						reason: 'scope_destroyed',
						cause_id: space
					}
				},
				{
					event_type: 'cell_delete',
					...acting,
					target_account_id: null,
					target_actor_id: null,
					metadata: { cell_id: space, kind: SCOPE_KIND }
				}
			];
			assert.deepStrictEqual(await audit_rows_after(db, seq), expected);
		} finally {
			await app.cleanup();
		}
	});

	test('deleting a cell of a kind no scope kind names, or of no kind, revokes nothing', async () => {
		const db = get_db();
		const { app, owner, del, cell } = await setup();
		try {
			const member = await app.create_account({ username: 'no_teardown_member' });
			const recipient = await app.create_account({ username: 'no_teardown_recipient' });
			for (const kind of [OTHER_KIND, undefined]) {
				const cell_id = await cell(kind);
				const grant = await seed_grant(db, member.actor.id, cell_id);
				const offer = await seed_offer(db, owner.actor.id, recipient.account.id, cell_id);
				const seq = await audit_seq(db);
				const res = await del(cell_id);
				assert.ok(res.ok, JSON.stringify(res));
				assert.strictEqual(await grant_revocation(db, grant), null, `${kind}: the grant stays`);
				assert.ok(!(await offer_superseded(db, offer)), `${kind}: the offer stays`);
				assert.deepStrictEqual(
					(await audit_rows_after(db, seq)).map((row) => row.event_type),
					['cell_delete']
				);
			}
		} finally {
			await app.cleanup();
		}
	});

	test('a hand-written `exists` over cells, naming no `cell_kind`, gets no teardown', async () => {
		const db = get_db();
		const { app, owner, del, cell } = await setup(roles_hand_written);
		try {
			const member = await app.create_account({ username: 'hand_written_member' });
			const recipient = await app.create_account({ username: 'hand_written_recipient' });
			const space = await cell(SCOPE_KIND);
			const grant = await seed_grant(db, member.actor.id, space);
			const offer = await seed_offer(db, owner.actor.id, recipient.account.id, space);
			const res = await del(space);
			assert.ok(res.ok, JSON.stringify(res));
			assert.strictEqual(await grant_revocation(db, grant), null, 'the grant stays');
			assert.ok(!(await offer_superseded(db, offer)), 'the offer stays');
		} finally {
			await app.cleanup();
		}
	});

	test('a caller refused the delete tears nothing down', async () => {
		const db = get_db();
		const { app, owner, del, cell } = await setup();
		try {
			const stranger = await app.create_account({ username: 'refused_stranger' });
			const member = await app.create_account({ username: 'refused_member' });
			const recipient = await app.create_account({ username: 'refused_recipient' });
			const space = await cell(SCOPE_KIND);
			const grant = await seed_grant(db, member.actor.id, space);
			const offer = await seed_offer(db, owner.actor.id, recipient.account.id, space);
			const seq = await audit_seq(db);
			const res = await del(space, stranger.create_session_headers());
			assert.ok(!res.ok);
			assert.strictEqual(res.status, 404);
			assert.strictEqual(error_reason(res), ERROR_CELL_NOT_FOUND);
			assert.strictEqual(await grant_revocation(db, grant), null, 'the grant stays');
			assert.ok(!(await offer_superseded(db, offer)), 'the offer stays');
			assert.deepStrictEqual(await audit_rows_after(db, seq), []);
		} finally {
			await app.cleanup();
		}
	});

	test("an editor grant on an owned scope cell can't delete it, so nothing is torn down", async () => {
		const db = get_db();
		const { app, owner, del, cell } = await setup();
		try {
			const editor = await app.create_account({ username: 'editor_teardown' });
			const member = await app.create_account({ username: 'editor_teardown_member' });
			const recipient = await app.create_account({ username: 'editor_teardown_recipient' });
			const space = await cell(SCOPE_KIND);
			const g = await call(
				app,
				cell_grant_create_action_spec,
				{
					cell_id: space,
					level: 'editor',
					principal: { kind: 'actor', actor_id: editor.actor.id }
				},
				owner.create_session_headers()
			);
			assert.ok(g.ok, JSON.stringify(g));
			const grant = await seed_grant(db, member.actor.id, space);
			const offer = await seed_offer(db, owner.actor.id, recipient.account.id, space);
			const seq = await audit_seq(db);
			const res = await del(space, editor.create_session_headers());
			assert.ok(!res.ok, JSON.stringify(res));
			assert.strictEqual(res.status, 404);
			assert.strictEqual(error_reason(res), ERROR_CELL_NOT_FOUND);
			assert.strictEqual(await grant_revocation(db, grant), null, 'the grant stays');
			assert.ok(!(await offer_superseded(db, offer)), 'the offer stays');
			assert.deepStrictEqual(await audit_rows_after(db, seq), []);
			// the owner still can
			const by_owner = await del(space);
			assert.ok(by_owner.ok, JSON.stringify(by_owner));
			assert.ok(await grant_revocation(db, grant), 'the owner tears it down');
		} finally {
			await app.cleanup();
		}
	});

	test('deleting an already-deleted scope cell is a 404 that revokes nothing', async () => {
		const db = get_db();
		const { app, del, cell } = await setup();
		try {
			const member = await app.create_account({ username: 'redelete_member' });
			const space = await cell(SCOPE_KIND);
			const first = await del(space);
			assert.ok(first.ok, JSON.stringify(first));
			// a grant that reached the dead scope by other means
			const late = await seed_grant(db, member.actor.id, space);
			const again = await del(space);
			assert.ok(!again.ok);
			assert.strictEqual(again.status, 404);
			assert.strictEqual(error_reason(again), ERROR_CELL_NOT_FOUND);
			assert.strictEqual(await grant_revocation(db, late), null, 'the grant stays');
		} finally {
			await app.cleanup();
		}
	});
});
