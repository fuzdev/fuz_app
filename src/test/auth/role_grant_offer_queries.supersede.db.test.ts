/**
 * Tests for `role_grant_offer_queries.ts` — multi-grantor coexistence + supersede.
 *
 * Covers distinct pending offers across grantors for the same
 * `(to_account, role, scope)`, same-grantor pending upsert under that
 * coexistence, accept-on-expired rejection, the supersede cascade on accept
 * (audit fan-out + on-disk single-terminal invariant + cross-grantor join
 * sanity), `history_for_account` symmetry, decline/retract isolation across
 * grantors, the already-terminal branches that fire for superseded siblings,
 * the sweep × superseded interaction, and the end-to-end revoke-bypass
 * regression for the accept-time supersede path.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	query_role_grant_offer_decline,
	query_role_grant_offer_retract,
	query_role_grant_offer_find,
	query_role_grant_offer_history_for_account,
	query_role_grant_offer_sweep_expired,
	query_accept_offer,
	query_role_grant_offer_create,
	query_role_grant_offer_supersede_incoming,
	RoleGrantOfferAlreadyTerminalError,
	RoleGrantOfferExpiredError,
	query_revoke_role_grant
} from '#lib/auth/role_grant_offer_queries.ts';
import {
	query_audit_log,
	query_audit_log_find_with_usernames
} from '#lib/auth/audit_log_queries.ts';
import { create_uuid, type Uuid } from '#lib/primitive_schemas.ts';

import { describe_db } from '../db_fixture.ts';
import {
	make_account,
	future,
	hour,
	create_pending_offer,
	insert_superseded_offer
} from './role_grant_offer_queries.fixtures.ts';
import { select_role_grant_offer } from './auth_test_queries.ts';
import {
	offer_grantor_check_admit_all,
	offer_grantor_check_refuse_all
} from './offer_grantor_check_helpers.ts';

const log = new Logger('test', { level: 'off' });

describe_db('role_grant_offer_queries.supersede', (get_db) => {
	test('two grantors produce distinct pending offers for same (to_account, role, scope)', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'coexist_a');
		const grantor_b = await make_account(db, 'coexist_b');
		const recipient = await make_account(db, 'coexist_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom,
			message: 'from A'
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom,
			message: 'from B'
		});
		assert.notStrictEqual(offer_a.id, offer_b.id);
		assert.strictEqual(offer_a.from_actor_id, grantor_a.actor_id);
		assert.strictEqual(offer_b.from_actor_id, grantor_b.actor_id);
		const list = await query_role_grant_offer_find(deps, recipient.account_id);
		assert.strictEqual(list.length, 2);
	});

	test('same-grantor re-offer still upserts the pending row', async () => {
		const db = get_db();
		const grantor = await make_account(db, 'reoffer_same_a');
		const recipient = await make_account(db, 'reoffer_same_recipient');
		const classroom = create_uuid();

		const first = await create_pending_offer(db, grantor, recipient, {
			role: 'classroom_student',
			scope_id: classroom,
			message: 'first'
		});
		const second = await create_pending_offer(db, grantor, recipient, {
			role: 'classroom_student',
			scope_id: classroom,
			message: 'second',
			expires_at: future(hour * 2)
		});
		assert.strictEqual(second.id, first.id);
		assert.strictEqual(second.message, 'second');
	});

	test('accept on expired pending offer throws RoleGrantOfferExpiredError', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor = await make_account(db, 'grantor_expired_accept');
		const recipient = await make_account(db, 'recipient_expired_accept');

		// `expires_at` has no past-vs-created_at CHECK constraint — the
		// create helper accepts a past Date and stores it verbatim. Use the
		// public path so the test exercises the real upsert.
		const expired_offer = await create_pending_offer(db, grantor, recipient, {
			expires_at: future(-60_000)
		});

		const err = await assert_rejects(() =>
			query_accept_offer(
				deps,
				{
					offer_id: expired_offer.id,
					to_account_id: recipient.account_id,
					actor_id: recipient.actor_id
				},
				offer_grantor_check_admit_all
			)
		);
		assert.ok(err instanceof RoleGrantOfferExpiredError);

		// Row must be untouched — the throw happens before any state mutation.
		const check_rows = await db.query<{
			accepted_at: string | null;
			resulting_role_grant_id: string | null;
			superseded_at: string | null;
			declined_at: string | null;
			retracted_at: string | null;
		}>(
			`SELECT accepted_at, resulting_role_grant_id, superseded_at, declined_at, retracted_at
			 FROM role_grant_offer WHERE id = $1`,
			[expired_offer.id]
		);
		const r = check_rows[0]!;
		assert.strictEqual(r.accepted_at, null);
		assert.strictEqual(r.resulting_role_grant_id, null);
		assert.strictEqual(r.superseded_at, null);
		assert.strictEqual(r.declined_at, null);
		assert.strictEqual(r.retracted_at, null);
	});

	test('accept supersedes sibling pending offers and emits audit events', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'sibling_a');
		const grantor_b = await make_account(db, 'sibling_b');
		const grantor_c = await make_account(db, 'sibling_c');
		const recipient = await make_account(db, 'sibling_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_c = await create_pending_offer(db, grantor_c, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});

		const result = await query_accept_offer(
			deps,
			{
				offer_id: offer_a.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id
			},
			offer_grantor_check_admit_all
		);

		assert.strictEqual(result.superseded_offers.length, 2);
		const superseded_ids = result.superseded_offers.map((o) => o.id).sort();
		assert.deepStrictEqual(superseded_ids, [offer_b.id, offer_c.id].sort());
		for (const sibling of result.superseded_offers) {
			assert.ok(sibling.superseded_at);
		}

		// from_account_id is populated via CTE join on `actor` — each sibling's
		// entry must carry its own grantor account, never a cross-contamination.
		// Direct guard so a broken join fails here before any notification test.
		const grantor_b_account = await db.query<{ account_id: string }>(
			`SELECT account_id FROM actor WHERE id = $1`,
			[grantor_b.actor_id]
		);
		const grantor_c_account = await db.query<{ account_id: string }>(
			`SELECT account_id FROM actor WHERE id = $1`,
			[grantor_c.actor_id]
		);
		const expected_accounts: Record<string, string> = {
			[offer_b.id]: grantor_b_account[0]!.account_id,
			[offer_c.id]: grantor_c_account[0]!.account_id
		};
		for (const sibling of result.superseded_offers) {
			assert.strictEqual(sibling.from_account_id, expected_accounts[sibling.id]);
		}

		// On-disk: exactly one terminal column set per superseded sibling.
		// Locks in single-terminal invariant (role_grant_offer_single_terminal CHECK).
		const sibling_rows = await db.query<{
			accepted_at: string | null;
			declined_at: string | null;
			retracted_at: string | null;
			superseded_at: string | null;
		}>(
			`SELECT accepted_at, declined_at, retracted_at, superseded_at
			 FROM role_grant_offer WHERE id = ANY($1)`,
			[[offer_b.id, offer_c.id]]
		);
		assert.strictEqual(sibling_rows.length, 2);
		for (const row of sibling_rows) {
			assert.ok(row.superseded_at);
			assert.strictEqual(row.accepted_at, null);
			assert.strictEqual(row.declined_at, null);
			assert.strictEqual(row.retracted_at, null);
		}

		// audit events: role_grant_offer_accept → role_grant_create → 2× role_grant_offer_supersede
		// Pin order — accept fires first (offer side), grant second (role_grant
		// side), then the per-sibling supersedes. Multiset-only checks would
		// silently pass even if a refactor reordered the in-tx emits.
		assert.strictEqual(result.audit_events.length, 4);
		assert.strictEqual(result.audit_events[0]?.event_type, 'role_grant_offer_accept');
		assert.strictEqual(result.audit_events[1]?.event_type, 'role_grant_create');
		for (const e of result.audit_events.slice(2)) {
			assert.strictEqual(e.event_type, 'role_grant_offer_supersede');
			const md = e.metadata as { reason?: string; cause_id?: string };
			assert.strictEqual(md.reason, 'sibling_accepted');
			assert.strictEqual(md.cause_id, offer_a.id);
		}

		// list is now empty for the recipient — all three offers terminal.
		const list = await query_role_grant_offer_find(deps, recipient.account_id);
		assert.strictEqual(list.length, 0);

		// attempting to accept a superseded sibling throws already-terminal.
		const err = await assert_rejects(() =>
			query_accept_offer(
				deps,
				{
					offer_id: offer_b.id,
					to_account_id: recipient.account_id,
					actor_id: recipient.actor_id
				},
				offer_grantor_check_admit_all
			)
		);
		assert.ok(err instanceof RoleGrantOfferAlreadyTerminalError);
	});

	test('history_for_account returns offers in both directions, newest first, with pagination', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor = await make_account(db, 'history_grantor');
		const recipient = await make_account(db, 'history_recipient');
		const outsider = await make_account(db, 'history_outsider');

		// Two offers — `outgoing` first (older `created_at`), then `incoming`.
		// `query_role_grant_offer_history_for_account` is documented as
		// `ORDER BY created_at DESC`, so the second insert appears first.
		const outgoing = await create_pending_offer(db, grantor, recipient);
		// Defeat any same-clock-tick ordering ambiguity by stamping
		// a deterministic gap between the two `created_at` values.
		await db.query(
			`UPDATE role_grant_offer SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
			[outgoing.id]
		);
		const incoming = await create_pending_offer(db, outsider, grantor);

		const for_grantor = await query_role_grant_offer_history_for_account(deps, grantor.account_id);
		// Newest-first ordering — pin index, not multiset.
		assert.deepStrictEqual(
			for_grantor.map((o) => o.id),
			[incoming.id, outgoing.id]
		);

		// limit + offset paginate the same ordering.
		const page1 = await query_role_grant_offer_history_for_account(deps, grantor.account_id, 1, 0);
		assert.strictEqual(page1.length, 1);
		assert.strictEqual(page1[0]!.id, incoming.id);
		const page2 = await query_role_grant_offer_history_for_account(deps, grantor.account_id, 1, 1);
		assert.strictEqual(page2.length, 1);
		assert.strictEqual(page2[0]!.id, outgoing.id);
	});

	// -- decline/retract with multi-grantor coexistence ------------------------

	test('decline on A does not affect B from a different grantor', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'decline_coexist_a');
		const grantor_b = await make_account(db, 'decline_coexist_b');
		const recipient = await make_account(db, 'decline_coexist_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});

		const declined = await query_role_grant_offer_decline(deps, {
			offer_id: offer_a.id,
			to_account_id: recipient.account_id,
			actor_id: recipient.actor_id,
			reason: null
		});
		assert.ok(declined?.declined_at);

		// B is still pending.
		const still = await select_role_grant_offer(deps, offer_b.id);
		assert.ok(still);
		assert.strictEqual(still.accepted_at, null);
		assert.strictEqual(still.declined_at, null);
		assert.strictEqual(still.retracted_at, null);
		assert.strictEqual(still.superseded_at, null);
	});

	test('retract on A does not affect B from a different grantor', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'retract_coexist_a');
		const grantor_b = await make_account(db, 'retract_coexist_b');
		const recipient = await make_account(db, 'retract_coexist_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});

		const retracted = await query_role_grant_offer_retract(deps, offer_a.id, grantor_a.actor_id);
		assert.ok(retracted?.retracted_at);

		// B is still pending.
		const still = await select_role_grant_offer(deps, offer_b.id);
		assert.ok(still);
		assert.strictEqual(still.accepted_at, null);
		assert.strictEqual(still.declined_at, null);
		assert.strictEqual(still.retracted_at, null);
		assert.strictEqual(still.superseded_at, null);
	});

	test('decline and retract on a superseded offer both throw already_terminal', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'superseded_grantor_a');
		const grantor_b = await make_account(db, 'superseded_grantor_b');
		const recipient = await make_account(db, 'superseded_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});

		// Accept A → B becomes superseded.
		const result = await query_accept_offer(
			deps,
			{
				offer_id: offer_a.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id
			},
			offer_grantor_check_admit_all
		);
		assert.strictEqual(result.superseded_offers.length, 1);
		assert.strictEqual(result.superseded_offers[0]!.id, offer_b.id);

		// Decline on B must throw already_terminal — exercises the superseded_at
		// branch in resolve_terminal_or_missing.
		const decline_err = await assert_rejects(() =>
			query_role_grant_offer_decline(deps, {
				offer_id: offer_b.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id,
				reason: null
			})
		);
		assert.ok(decline_err instanceof RoleGrantOfferAlreadyTerminalError);

		// Retract on B by the original grantor — also terminal.
		const retract_err = await assert_rejects(() =>
			query_role_grant_offer_retract(deps, offer_b.id, grantor_b.actor_id)
		);
		assert.ok(retract_err instanceof RoleGrantOfferAlreadyTerminalError);
	});

	test('sweep_expired does not return expired superseded offers', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor = await make_account(db, 'sweep_superseded_grantor');
		const recipient = await make_account(db, 'sweep_superseded_recipient');

		// Defense-in-depth: an expired pending offer that is *also* superseded
		// must not appear in the sweep (the sweep must gate on non-terminal).
		const superseded_expired_id = await insert_superseded_offer(db, grantor, recipient, {
			role: 'teacher',
			expires_at: future(-hour),
			superseded_at: new Date(Date.now() - 30 * 60_000)
		});

		const swept = await query_role_grant_offer_sweep_expired(deps);
		const ids = swept.map((o) => o.id);
		assert.notInclude(ids, superseded_expired_id);
	});

	// -- end-to-end revoke-bypass regression -----------------------------------

	test('revoke-bypass regression: accept A → revoke → cannot accept superseded B', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'bypass_grantor_a');
		const grantor_b = await make_account(db, 'bypass_grantor_b');
		const recipient = await make_account(db, 'bypass_recipient');
		const classroom = create_uuid();

		const offer_a = await create_pending_offer(db, grantor_a, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});
		const offer_b = await create_pending_offer(db, grantor_b, recipient, {
			role: 'classroom_student',
			scope_id: classroom
		});

		// Recipient accepts A — B is superseded in the same transaction.
		const accept = await query_accept_offer(
			deps,
			{
				offer_id: offer_a.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id
			},
			offer_grantor_check_admit_all
		);
		assert.strictEqual(accept.superseded_offers.length, 1);
		assert.strictEqual(accept.superseded_offers[0]!.id, offer_b.id);

		// Admin revokes the resulting role_grant.
		const revoke = await query_revoke_role_grant(
			deps,
			offer_grantor_check_refuse_all,
			accept.role_grant.id,
			recipient.actor_id,
			null,
			'ended'
		);
		assert.ok(revoke);
		assert.strictEqual(revoke.id, accept.role_grant.id);

		// Emit the role_grant_revoke audit event like the route layer does, so the
		// audit chain is inspectable.
		await query_audit_log(deps, {
			event_type: 'role_grant_revoke',
			actor_id: recipient.actor_id,
			account_id: recipient.account_id,
			metadata: {
				role: revoke.role,
				role_grant_id: revoke.id,
				scope_id: revoke.scope_id,
				reason: 'ended'
			}
		});

		// Attempting to accept the stale B offer must throw already_terminal —
		// closed by the accept-time sibling supersede.
		const err = await assert_rejects(() =>
			query_accept_offer(
				deps,
				{
					offer_id: offer_b.id,
					to_account_id: recipient.account_id,
					actor_id: recipient.actor_id
				},
				offer_grantor_check_admit_all
			)
		);
		assert.ok(err instanceof RoleGrantOfferAlreadyTerminalError);

		// Audit chain: role_grant_offer_accept(A) → role_grant_create(source_offer_id=A)
		// → role_grant_offer_supersede(B, reason sibling_accepted, cause_id=A)
		// → role_grant_revoke.
		const events = await query_audit_log_find_with_usernames(deps, {
			account_id: recipient.account_id
		});
		const by_type = new Map<string, typeof events>();
		for (const e of events) {
			const list = by_type.get(e.event_type) ?? [];
			list.push(e);
			by_type.set(e.event_type, list);
		}
		assert.strictEqual(by_type.get('role_grant_offer_accept')?.length, 1);
		const role_grant_creates = by_type.get('role_grant_create') ?? [];
		assert.strictEqual(role_grant_creates.length, 1);
		assert.strictEqual(
			(role_grant_creates[0]!.metadata as { source_offer_id?: string }).source_offer_id,
			offer_a.id
		);
		const supersedes = by_type.get('role_grant_offer_supersede') ?? [];
		assert.strictEqual(supersedes.length, 1);
		const supersede_md = supersedes[0]!.metadata as {
			reason?: string;
			cause_id?: string;
			offer_id?: string;
		};
		assert.strictEqual(supersede_md.reason, 'sibling_accepted');
		assert.strictEqual(supersede_md.cause_id, offer_a.id);
		assert.strictEqual(supersede_md.offer_id, offer_b.id);
		assert.strictEqual(by_type.get('role_grant_revoke')?.length, 1);
	});

	test('supersede_incoming ends every pending offer to the account, account- and actor-addressed, and nothing else', async () => {
		const db = get_db();
		const deps = { db, log };
		const grantor_a = await make_account(db, 'incoming_a');
		const grantor_b = await make_account(db, 'incoming_b');
		const recipient = await make_account(db, 'incoming_recipient');
		const bystander = await make_account(db, 'incoming_bystander');

		const by_account = await create_pending_offer(db, grantor_a, recipient, { role: 'teacher' });
		const by_actor = await query_role_grant_offer_create(deps, {
			from_actor_id: grantor_b.actor_id,
			to_account_id: recipient.account_id,
			to_actor_id: recipient.actor_id,
			role: 'teacher',
			expires_at: future(hour)
		});
		const declined = await create_pending_offer(db, grantor_b, recipient, { role: 'student' });
		await query_role_grant_offer_decline(deps, {
			offer_id: declined.id,
			to_account_id: recipient.account_id,
			actor_id: recipient.actor_id,
			reason: null
		});
		const control = await create_pending_offer(db, grantor_a, bystander, { role: 'teacher' });

		const superseded = await query_role_grant_offer_supersede_incoming(deps, recipient.account_id);
		assert.deepStrictEqual(
			superseded.map((o) => o.id).sort(),
			[by_account.id, by_actor.id].sort(),
			'both pending offers to the account, the declined one left as it was'
		);
		const grantors = new Map(superseded.map((o) => [o.id, o.from_account_id]));
		assert.strictEqual(grantors.get(by_account.id), grantor_a.account_id);
		assert.strictEqual(grantors.get(by_actor.id), grantor_b.account_id);

		const declined_row = await select_role_grant_offer(deps, declined.id);
		assert.strictEqual(declined_row?.superseded_at, null, 'a terminal offer is not stamped');
		assert.ok(declined_row?.declined_at);
		const control_row = await select_role_grant_offer(deps, control.id);
		assert.strictEqual(control_row?.superseded_at, null, "another account's offer stays pending");
		assert.deepStrictEqual(
			await query_role_grant_offer_supersede_incoming(deps, recipient.account_id),
			[],
			'a second pass finds nothing pending'
		);
	});

	// The Postgres engines only (the `pg` and PGlite legs; `pg` needs
	// `FUZ_TEST_POSTGRES_URL`): pglet returns the rows in write order whether or not
	// the cascade sorts them, so only those tell an ordered cascade from an
	// unordered one. The scan is pinned to the heap,
	// where the refreshed row sits last: through an index the unordered order
	// would follow whatever key that index has, here a random grantor id. The
	// second grantor is created first, so the join to the grantors' actors,
	// whichever side drives it, also puts the first offer last.
	test('a cascade returns its offers oldest first, whatever order the rows were last written in', async () => {
		const db = get_db();
		const deps = { db, log };
		const recipient = await make_account(db, 'order_recipient');
		const second_grantor = await make_account(db, 'order_second');
		const first_grantor = await make_account(db, 'order_first');
		const offer = (grantor: { actor_id: Uuid }) =>
			query_role_grant_offer_create(deps, {
				from_actor_id: grantor.actor_id,
				to_account_id: recipient.account_id,
				to_actor_id: null,
				role: 'teacher',
				expires_at: future(hour)
			});
		const first = await offer(first_grantor);
		const second = await offer(second_grantor);
		// the refresh rewrites `first`'s row last; its `created_at` stays
		const refreshed = await offer(first_grantor);
		assert.strictEqual(refreshed.id, first.id);
		const superseded = await db.transaction(async (tx) => {
			await tx.query('SET LOCAL enable_indexscan = off');
			await tx.query('SET LOCAL enable_bitmapscan = off');
			return query_role_grant_offer_supersede_incoming({ db: tx }, recipient.account_id);
		});
		assert.deepStrictEqual(
			superseded.map((o) => o.id),
			[first.id, second.id]
		);
	});
});
