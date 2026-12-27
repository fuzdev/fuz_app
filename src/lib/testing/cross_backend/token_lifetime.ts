import '../assert_dev_env.ts';

/**
 * Cross-backend parity suite for the limits `account_token_create` puts on a
 * token (`lifetime`, `name`, and the size of its scope), and for which credential
 * a request acts on when it carries a token beside another one.
 *
 * The action-manifest parity gate holds no input schema, so a spine that ignored
 * `lifetime` would pass it, and answer the mint with a 200 and an eternal token.
 * The lifetime cases read `expires_at` back off the wire for that reason.
 *
 * - **Lifetime** — a `ttl` mint returns an `expires_at` near `now + days`, and
 *   `account_token_find` reports one too. An `eternal` mint reads `null` on both.
 *   An omitted lifetime and `days: 0` are each `invalid_params`.
 * - **The `name` cap** — `API_TOKEN_NAME_LENGTH_MAX` counts UTF-16 code units on
 *   both spines. Names of astral characters on each side of the cap catch a spine
 *   counting characters or bytes.
 * - **The scope cap** — `MAX_TOKEN_SCOPE_BYTES` counts the UTF-8 bytes of the
 *   compact document on both spines, at mint and at read. One case is under the
 *   cap in code units and a byte past it in UTF-8. Two are within the cap, and
 *   past it as the database prints them (`scope::text`).
 * - **Credential order** — both spines try the daemon token, then the session
 *   cookie, then the bearer, and the first that authenticates wins. A bearer
 *   beside a winning credential is never looked up, so its `last_used_at` stays
 *   `null`. A daemon token that isn't the current one is passed over, and the
 *   bearer beside it authenticates.
 *
 * Both spines record a token's last use in a fire-and-forget write. A case that
 * asserts a token stayed unused then uses a second token alone and waits for that
 * one's `last_used_at`. The two writes are independent, so a spine that wrongly
 * used the first token could still record it after the read.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	account_token_create_action_spec,
	account_token_find_action_spec,
	API_TOKEN_NAME_LENGTH_MAX,
	ERROR_TOKEN_SCOPE_INVALID,
	AccountTokenCreateOutput,
	AccountTokenFindOutput
} from '../../auth/account_action_specs.ts';
import { MAX_TOKEN_SCOPE_BYTES } from '../../auth/token_scope.ts';
import { token_scope_methods_at_bytes } from '../token_scope_fixtures.ts';
import { DAEMON_TOKEN_HEADER } from '../../auth/daemon_token.ts';
import { cross_rpc_call, error_reason, expect_output } from './cross_rpc.ts';
import { assert_iso8601_seconds } from './wire_shapes.ts';
import type { SetupTest } from './setup.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/**
 * Options for the token-lifetime parity suite. No case is gated: the mint and
 * find methods are on every spine's standard surface.
 */
export interface TokenLifetimeCrossTestOptions {
	/** Per-test fixture-producing function with a fresh keeper on each call (`SetupTest`). */
	readonly setup_test: SetupTest;
	/** RPC endpoint path the methods are mounted on. Default `/api/rpc`. */
	readonly rpc_path?: string;
}

/** How long `read_until` waits for a token's last use to be recorded. */
const LAST_USED_WAIT_MS = 5000;

/**
 * Read until `ready` accepts the answer or `LAST_USED_WAIT_MS` passes, and
 * return the last answer either way, for the caller to assert.
 */
const read_until = async <T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> => {
	const deadline = Date.now() + LAST_USED_WAIT_MS;
	let value = await read();
	while (!ready(value) && Date.now() < deadline) {
		await wait(50);
		value = await read();
	}
	return value;
};

/**
 * A well-formed daemon token that is never the server's: right length and
 * alphabet, so the leg reaches validation and soft-fails there.
 */
const WRONG_DAEMON_TOKEN = 'A'.repeat(43);

const TTL_DAYS = 30;

/**
 * Slack around `now + days` for the expiry assertion: an hour, since the
 * backend's clock sets the expiry and this process's clock checks it. Only a
 * gross divergence, such as a wrong unit or sign, should fail.
 */
const EXPIRY_SLACK_MS = 60 * 60 * 1000;

export const describe_token_lifetime_cross_tests = (
	options: TokenLifetimeCrossTestOptions
): void => {
	const { setup_test } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;

	describe('api token lifetime parity', () => {
		test('a ttl mint stores a bounded expiry (create output + list round-trip)', async () => {
			const fixture = await setup_test();
			const before = Date.now();
			const create_res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_create_action_spec.method,
				{
					name: 'ttl-token',
					scope: { kind: 'full' },
					lifetime: { kind: 'ttl', days: TTL_DAYS }
				},
				fixture.create_session_headers()
			);
			const created = expect_output(create_res, AccountTokenCreateOutput);
			assert.ok(
				created.expires_at !== null,
				'a ttl mint must return a non-null expires_at — null means the spine dropped the field'
			);
			// Byte-shape gate: `Timestamp` accepts a millisecond stamp too, so
			// `expect_output` above can't tell the two spines apart.
			assert_iso8601_seconds(created.expires_at, 'token_create.expires_at');
			const expires_ms = Date.parse(created.expires_at);
			assert.ok(
				!Number.isNaN(expires_ms),
				`expires_at must parse as a date: ${created.expires_at}`
			);
			const expected = before + TTL_DAYS * 86_400_000;
			assert.ok(
				Math.abs(expires_ms - expected) < EXPIRY_SLACK_MS,
				`expires_at must land near now + ${TTL_DAYS}d (got ${created.expires_at})`
			);

			// The read-back — the half a silently-ignoring spine can't fake.
			const find_res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_find_action_spec.method,
				undefined,
				fixture.create_session_headers()
			);
			const listed = expect_output(find_res, AccountTokenFindOutput);
			const row = listed.tokens.find((t) => t.id === created.id);
			assert.ok(row, 'the minted token must appear in account_token_find');
			assert.ok(
				row.expires_at !== null,
				'account_token_find must report the stored expiry, not null'
			);
			assert_iso8601_seconds(row.expires_at, 'token_find.expires_at');
			assert_iso8601_seconds(row.created_at, 'token_find.created_at');
		});

		test('an eternal mint stores NULL expiry', async () => {
			const fixture = await setup_test();
			const create_res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_create_action_spec.method,
				{ name: 'eternal-token', scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
				fixture.create_session_headers()
			);
			const created = expect_output(create_res, AccountTokenCreateOutput);
			assert.strictEqual(created.expires_at, null, 'an eternal mint must return expires_at: null');

			const find_res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_find_action_spec.method,
				undefined,
				fixture.create_session_headers()
			);
			const listed = expect_output(find_res, AccountTokenFindOutput);
			const row = listed.tokens.find((t) => t.id === created.id);
			assert.ok(row, 'the minted token must appear in account_token_find');
			assert.strictEqual(row.expires_at, null, 'the stored token must be eternal');
		});

		test('the scope cap counts compact UTF-8 bytes at mint and at read', async () => {
			const fixture = await setup_test();
			const two_byte = '\u00e9'.repeat(40);
			const mint = (name: string, methods: Array<string>): ReturnType<typeof cross_rpc_call> =>
				cross_rpc_call(
					fixture.transport,
					rpc_path,
					account_token_create_action_spec.method,
					{ name, scope: { kind: 'methods', methods }, lifetime: { kind: 'eternal' } },
					fixture.create_session_headers()
				);
			const admitted: Array<[name: string, methods: Array<string>]> = [
				['at-cap', token_scope_methods_at_bytes(MAX_TOKEN_SCOPE_BYTES, two_byte)],
				['spaced', token_scope_methods_at_bytes(MAX_TOKEN_SCOPE_BYTES - 50, 'm')]
			];
			const listed_labels = new Map<string, string>();
			for (const [name, methods] of admitted) {
				const minted = expect_output(await mint(name, methods), AccountTokenCreateOutput);
				// the resolve path reads the stored scope: the token lists its account's tokens
				const listed = expect_output(
					await cross_rpc_call(
						fixture.fresh_transport({ origin: null }),
						rpc_path,
						account_token_find_action_spec.method,
						undefined,
						{ authorization: `Bearer ${minted.token}` }
					),
					AccountTokenFindOutput
				);
				for (const t of listed.tokens) listed_labels.set(t.id, t.scope);
				assert.strictEqual(
					listed_labels.get(minted.id),
					`${methods.length} methods`,
					`${name}: the stored scope reads back on the list`
				);
			}

			const res = await mint(
				'over-cap',
				token_scope_methods_at_bytes(MAX_TOKEN_SCOPE_BYTES + 1, two_byte)
			);
			assert.ok(!res.ok, 'a scope one byte past the cap must be refused');
			assert.strictEqual(res.error?.code, -32602, JSON.stringify(res.error));
			assert.strictEqual(error_reason(res), ERROR_TOKEN_SCOPE_INVALID);
		});

		test('a token sent beside a winning daemon token is never used', async () => {
			const fixture = await setup_test();
			/** Mint a token on the keeper over its session. */
			const mint = async (name: string): Promise<AccountTokenCreateOutput> =>
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						account_token_create_action_spec.method,
						{ name, scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
						fixture.create_session_headers()
					),
					AccountTokenCreateOutput
				);
			/** The keeper's tokens' `last_used_at`, by id. */
			const read_last_used = async (): Promise<Map<string, string | null>> => {
				const listed = expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						account_token_find_action_spec.method,
						undefined,
						fixture.create_session_headers()
					),
					AccountTokenFindOutput
				);
				return new Map(listed.tokens.map((t) => [t.id, t.last_used_at]));
			};
			const beside = await mint('beside-daemon');
			const alone = await mint('used-alone');
			const before = await read_last_used();
			assert.strictEqual(before.get(beside.id), null, 'a fresh token is unused');
			assert.strictEqual(before.get(alone.id), null, 'a fresh token is unused');

			// the daemon token and a bearer on one request — the daemon leg wins
			const with_daemon = await cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				account_token_find_action_spec.method,
				undefined,
				fixture.create_daemon_token_headers({ authorization: `Bearer ${beside.token}` })
			);
			assert.ok(with_daemon.ok, 'the daemon token authenticates the request');
			// the positive control, sent after it: the bearer alone is used
			const on_bearer = await cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				account_token_find_action_spec.method,
				undefined,
				{ authorization: `Bearer ${alone.token}` }
			);
			assert.ok(on_bearer.ok, 'the bearer alone authenticates the request');

			const after = await read_until(
				read_last_used,
				(last_used) => last_used.get(alone.id) !== null
			);
			assert.notStrictEqual(
				after.get(alone.id),
				null,
				'a bearer used alone records its last use (the positive control)'
			);
			assert.strictEqual(
				after.get(beside.id),
				null,
				'a bearer sent beside a winning daemon token is never validated, so never touched'
			);
		});

		test('a token sent beside a winning session is never used; the request acts as the session’s account', async () => {
			const fixture = await setup_test();
			const session_account = await fixture.create_account({ username: 'lifetime_by_session' });
			const bearer_account = await fixture.create_account({ username: 'lifetime_by_bearer' });
			/** Mint a token on the bearer account over its session. */
			const mint = async (name: string): Promise<AccountTokenCreateOutput> =>
				expect_output(
					await cross_rpc_call(
						fixture.fresh_transport(),
						rpc_path,
						account_token_create_action_spec.method,
						{ name, scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
						bearer_account.create_session_headers()
					),
					AccountTokenCreateOutput
				);
			/** The bearer account's tokens' `last_used_at`, by id. */
			const read_last_used = async (): Promise<Map<string, string | null>> => {
				const listed = expect_output(
					await cross_rpc_call(
						fixture.fresh_transport(),
						rpc_path,
						account_token_find_action_spec.method,
						undefined,
						bearer_account.create_session_headers()
					),
					AccountTokenFindOutput
				);
				return new Map(listed.tokens.map((t) => [t.id, t.last_used_at]));
			};
			/** `account_verify` over a cookie-free, `Origin`-free transport. */
			const verify = (headers: Record<string, string>) =>
				cross_rpc_call(
					fixture.fresh_transport({ origin: null }),
					rpc_path,
					'account_verify',
					undefined,
					headers
				);
			const beside = await mint('beside-session');
			const alone = await mint('used-alone');
			const before = await read_last_used();
			assert.strictEqual(before.get(beside.id), null, 'a fresh token is unused');
			assert.strictEqual(before.get(alone.id), null, 'a fresh token is unused');

			// the session cookie alone, with no `Origin` — a bearer beside one is
			// discarded as browser context, which would hide the leg order
			const { origin: _, ...session_headers } = session_account.create_session_headers();
			const on_session = await verify(session_headers);
			assert.ok(on_session.ok, 'the session alone authenticates');
			assert.strictEqual(
				(on_session.result as { id: string }).id,
				session_account.account.id,
				'the session authenticates as its own account'
			);

			// one request carrying the session and the other account's bearer
			const both = await verify({ ...session_headers, authorization: `Bearer ${beside.token}` });
			assert.ok(both.ok, 'the request with both credentials authenticates');
			assert.strictEqual(
				(both.result as { id: string }).id,
				session_account.account.id,
				'the session leg wins: the request acts as the session’s account'
			);

			// the positive control, sent after it: the bearer alone is used, and
			// authenticates as its own account
			const on_bearer = await verify({ authorization: `Bearer ${alone.token}` });
			assert.ok(on_bearer.ok, 'the bearer alone authenticates');
			assert.strictEqual(
				(on_bearer.result as { id: string }).id,
				bearer_account.account.id,
				'the bearer authenticates as its own account'
			);

			const after = await read_until(
				read_last_used,
				(last_used) => last_used.get(alone.id) !== null
			);
			assert.notStrictEqual(
				after.get(alone.id),
				null,
				'a bearer used alone records its last use (the positive control)'
			);
			assert.strictEqual(
				after.get(beside.id),
				null,
				'a bearer sent beside a winning session is never validated, so never touched'
			);
			// and it was live all along: alone, it authenticates as its account
			const beside_alone = await verify({ authorization: `Bearer ${beside.token}` });
			assert.ok(beside_alone.ok, 'the token sent beside the session is live');
			assert.strictEqual((beside_alone.result as { id: string }).id, bearer_account.account.id);
		});

		test('an invalid daemon token falls through to the bearer beside it', async () => {
			const fixture = await setup_test();
			const minted = expect_output(
				await cross_rpc_call(
					fixture.transport,
					rpc_path,
					account_token_create_action_spec.method,
					{ name: 'beside-bad-daemon', scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
					fixture.create_session_headers()
				),
				AccountTokenCreateOutput
			);
			/** The minted token's `last_used_at`, read over the keeper's session. */
			const read_last_used = async (): Promise<string | null | undefined> =>
				expect_output(
					await cross_rpc_call(
						fixture.transport,
						rpc_path,
						account_token_find_action_spec.method,
						undefined,
						fixture.create_session_headers()
					),
					AccountTokenFindOutput
				).tokens.find((t) => t.id === minted.id)?.last_used_at;
			assert.strictEqual(await read_last_used(), null, 'a fresh token is unused');

			const res = await cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				account_token_find_action_spec.method,
				undefined,
				{ [DAEMON_TOKEN_HEADER]: WRONG_DAEMON_TOKEN, authorization: `Bearer ${minted.token}` }
			);
			assert.ok(
				res.ok,
				`the bearer authenticates past the discarded daemon token: ${JSON.stringify(res.error)}`
			);

			const last_used = await read_until(read_last_used, (value) => value !== null);
			assert.ok(last_used, 'the bearer leg validated the token, so it records its last use');
		});

		test('an omitted lifetime is refused with invalid_params on every spine', async () => {
			const fixture = await setup_test();
			const res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_create_action_spec.method,
				{ name: 'no-lifetime', scope: { kind: 'full' } },
				fixture.create_session_headers()
			);
			assert.ok(!res.ok, 'a mint without lifetime must be refused, never defaulted');
			assert.strictEqual(
				res.error?.code,
				-32602,
				`expected invalid_params, got ${JSON.stringify(res.error)} (reason: ${String(
					error_reason(res)
				)})`
			);
		});

		test('out-of-range ttl days are refused identically', async () => {
			const fixture = await setup_test();
			const res = await cross_rpc_call(
				fixture.transport,
				rpc_path,
				account_token_create_action_spec.method,
				{ name: 'zero-days', scope: { kind: 'full' }, lifetime: { kind: 'ttl', days: 0 } },
				fixture.create_session_headers()
			);
			assert.ok(!res.ok, 'days: 0 must be refused');
			assert.strictEqual(
				res.error?.code,
				-32602,
				`expected invalid_params: ${JSON.stringify(res.error)}`
			);
		});

		test('a name at the length cap mints and reads back; one past it is invalid_params', async () => {
			const fixture = await setup_test();
			const astral = '\u{1F600}';
			// the cap is odd: whole astral characters, plus one unit to land on it
			const astral_at_cap = astral.repeat((API_TOKEN_NAME_LENGTH_MAX - 1) / 2) + 'a';
			const mint = (name: string): ReturnType<typeof cross_rpc_call> =>
				cross_rpc_call(
					fixture.transport,
					rpc_path,
					account_token_create_action_spec.method,
					{ name, scope: { kind: 'full' }, lifetime: { kind: 'eternal' } },
					fixture.create_session_headers()
				);

			const admitted = ['a'.repeat(API_TOKEN_NAME_LENGTH_MAX), astral_at_cap];
			const minted_ids: Array<string> = [];
			for (const name of admitted) {
				assert.strictEqual(name.length, API_TOKEN_NAME_LENGTH_MAX);
				minted_ids.push(expect_output(await mint(name), AccountTokenCreateOutput).id);
			}
			const listed = expect_output(
				await cross_rpc_call(
					fixture.transport,
					rpc_path,
					account_token_find_action_spec.method,
					undefined,
					fixture.create_session_headers()
				),
				AccountTokenFindOutput
			);
			for (const [index, id] of minted_ids.entries()) {
				assert.strictEqual(
					listed.tokens.find((t) => t.id === id)?.name,
					admitted[index],
					'a name at the cap must be stored whole'
				);
			}

			for (const name of [
				'a'.repeat(API_TOKEN_NAME_LENGTH_MAX + 1),
				// one astral character past the cap: two units over an even count
				astral.repeat((API_TOKEN_NAME_LENGTH_MAX + 1) / 2),
				astral_at_cap + 'a'
			]) {
				const res = await mint(name);
				assert.ok(!res.ok, `a ${name.length}-unit name must be refused`);
				assert.strictEqual(
					res.error?.code,
					-32602,
					`expected invalid_params for a ${name.length}-unit name, got ${JSON.stringify(res.error)}`
				);
				assert.strictEqual(error_reason(res), undefined, 'a schema refusal carries no reason');
			}
		});
	});
};
