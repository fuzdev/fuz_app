/**
 * The env vars common to servers on fuz_app (`BaseServerEnv`), and their validation
 * into what `create_app_backend` and `create_app_server` take
 * (`validate_server_env`).
 *
 * Generic env loading lives in `env/load.ts`, and the value schemas
 * (`env_integer`, `EnvStringbool`) in `env/env_schemas.ts`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	message,
	min_length,
	object,
	literals,
	optional,
	pipe,
	string,
	transform,
	with_default,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import { create_keyring, type Keyring } from '../auth/keyring.ts';
import { format_allowed_origins_error, parse_allowed_origins } from '../http/origin.ts';
import { admit_origin_wildcards } from '../http/origin_wildcard.ts';
import { DB_CHECKOUT_TIMEOUT_MAX_MS } from '../db/db_pg.ts';
import { env_integer, env_value_is_blank, EnvNonBlankString } from '../env/env_schemas.ts';
// declares `sensitivity` on fuz_schema's `SchemaMeta`, for the fields here and consumers'
import '../sensitivity.ts';

/** The bind address when `HOST` is unset or blank. */
const DEFAULT_HOST = 'localhost';

/**
 * Base schema for server environment variables, a strict `object`.
 *
 * Declares the vars common to servers on fuz_app. Anything else (fact storage,
 * X-Accel delivery, public URLs) is the app's own var: extend by spreading `def` into a
 * new `object`, `object({...BaseServerEnv.def, MY_VAR: ...})`.
 *
 * Each field's description and `sensitivity` are `meta`, read by
 * `env_schema_to_surface`.
 */
export const BaseServerEnv = object({
	NODE_ENV: meta(literals(['development', 'production']), {
		description: 'Runtime environment mode'
	}),
	PORT: meta(with_default(env_integer({ min: 1, max: 65535 }), 4040), {
		description: 'HTTP server port'
	}),
	// a blank `HOST` is unset, as the Rust twin reads it: `''` would reach
	// `listen` as every interface
	HOST: meta(
		with_default(
			pipe(
				string,
				transform((v: string) => (env_value_is_blank(v) ? DEFAULT_HOST : v))
			),
			DEFAULT_HOST
		),
		{ description: 'HTTP server bind address (blank reads as unset)' }
	),
	DATABASE_URL: meta(EnvNonBlankString, {
		description: 'Database URL (postgres://, file://, or memory://)',
		sensitivity: 'secret'
	}),
	SECRET_FUZ_COOKIE_KEYS: meta(pipe(string, min_length(32)), {
		description: 'Cookie signing keys, separated by __ for rotation',
		sensitivity: 'secret'
	}),
	FUZ_ALLOWED_ORIGINS: meta(
		pipe(string, message(min_length(1), 'FUZ_ALLOWED_ORIGINS is required')),
		{
			description: 'Comma-separated origin patterns for API verification'
		}
	),
	FUZ_ALLOW_ORIGIN_WILDCARDS: meta(optional(literals(['true', 'false'])), {
		description:
			'Exactly `true` lets a wildcard FUZ_ALLOWED_ORIGINS entry (`:*`, a `*` label) boot, warned of on every boot; unset or `false` refuses one'
	}),
	FUZ_BOOTSTRAP_TOKEN_PATH: meta(optional(EnvNonBlankString), {
		description: 'Path to one-shot admin bootstrap token',
		sensitivity: 'secret'
	}),
	FUZ_DB_CHECKOUT_TIMEOUT_MS: meta(
		optional(env_integer({ min: 1, max: DB_CHECKOUT_TIMEOUT_MAX_MS })),
		{
			description:
				'Bound on the pool checkouts a request makes, in ms (default 5000); a failed checkout answers 503. Audit pool writes (failure rows) use FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS instead. Postgres only — PGlite and pglet have no pool'
		}
	),
	FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS: meta(
		optional(env_integer({ min: 1, max: DB_CHECKOUT_TIMEOUT_MAX_MS })),
		{
			description:
				'Bound on the checkout behind each audit pool write (a failure row), in ms (default 30000); no response waits on one, and shutdown drains them within its own bound. Postgres only'
		}
	)
});
export type BaseServerEnv = Infer<typeof BaseServerEnv>;

/**
 * What `validate_server_env` makes of the env, for `create_app_backend` and `create_app_server`.
 *
 * The env's pool checkout bounds aren't in it. They have no effect unless the app passes
 * `FUZ_DB_CHECKOUT_TIMEOUT_MS` and `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS` to `create_app_backend`,
 * as `db_checkout_timeout_ms` and `db_audit_checkout_timeout_ms`.
 */
export interface ValidatedServerEnv {
	keyring: Keyring;
	allowed_origins: Array<RegExp>;
	/**
	 * `FUZ_ALLOW_ORIGIN_WILDCARDS=true` — pass to `create_app_server`'s
	 * `allow_origin_wildcards`, which refuses a wildcard entry without it.
	 */
	allow_origin_wildcards: boolean;
	/** `FUZ_BOOTSTRAP_TOKEN_PATH`, `~` expanded (`expand_tilde`), or `null` when unset. */
	bootstrap_token_path: string | null;
}

/**
 * Error from `validate_server_env` — keyring or origin validation failed, or the bootstrap
 * token path's `~` met an unusable `HOME`.
 */
export interface ServerEnvValidationError {
	field: 'SECRET_FUZ_COOKIE_KEYS' | 'FUZ_ALLOWED_ORIGINS' | 'FUZ_BOOTSTRAP_TOKEN_PATH';
	errors: Array<string>;
}

/**
 * Validate a loaded `BaseServerEnv` and produce the artifacts needed for server init.
 *
 * The keyring is checked first, and a bad one is reported alone. Then every
 * refused allowlist entry is reported, one error to an entry. Then a wildcard
 * entry without `FUZ_ALLOW_ORIGIN_WILDCARDS=true` is refused, as
 * `create_app_server` would refuse it. Last, a `FUZ_BOOTSTRAP_TOKEN_PATH` whose
 * leading `~` can't be expanded is refused (`expand_tilde`).
 *
 * @param home - the process's `HOME` (`runtime.env_get('HOME')`), for `~` in
 *   `FUZ_BOOTSTRAP_TOKEN_PATH`
 */
export const validate_server_env = (
	env: BaseServerEnv,
	home: string | undefined
): Result<ValidatedServerEnv, ServerEnvValidationError> => {
	const keyring_result = create_keyring(env.SECRET_FUZ_COOKIE_KEYS);
	if (!keyring_result.ok) {
		return { ok: false, field: 'SECRET_FUZ_COOKIE_KEYS', errors: keyring_result.errors };
	}
	const origins_result = parse_allowed_origins(env.FUZ_ALLOWED_ORIGINS);
	if (!origins_result.ok) {
		return {
			ok: false,
			field: 'FUZ_ALLOWED_ORIGINS',
			errors: origins_result.errors.map(format_allowed_origins_error)
		};
	}
	// refused here too, so an env-driven server fails before its backend
	// touches the DB (`create_app_server` repeats the check for direct callers)
	const allow_origin_wildcards = env.FUZ_ALLOW_ORIGIN_WILDCARDS === 'true';
	const wildcards = admit_origin_wildcards(origins_result.origins, allow_origin_wildcards);
	if (!wildcards.ok) {
		return { ok: false, field: 'FUZ_ALLOWED_ORIGINS', errors: [wildcards.message] };
	}
	let bootstrap_token_path: string | null = null;
	if (env.FUZ_BOOTSTRAP_TOKEN_PATH !== undefined) {
		const expanded = expand_tilde(env.FUZ_BOOTSTRAP_TOKEN_PATH, home);
		if (!expanded.ok) {
			return { ok: false, field: 'FUZ_BOOTSTRAP_TOKEN_PATH', errors: [expanded.message] };
		}
		bootstrap_token_path = expanded.value;
	}
	return {
		ok: true,
		keyring: keyring_result.keyring,
		allowed_origins: origins_result.origins,
		allow_origin_wildcards,
		bootstrap_token_path
	};
};

/**
 * Expand a leading `~` against `home`: `~/rest` → `<home>/rest`, bare `~` →
 * `home`. More separators after the `~` change nothing: `~//rest` is
 * `<home>/rest` too. Twin of the Rust `fuz_sys::expand_tilde_checked`.
 *
 * Only a leading `~` component expands: `~user/x`, an embedded `foo/~/bar`,
 * and every other path are returned unchanged, whatever `home` is. A `~` path
 * with a `home` that is unset, empty, or relative is refused, since a literal
 * `~/rest` would resolve under the process's working directory.
 *
 * @param home - the home directory, typically `runtime.env_get('HOME')`
 * @returns the expanded path, or a `message` that says what is wrong with `HOME`
 */
export const expand_tilde = (
	path: string,
	home: string | undefined
): Result<{ value: string }, { message: string }> => {
	if (path !== '~' && !path.startsWith('~/')) return { ok: true, value: path };
	if (home === undefined) return { ok: false, message: 'HOME is not set' };
	if (home === '') return { ok: false, message: 'the home directory (HOME) is empty' };
	if (!home.startsWith('/')) {
		return { ok: false, message: `the home directory (HOME) is not an absolute path: ${home}` };
	}
	const rest = path.slice(1).replace(/^\/+/, '');
	return { ok: true, value: rest === '' ? home : `${home.replace(/\/+$/, '')}/${rest}` };
};
