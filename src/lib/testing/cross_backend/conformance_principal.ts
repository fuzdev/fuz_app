import '../assert_dev_env.ts';

/**
 * How each `ConformancePrincipal` resolves, from the per-test `TestFixture`, onto
 * the transport and headers its requests are sent with.
 *
 * Apart from `testing/cross_backend/conformance_table.ts` and its WebSocket leg,
 * so that a suite resolving principals over HTTP reaches no socket transport.
 *
 * @module
 */

import { DAEMON_TOKEN_HEADER, is_daemon_token_shaped } from '../../auth/daemon_token.ts';
import { API_TOKEN_PREFIX, is_api_token_shaped } from '../../auth/api_token.ts';
import { account_token_create_action_spec } from '../../auth/account_action_specs.ts';
import { find_rpc_action, type resolve_rpc_endpoints_for_setup } from '../rpc_helpers.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { SCOPED_TOKEN_ADMITTED_METHOD, type ConformancePrincipal } from './conformance_case.ts';
import { assert_credential_authenticates, type TestFixture } from './setup.ts';
import { mint_narrowed_api_token } from './narrowed_api_token.ts';

/**
 * The `extra_accounts` usernames behind the `role_holder` and `wrong_role`
 * principals. The setup must seed each.
 */
export interface ConformancePrincipalConfig {
	readonly role_holder?: string;
	readonly wrong_role?: string;
}

/** The transport and headers a principal's requests are sent with. */
export interface ResolvedConformancePrincipal {
	readonly transport: FetchTransport;
	readonly headers: Record<string, string>;
	/**
	 * Whether the request must carry no `Origin`, which would discard a bearer or
	 * daemon token as sent by a browser. When set, `transport` adds none, but
	 * `rpc_call_raw` does unless it is given `suppress_default_origin`.
	 */
	readonly suppress_default_origin?: boolean;
	/**
	 * The actor of the account the credential names, which the `principal` acting
	 * binding writes. Absent for a principal that arrives anonymous.
	 */
	readonly actor_id?: string;
}

/** Fails the daemon token's shape check (43 base64url characters), so it is discarded. */
const INVALID_DAEMON_TOKEN_VALUE = 'not-a-valid-daemon-token';

/**
 * Passes the shape check, so the compare is what refuses it. The server's tokens
 * are random, never this one.
 */
const WRONG_DAEMON_TOKEN_VALUE = 'A'.repeat(43);

/** Passes the shape check, so the lookup finding no row is what refuses it. */
const UNKNOWN_BEARER_TOKEN_VALUE = `${API_TOKEN_PREFIX}${'A'.repeat(43)}`;

if (!is_daemon_token_shaped(WRONG_DAEMON_TOKEN_VALUE)) {
	throw new Error('conformance: WRONG_DAEMON_TOKEN_VALUE must be daemon-token-shaped');
}
if (!is_api_token_shaped(UNKNOWN_BEARER_TOKEN_VALUE)) {
	throw new Error('conformance: UNKNOWN_BEARER_TOKEN_VALUE must be api-token-shaped');
}

/**
 * Changes the first character of the cookie's signature (after the last `.`). The
 * signature keeps its shape, so the keyring refuses it on the compare and not on
 * the shape check.
 */
const tamper_session_cookie = (cookie: string): string => {
	const dot = cookie.lastIndexOf('.');
	const first = cookie[dot + 1];
	if (dot === -1 || first === undefined) {
		throw new Error(`conformance: principal 'tampered_cookie' found no signed session cookie`);
	}
	return `${cookie.slice(0, dot + 1)}${first === 'A' ? 'B' : 'A'}${cookie.slice(dot + 2)}`;
};

/** A bearer token presented alone: no cookie, and no `Origin`, so the token is looked up. */
const as_lone_bearer = (fixture: TestFixture, token: string): ResolvedConformancePrincipal => ({
	transport: fixture.fresh_transport({ origin: null }),
	headers: { authorization: `Bearer ${token}` },
	suppress_default_origin: true
});

/**
 * Mints the `scoped_token` principal's token through `account_token_create`, over
 * the keeper's session since that method admits no other credential.
 *
 * Minted here and not seeded: the keeper's seeded token backs `token` and
 * `bearer_browser`, so narrowing it would narrow them too.
 *
 * The token is then proven to authenticate as the keeper on the method it admits,
 * so a refusal is never a dead token's.
 */
const mint_scoped_token = async (
	fixture: TestFixture,
	resolved_rpc_endpoints: ReturnType<typeof resolve_rpc_endpoints_for_setup>
): Promise<string> => {
	const found = find_rpc_action(resolved_rpc_endpoints, account_token_create_action_spec.method);
	if (!found) {
		throw new Error(
			`conformance: principal 'scoped_token' needs '${account_token_create_action_spec.method}' ` +
				`on the surface to mint its narrowed token, but the method is not registered on ` +
				`surface_source.rpc_endpoints or live_rpc_endpoints.`
		);
	}
	const admitted = find_rpc_action(resolved_rpc_endpoints, SCOPED_TOKEN_ADMITTED_METHOD);
	if (!admitted) {
		throw new Error(
			`conformance: principal 'scoped_token' needs '${SCOPED_TOKEN_ADMITTED_METHOD}' on the ` +
				`surface to prove its narrowed token live, but the method is not registered on ` +
				`surface_source.rpc_endpoints or live_rpc_endpoints.`
		);
	}
	const token = await mint_narrowed_api_token({
		app: fixture.transport,
		rpc_path: found.path,
		session_headers: fixture.create_session_headers(),
		methods: [SCOPED_TOKEN_ADMITTED_METHOD],
		name: 'conformance scoped token'
	});
	await assert_credential_authenticates({
		transport: fixture.fresh_transport({ origin: null }),
		rpc_path: admitted.path,
		headers: { authorization: `Bearer ${token}` },
		account_id: fixture.account.id,
		accessor: 'scoped_token'
	});
	return token;
};

/**
 * The transport and headers a `ConformancePrincipal` sends with.
 *
 * Some principals cost requests or writes on each call. `scoped_token` mints and
 * proves a new token, `fresh_non_admin` creates an account, and the revoked and
 * expired ones run the fixture's `mint_*`, which can throw.
 *
 * @param principals - the seeded usernames, needed for `role_holder` and `wrong_role`
 * @param resolved_rpc_endpoints - needed for `scoped_token`, which looks up
 *   `account_token_create` and `SCOPED_TOKEN_ADMITTED_METHOD` in it
 * @throws Error when `role_holder` or `wrong_role` has no username in `principals`
 *   or no such seeded account, or when `scoped_token` lacks either method, is
 *   refused its mint, or mints a token that doesn't authenticate as the keeper
 */
export const resolve_conformance_principal = async (
	fixture: TestFixture,
	as: ConformancePrincipal,
	principals?: ConformancePrincipalConfig,
	resolved_rpc_endpoints: ReturnType<typeof resolve_rpc_endpoints_for_setup> = []
): Promise<ResolvedConformancePrincipal> => {
	switch (as) {
		case 'keeper':
			return {
				transport: fixture.transport,
				headers: fixture.create_session_headers(),
				actor_id: fixture.actor.id
			};
		case 'daemon':
			// no Origin, or the token would be discarded as a browser's
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: fixture.create_daemon_token_headers(),
				suppress_default_origin: true,
				actor_id: fixture.actor.id
			};
		case 'invalid_daemon': {
			// the cookie alone: in-process the session headers carry an `Origin` too
			const { cookie } = fixture.create_session_headers();
			if (!cookie) throw new Error(`conformance: principal 'invalid_daemon' found no cookie`);
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: { cookie, [DAEMON_TOKEN_HEADER]: INVALID_DAEMON_TOKEN_VALUE },
				suppress_default_origin: true,
				actor_id: fixture.actor.id
			};
		}
		case 'daemon_browser':
			// the Origin stays: it is what gets the valid token discarded
			return {
				transport: fixture.transport,
				headers: fixture.create_session_headers(fixture.create_daemon_token_headers()),
				actor_id: fixture.actor.id
			};
		case 'token':
			// no Origin, or the token would be discarded as a browser's
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: fixture.create_bearer_headers(),
				suppress_default_origin: true,
				actor_id: fixture.actor.id
			};
		case 'bearer_browser':
			// the Origin stays: it is what gets the valid token discarded
			return {
				transport: fixture.fresh_transport(),
				headers: fixture.create_bearer_headers()
			};
		case 'malformed_bearer': {
			const valid = fixture.create_bearer_headers().authorization;
			if (!valid)
				throw new Error(`conformance: principal 'malformed_bearer' found no bearer header`);
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: { authorization: valid.slice(0, -1) },
				suppress_default_origin: true
			};
		}
		case 'scoped_token': {
			// no Origin, or the token would be discarded as a browser's
			const token = await mint_scoped_token(fixture, resolved_rpc_endpoints);
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: { authorization: `Bearer ${token}` },
				suppress_default_origin: true,
				actor_id: fixture.actor.id
			};
		}
		case 'anonymous':
			// Fresh jar so the keeper cookie (cross-process) can't leak in.
			return { transport: fixture.fresh_transport(), headers: {} };
		case 'fresh_non_admin': {
			const account = await fixture.create_account();
			return {
				transport: fixture.fresh_transport(),
				headers: account.create_session_headers(),
				actor_id: account.actor.id
			};
		}
		case 'expired_session':
			// fresh jar, so the expired cookie is the only one sent
			return {
				transport: fixture.fresh_transport(),
				headers: { cookie: await fixture.mint_expired_session() }
			};
		case 'tampered_cookie': {
			// fresh jar, so the tampered cookie is the only one sent
			const { cookie } = fixture.create_session_headers();
			if (!cookie) throw new Error(`conformance: principal 'tampered_cookie' found no cookie`);
			return {
				transport: fixture.fresh_transport(),
				headers: { cookie: tamper_session_cookie(cookie) }
			};
		}
		case 'wrong_daemon':
			// no Origin, so the token reaches the compare, not the browser-context discard
			return {
				transport: fixture.fresh_transport({ origin: null }),
				headers: { [DAEMON_TOKEN_HEADER]: WRONG_DAEMON_TOKEN_VALUE },
				suppress_default_origin: true
			};
		case 'unknown_bearer':
			return as_lone_bearer(fixture, UNKNOWN_BEARER_TOKEN_VALUE);
		case 'revoked_session':
			return {
				transport: fixture.fresh_transport(),
				headers: { cookie: await fixture.mint_revoked_session() }
			};
		case 'revoked_token':
			return as_lone_bearer(fixture, await fixture.mint_revoked_token());
		case 'expired_token':
			return as_lone_bearer(fixture, await fixture.mint_expired_token());
		case 'role_holder':
		case 'wrong_role': {
			const username = principals?.[as];
			if (!username) {
				throw new Error(
					`conformance: principal '${as}' requires options.principals.${as} naming a seeded ` +
						`extra_accounts username (declare the account at setup via extra_accounts).`
				);
			}
			const extra = fixture.extra_accounts[username];
			if (!extra) {
				throw new Error(
					`conformance: extra_accounts['${username}'] not seeded for principal '${as}' — ` +
						`declare it in the suite's extra_accounts option.`
				);
			}
			return {
				transport: fixture.fresh_transport(),
				headers: extra.create_session_headers(),
				actor_id: extra.actor.id
			};
		}
	}
};
