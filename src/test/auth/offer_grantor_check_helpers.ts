/**
 * `OfferGrantorCheck`s for the query-level suites that call
 * `query_accept_offer` / `query_revoke_role_grant` directly, with no request
 * to build the production check (`create_offer_grantor_check`) over.
 *
 * The fixed answers are test-only divergences, named for what they do: an
 * accept test that isn't about the grantor's authority admits every offer,
 * and a revoke test that isn't about it supersedes every outgoing offer, as
 * a revoke whose actor kept no authority would. `create_spine_offer_grantor_check`
 * is the production check over the default admin-only policy, for a test that
 * is about it.
 *
 * Not itself a test file — no `.test.` infix means vitest does not pick it up.
 *
 * @module
 */

import { Logger } from '@fuzdev/fuz_util/log.ts';

import type { ActionContext } from '#lib/actions/action_types.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { Db } from '#lib/db/db.ts';
import {
	admin_offer_authorize,
	create_offer_grantor_check,
	type RoleGrantOfferCreateAuthorize
} from '#lib/auth/role_grant_offer_actions.ts';
import type { OfferGrantorCheck } from '#lib/auth/role_grant_offer_queries.ts';
import { builtin_role_registry, type RoleRegistry } from '#lib/auth/role_schema.ts';

const log = new Logger('test', { level: 'off' });

/** Admits every offer — for an accept test whose subject isn't the grantor's authority. */
export const offer_grantor_check_admit_all: OfferGrantorCheck = {
	admits: async () => true,
	admits_with: async () => true,
	scope_exists: async () => true
};

/** Refuses every offer — a revoke supersedes every outgoing offer of its revokee. */
export const offer_grantor_check_refuse_all: OfferGrantorCheck = {
	admits: async () => false,
	admits_with: async () => false,
	scope_exists: async () => true
};

/**
 * The production check (`create_offer_grantor_check`) over `db`, with no
 * request: the context it reads through is `db` alone.
 *
 * @param db - the database the query under test runs on (its transaction, when it runs in one)
 * @param options - the role registry (builtins by default) and the policy (`admin_offer_authorize` by default)
 * @returns the check
 */
export const create_spine_offer_grantor_check = (
	db: Db,
	options: {
		roles?: RoleRegistry;
		reauthorize?: RoleGrantOfferCreateAuthorize;
	} = {}
): OfferGrantorCheck => {
	const ctx: ActionContext = {
		auth: null,
		request_id: 'test',
		db,
		pending_effects: [],
		post_commit_effects: [],
		client_ip: 'unknown',
		credential_type: null,
		session_hash: null,
		log,
		notify: () => {},
		notification_sender: noop_notification_sender,
		signal: new AbortController().signal
	};
	return create_offer_grantor_check(ctx, {
		reauthorize: options.reauthorize ?? admin_offer_authorize,
		roles: options.roles ?? builtin_role_registry,
		log
	});
};
