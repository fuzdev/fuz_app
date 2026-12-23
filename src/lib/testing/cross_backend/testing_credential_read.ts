import '../assert_dev_env.ts';

/**
 * `_testing_credential_read`, the test-binary action behind the cross-impl credential
 * conformance table (`credential_conformance.json`): its schemas, the pure read it answers
 * with, its spec, and the action builder.
 *
 * Nothing here loads `hono`, so a consumer whose backend is a spawned Rust binary runs the
 * table without installing it. Keep it so.
 *
 * @module
 */

import {
	array,
	max_length,
	nullable,
	object,
	literals,
	pipe,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';

import { rpc_action, type RpcAction } from '../../actions/action_types.ts';
import type { RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { read_bearer_token, read_daemon_token } from '../../auth/credential_headers.ts';
import { DAEMON_TOKEN_HEADER } from '../../auth/daemon_token.ts';
import type { Keyring } from '../../auth/keyring.ts';
import { parse_session_from_cookies } from '../../auth/session_cookie.ts';
import { trim_optional_whitespace } from '../../http/header_lines.ts';
import { jsonrpc_errors } from '../../http/jsonrpc_errors.ts';
import { bounded_string } from '../../primitive_schemas.ts';
import { TESTING_ACTION_AUTH } from './spine_surface_constants.ts';

/**
 * The `data.reason` of every refusal `_testing_credential_read` gives its `lines`: not a list
 * of strings, a list or a line over its cap, or a line that is no header line.
 *
 * A header line has a `:`, an HTTP token before it, and only characters that are bytes a
 * field value holds: none above U+00FF, and no ASCII control character but HTAB.
 */
export const ERROR_TESTING_CREDENTIAL_READ_LINE = 'invalid_header_line';

/**
 * The longest header line `_testing_credential_read` reads, in UTF-16 code units, which is
 * its bytes, since each character of a line stands for one. Both spines apply the cap, so
 * neither reads a line that the other's header types refuse for its length.
 */
export const TESTING_CREDENTIAL_READ_LINE_LENGTH_MAX = 1024;

/** The most header lines `_testing_credential_read` reads. Both spines apply the cap. */
export const TESTING_CREDENTIAL_READ_LINES_MAX = 32;

export const TestingCredentialReadInput = object({
	/**
	 * The request's header lines, each `Name: value`, in the order sent. A name may repeat. Each
	 * character stands for one byte (HTAB, U+0020–U+007E, U+0080–U+00FF).
	 */
	lines: meta(
		pipe(
			array(bounded_string({ max: TESTING_CREDENTIAL_READ_LINE_LENGTH_MAX })),
			max_length(TESTING_CREDENTIAL_READ_LINES_MAX)
		),
		{ invalid_reason: ERROR_TESTING_CREDENTIAL_READ_LINE }
	)
});
export type TestingCredentialReadInput = Infer<typeof TestingCredentialReadInput>;

/**
 * What a request's `Cookie` lines hold of the session cookie — the `kind` of
 * a `SessionCookieRead` (`parse_session_from_cookies`), the wire form of the
 * Rust spine's `fuz_auth::SessionCookieRead`, its variants in lowercase.
 */
export const SessionCookieReadKind = literals(['absent', 'invalid', 'valid']);
export type SessionCookieReadKind = Infer<typeof SessionCookieReadKind>;

/**
 * What the credential readers make of the lines (`auth/credential_headers.ts`). It isn't
 * whether a request with them authenticates: no database is read, and an `Origin` or
 * `Referer` line, for which the auth middleware discards both tokens, is ignored.
 */
export const TestingCredentialReadOutput = object({
	/**
	 * `absent` — no pair names the cookie; `invalid` — one does and its value
	 * fails verification (what the spine clears); `valid` — it verifies under
	 * the server's keyring and its signed expiry is ahead. Says nothing about
	 * the `auth_session` row.
	 */
	session_cookie: SessionCookieReadKind,
	/** The API token `read_bearer_token` reads, or `null` when it reads none. */
	bearer_token: nullable(string),
	/** The daemon token `read_daemon_token` reads, or `null` when it reads none. */
	daemon_token: nullable(string)
});
export type TestingCredentialReadOutput = Infer<typeof TestingCredentialReadOutput>;

export interface TestingCredentialReadDeps {
	readonly keyring: Keyring;
	readonly session_cookie_name: string;
}

/** An HTTP field name: an RFC 9110 `token`. */
const HEADER_NAME_REGEX = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

/**
 * Whether every character of `line` is a byte a header line may hold: HTAB,
 * visible ASCII and SP, or `obs-text` (U+0080–U+00FF).
 */
const is_header_line_bytes = (line: string): boolean => {
	for (let i = 0; i < line.length; i++) {
		const code = line.charCodeAt(i);
		if (code > 0xff || code === 0x7f || (code < 0x20 && code !== 0x09)) return false;
	}
	return true;
};

/**
 * Split `Name: value` lines into the per-name lines the credential readers take, as an HTTP
 * parser does a request head: the name ends at the first `:` and compares in ASCII lowercase,
 * the value loses its outer SP and HTAB, and lines of one name keep their order.
 *
 * @returns a lookup of a header's lines by its lowercase name, `[]` for a header not sent
 * @throws ThrownJsonrpcError `invalid_params` with reason `ERROR_TESTING_CREDENTIAL_READ_LINE` for a line that is no header line
 */
export const parse_testing_header_lines = (
	lines: ReadonlyArray<string>
): ((lower_name: string) => ReadonlyArray<string>) => {
	const by_name: Map<string, Array<string>> = new Map();
	for (const line of lines) {
		const colon = line.indexOf(':');
		const name = colon === -1 ? '' : line.slice(0, colon);
		if (!HEADER_NAME_REGEX.test(name) || !is_header_line_bytes(line)) {
			throw jsonrpc_errors.invalid_params('a header line must be `Name: value` in bytes', {
				reason: ERROR_TESTING_CREDENTIAL_READ_LINE
			});
		}
		const lower_name = name.toLowerCase();
		let values = by_name.get(lower_name);
		if (!values) by_name.set(lower_name, (values = []));
		values.push(trim_optional_whitespace(line.slice(colon + 1)));
	}
	return (lower_name) => by_name.get(lower_name) ?? [];
};

/**
 * Answer one `_testing_credential_read` input, with the readers the auth middleware calls. It
 * applies no cap to `lines`: the input schema does.
 *
 * Twin of the function of the same name in `fuz_testing/src/testing_credential_read.rs`.
 *
 * @throws ThrownJsonrpcError `invalid_params` for a line `parse_testing_header_lines` refuses
 */
export const run_testing_credential_read = async (
	input: TestingCredentialReadInput,
	deps: TestingCredentialReadDeps
): Promise<TestingCredentialReadOutput> => {
	const header = parse_testing_header_lines(input.lines);
	const session = await parse_session_from_cookies(
		header('cookie'),
		deps.keyring,
		deps.session_cookie_name
	);
	return {
		session_cookie: session.kind,
		bearer_token: read_bearer_token(header('authorization')),
		daemon_token: read_daemon_token(header(DAEMON_TOKEN_HEADER.toLowerCase()))
	};
};

/**
 * The spec of `_testing_credential_read`, which reads no state beyond the server's keyring
 * and cookie name.
 *
 * `create_testing_actions` doesn't bundle it: a consumer whose Rust binary doesn't mount the
 * Rust twin would fail its action-manifest parity gate. A binary appends it on its own.
 */
export const testing_credential_read_action_spec = {
	method: '_testing_credential_read',
	kind: 'request_response',
	initiator: 'frontend',
	auth: TESTING_ACTION_AUTH,
	side_effects: false,
	input: TestingCredentialReadInput,
	output: TestingCredentialReadOutput,
	async: true,
	error_reasons: [ERROR_TESTING_CREDENTIAL_READ_LINE],
	description:
		'Test-binary only — read the session cookie, bearer token and daemon token out of ' +
		'{lines}, for the cross-impl credential conformance table.'
} as const satisfies RequestResponseActionSpec;

/** Build the `_testing_credential_read` action (`testing_credential_read_action_spec`). */
export const create_testing_credential_read_action = (deps: TestingCredentialReadDeps): RpcAction =>
	rpc_action(testing_credential_read_action_spec, (input) =>
		run_testing_credential_read(input, deps)
	);
