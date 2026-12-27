/**
 * Bearer auth + dispatcher authorization phase: empty actor list.
 *
 * The bearer middleware validates the token and sets the account-grain
 * `ResolvedAuth` only — actor + role_grant resolution lives in the
 * dispatcher's authorization phase. When the actor list is empty the
 * authorization phase surfaces `ERROR_NO_ACTORS_ON_ACCOUNT` (500), and the
 * dispatcher logs the account. That refusal is the phase's one 500: the phase
 * builds on the account the bearer leg read and the actor the account's actor
 * list returned, reading neither again.
 *
 * Companion to `role_grant_offer.multi_actor.*.db.test.ts` which exercises
 * the `actor_not_on_account` / `actor_required` (400) branches via the
 * `acting` parameter.
 *
 * @module
 */

import { test, assert } from 'vitest';

import { admin_session_revoke_all_action_spec } from '#lib/auth/admin_action_specs.ts';
import { ROLE_ADMIN } from '#lib/auth/role_schema.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { ERROR_NO_ACTORS_ON_ACCOUNT } from '#lib/http/error_schemas.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { describe_db } from '../auth_db_default.ts';
import { RPC_PATH, admin_test_app_options } from './admin_rpc_test_helpers.ts';

describe_db('bearer auth + dispatcher authorization phase — empty actor list', (get_db) => {
	test('all actors deleted → 500 no_actors_on_account (resolve_acting_actor empty list)', async () => {
		const test_app = await create_test_app({ ...admin_test_app_options, db: get_db() });
		const victim = await test_app.create_account({ username: 'actorless', roles: [ROLE_ADMIN] });

		// Delete every actor on the victim account directly. The bearer
		// token still validates — the `api_token` row is intact and the
		// account row is intact — so this isolates the dispatcher's
		// authorization phase as the only code that walks the actor list.
		await test_app.backend.deps.db.query('DELETE FROM actor WHERE account_id = $1', [
			victim.account.id
		]);
		// the one line that names the broken account to an operator
		expect_logged_error(`account has no active actors { account_id: '${victim.account.id}' }`);

		// Hit a role-gated RPC method (`auth: {account: 'required', actor: 'required', roles: ['admin']}`) over the
		// bearer transport. `suppress_default_origin: true` drops the
		// default Origin header so `bearer_auth` doesn't discard the token
		// under browser-context rules.
		const res = await rpc_call_for_spec({
			app: test_app.app,
			path: RPC_PATH,
			spec: admin_session_revoke_all_action_spec,
			params: { account_id: victim.account.id },
			headers: victim.create_bearer_headers(),
			suppress_default_origin: true
		});

		// The dispatcher folds the auth-phase failure into a JSON-RPC
		// envelope: 500 status, internal_error code, reason on
		// `error.data.reason`. `rpc_call_for_spec` rejects non-envelope
		// bodies, so reaching this assertion is itself the regression
		// guard for the wrap.
		assert.ok(!res.ok);
		assert.strictEqual(res.status, 500);
		assert.strictEqual(res.error.message, ERROR_NO_ACTORS_ON_ACCOUNT);
		assert.strictEqual(
			(res.error.data as { reason?: string } | undefined)?.reason,
			ERROR_NO_ACTORS_ON_ACCOUNT
		);
	});
});
