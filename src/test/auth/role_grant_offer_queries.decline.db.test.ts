/**
 * Tests for `role_grant_offer_queries.ts` — decline lifecycle.
 *
 * Covers the happy-path decline, the already-terminal rejection, and the
 * IDOR guard (wrong recipient → null, no row mutation).
 *
 * @module
 */

import { assert, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	query_role_grant_offer_decline,
	RoleGrantOfferAlreadyTerminalError,
	RoleGrantOfferExpiredError
} from '#lib/auth/role_grant_offer_queries.ts';

import { describe_db } from '../db_fixture.ts';
import { make_account, create_pending_offer } from './role_grant_offer_queries.fixtures.ts';

describe_db('role_grant_offer_queries.decline', (get_db) => {
	test('decline marks offer terminal and joins grantor account_id', async () => {
		const db = get_db();
		const deps = { db };
		const grantor = await make_account(db, 'grantor_decline');
		const recipient = await make_account(db, 'recipient_decline');
		const offer = await create_pending_offer(db, grantor, recipient);
		const declined = await query_role_grant_offer_decline(deps, {
			offer_id: offer.id,
			to_account_id: recipient.account_id,
			actor_id: recipient.actor_id,
			reason: 'no thanks'
		});
		assert.ok(declined);
		assert.ok(declined.declined_at);
		assert.ok(new Date(declined.declined_at).getTime() > 0);
		assert.strictEqual(declined.decline_reason, 'no thanks');
		// `DeclinedOffer.from_account_id` is the CTE join contract — the
		// audit envelope's `target_account_id` and the post-commit
		// `role_grant_offer_declined` notification both depend on it. Pin so a
		// refactor that drops the join surfaces here.
		assert.strictEqual(declined.from_account_id, grantor.account_id);
	});

	test('decline on terminal offer throws already_terminal', async () => {
		const db = get_db();
		const deps = { db };
		const grantor = await make_account(db, 'grantor_decline_terminal');
		const recipient = await make_account(db, 'recipient_decline_terminal');
		const offer = await create_pending_offer(db, grantor, recipient);
		await query_role_grant_offer_decline(deps, {
			offer_id: offer.id,
			to_account_id: recipient.account_id,
			actor_id: recipient.actor_id,
			reason: null
		});
		const err = await assert_rejects(() =>
			query_role_grant_offer_decline(deps, {
				offer_id: offer.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id,
				reason: null
			})
		);
		assert.ok(err instanceof RoleGrantOfferAlreadyTerminalError);
	});

	test('decline with wrong recipient returns null (IDOR guard)', async () => {
		const db = get_db();
		const deps = { db };
		const grantor = await make_account(db, 'grantor_idor');
		const recipient = await make_account(db, 'recipient_idor');
		const attacker = await make_account(db, 'attacker_idor');
		const offer = await create_pending_offer(db, grantor, recipient);
		const result = await query_role_grant_offer_decline(deps, {
			offer_id: offer.id,
			to_account_id: attacker.account_id,
			actor_id: attacker.actor_id,
			reason: null
		});
		assert.strictEqual(result, null);
	});

	test('decline of a pending offer past expires_at throws expired, the offer untouched', async () => {
		const db = get_db();
		const deps = { db };
		const grantor = await make_account(db, 'grantor_decline_expired');
		const recipient = await make_account(db, 'recipient_decline_expired');
		const offer = await create_pending_offer(db, grantor, recipient);
		await db.query(
			`UPDATE role_grant_offer SET expires_at = NOW() - interval '1 minute' WHERE id = $1`,
			[offer.id]
		);
		const err = await assert_rejects(() =>
			query_role_grant_offer_decline(deps, {
				offer_id: offer.id,
				to_account_id: recipient.account_id,
				actor_id: recipient.actor_id,
				reason: null
			})
		);
		assert.ok(err instanceof RoleGrantOfferExpiredError);
		const row = await db.query_one<{ declined_at: string | null }>(
			'SELECT declined_at FROM role_grant_offer WHERE id = $1',
			[offer.id]
		);
		assert.strictEqual(row?.declined_at, null, 'the refused decline left the offer undeclined');
	});
});
