/**
 * Bootstrap route spec for first-time account creation.
 *
 * One-shot endpoint: exchanges a bootstrap token + credentials for
 * an account with the keeper and admin roles and a session cookie.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { bootstrap_account, read_bootstrap_token } from './bootstrap_account.ts';
import type { DaemonTokenState } from './daemon_token.ts';
import type { BootstrapTokenStore } from './bootstrap_token_store.ts';
import { bootstrap_route_shape } from './bootstrap_route_schema.ts';
import { ROLE_KEEPER } from './role_schema.ts';
import { query_role_grant_find_account_id_for_role } from './role_grant_queries.ts';
import type { Db } from '../db/db.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { attach_route_handler, type RouteSpec } from '../http/route_spec.ts';
import { route_fail, route_ok } from '../http/route_result.ts';
import { rate_limit_ip_key } from '../http/ip_canonical.ts';
import { reserve_optional, type RateLimiter } from '../rate_limiter.ts';
import type { RouteFactoryDeps } from './deps.ts';
import type { AuthSessionRouteOptions } from './account_routes.ts';
import {
	ERROR_ALREADY_BOOTSTRAPPED,
	ERROR_TOKEN_FILE_MISSING,
	ERROR_TOKEN_FILE_UNDELETABLE,
	REST_ALREADY_BOOTSTRAPPED,
	REST_INVALID_TOKEN,
	REST_RATE_LIMIT_EXCEEDED,
	REST_TOKEN_FILE_MISSING,
	REST_TOKEN_FILE_UNDELETABLE
} from '../http/error_schemas.ts';

/**
 * Bootstrap status — runtime state computed once at startup, flipped to
 * unavailable when the window closes.
 */
export interface BootstrapStatus {
	available: boolean;
}

export interface BootstrapRouteOptions extends AuthSessionRouteOptions {
	/** Shared mutable reference — flipped to false when the window closes. */
	bootstrap_status: BootstrapStatus;
	/**
	 * The one-shot token. `null` mounts the route permanently closed
	 * (`'surface_only'`), answering `already_bootstrapped` as a bootstrapped
	 * server does.
	 */
	token_store: BootstrapTokenStore | null;
	/**
	 * The daemon-token state whose `keeper_account_id` a successful bootstrap
	 * sets to the new account once it has committed, so the keeper's daemon
	 * token authenticates from the next request; `null` when the server takes
	 * no daemon token. `create_app_server` passes its own. Twin of the Rust
	 * `BootstrapOptions.on_keeper_resolved`, which the spine wires the same way.
	 */
	daemon_token_state: DaemonTokenState | null;
	/**
	 * Rate limiter for bootstrap attempts, keyed by client IP. Pass `null` to
	 * disable. Its own instance, not login's: a success never refunds its bucket
	 * (see `RateLimiter.reset`), so a fumbled token would otherwise spend the
	 * operator's login budget. What it bounds is audit writes, more than
	 * guessing: a wrong token and an undeletable token file each write an
	 * unauthenticated audit row and leave the window open. Twin of the Rust
	 * `BootstrapOptions.bootstrap_ip_rate_limiter`.
	 */
	bootstrap_ip_rate_limiter: RateLimiter | null;
}

export interface IsBootstrapAvailableDeps {
	/** Only the single-row `bootstrap_lock` read — narrower than the full `Db`. */
	db: Pick<Db, 'query_one'>;
	log: Logger;
}

/**
 * Whether bootstrap is available — read once at startup into the
 * `BootstrapStatus` ref.
 *
 * Bootstrap is available when the `bootstrap_lock` row shows
 * `bootstrapped = false` and the token file passes the same
 * `read_bootstrap_token` the request makes.
 *
 * The lock is read first, so the report fits the state:
 *
 * - a missing `bootstrap_lock` row is unavailable, logged as an `error` — the
 *   migration seeds it, and without it every bootstrap would be refused in
 *   its transaction while `/status` advertised an open window
 * - bootstrapped, no token file: `info`, the steady state
 * - bootstrapped with a readable token file: a `warn` naming it — it would
 *   reopen bootstrap on an empty database, so the operator should delete it
 * - bootstrapped with a token file whose read is refused, such as a symlink or
 *   one with an open mode: a `warn` naming it, with the reason
 * - not bootstrapped and the file unreadable: a `warn` with the reason (and
 *   the `error` a short token logs)
 *
 * No token store is `false`, with nothing read or logged.
 *
 * Twin of the Rust spine's `is_bootstrap_available`, which logs the same
 * states at the same levels.
 *
 * @throws Error when the lock read fails, which fails the boot
 */
export const is_bootstrap_available = async (
	deps: IsBootstrapAvailableDeps,
	options: { token_store: BootstrapTokenStore | null }
): Promise<boolean> => {
	const { db, log } = deps;
	const { token_store } = options;

	if (!token_store) return false;

	const lock_row = await db.query_one<{ bootstrapped: boolean }>(
		'SELECT bootstrapped FROM bootstrap_lock WHERE id = 1'
	);
	if (!lock_row) {
		log.error(
			'Bootstrap unavailable: the bootstrap_lock row is missing — the auth migration seeds it; restore it to bootstrap'
		);
		return false;
	}

	if (lock_row.bootstrapped) {
		try {
			await token_store.read_token();
		} catch (err) {
			if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
				log.info('Bootstrap unavailable: already bootstrapped');
			} else {
				log.warn(
					`Bootstrap token file unreadable on a bootstrapped server at ${token_store.path} — it is no longer needed, so delete it rather than fix it:`,
					err
				);
			}
			return false;
		}
		log.warn(
			`Bootstrap token file present on a bootstrapped server at ${token_store.path} — it would reopen bootstrap on an empty database; delete it`
		);
		return false;
	}

	try {
		await read_bootstrap_token({ token_store, log });
	} catch (err) {
		log.warn('Bootstrap unavailable: token file unreadable:', err);
		return false;
	}

	log.info(`Bootstrap token available: ${token_store.path}`);
	return true;
};

export interface WarnOnMissingKeeperDeps extends QueryDeps {
	log: Logger;
}

/**
 * Logs a `warn` when the database is bootstrapped and no live account holds the
 * keeper role. Bootstrap won't open again there, so only an undelete of a removed
 * keeper or a change in the database brings one back. For boot, whether or not the
 * server takes a daemon token.
 *
 * A failed read is a `warn` too, and doesn't throw.
 *
 * Twin of the Rust spine's `warn_on_missing_keeper`.
 */
export const warn_on_missing_keeper = async (deps: WarnOnMissingKeeperDeps): Promise<void> => {
	const { log } = deps;
	try {
		const lock_row = await deps.db.query_one<{ bootstrapped: boolean }>(
			'SELECT bootstrapped FROM bootstrap_lock WHERE id = 1'
		);
		if (!lock_row?.bootstrapped) return;
		if ((await query_role_grant_find_account_id_for_role(deps, ROLE_KEEPER)) !== null) return;
	} catch (error) {
		log.warn('Checking for a live keeper failed:', error);
		return;
	}
	log.warn(
		"No live account holds the keeper role on a bootstrapped server — bootstrap won't open again; undelete a deleted one or restore one in the database"
	);
};

/**
 * Create the `POST /bootstrap` route spec over `bootstrap_account`.
 *
 * Once the window is closed, or with no token store, it answers
 * `already_bootstrapped` and writes no audit row. The window closes on a success,
 * on losing the lock race, and on an unreadable token file, and can reopen
 * only at the next boot. A wrong token and a failed burn leave it open. The lock-race
 * loser writes no audit row and isn't charged to the limiter; every other
 * `BootstrapAccountFailure` is.
 *
 * @mutates `options.bootstrap_status` - set unavailable when the window closes
 * @mutates `options.daemon_token_state` - its `keeper_account_id`, on a success
 */
export const create_bootstrap_route_specs = (
	deps: RouteFactoryDeps,
	options: BootstrapRouteOptions
): Array<RouteSpec> => {
	const {
		session_cookie_name,
		bootstrap_status,
		token_store,
		daemon_token_state,
		bootstrap_ip_rate_limiter
	} = options;

	return [
		attach_route_handler(bootstrap_route_shape, async (route) => {
			// Short-circuit if bootstrap already completed or surface-only mounted.
			// In 'surface_only' mode `token_store === null`; in 'live' mode after
			// the window closes `available` is `false`. Either way the wire shape
			// is 403 ALREADY_BOOTSTRAPPED, and no audit row is written: the route
			// stays mounted for the life of the process, so an emit here would be
			// an unauthenticated, unbounded write channel.
			if (!bootstrap_status.available || token_store === null) {
				return route_fail(REST_ALREADY_BOOTSTRAPPED);
			}

			// Per-IP rate limit (before any token/DB work). Reserved, not
			// checked: the attempt counts against the cap until it settles, so
			// a concurrent burst of token guesses can't all pass before any of
			// it records. A refusal records it; the race loser, a success, and
			// a throw release it in the `finally`.
			// keyed by the address's rate-limit key (an IPv6 client's /64). With
			// no resolved client IP that is one shared `'unknown'` bucket, where
			// the Rust twin skips the limiter — the difference signup has too, and
			// one only an app mounted without the proxy middleware can show.
			const ip_key = bootstrap_ip_rate_limiter ? rate_limit_ip_key(route.client_ip) : null;
			const ip_reserved = await reserve_optional(bootstrap_ip_rate_limiter, ip_key, {
				signal: route.signal
			});
			if (!ip_reserved.ok) {
				return route_fail(REST_RATE_LIMIT_EXCEEDED, { retry_after: ip_reserved.retry_after });
			}
			try {
				const input = route.input;

				// `transaction: false` makes `route.db` the pool. `bootstrap_account`
				// manages its own transaction internally, and writes the success
				// row in it.
				const result = await bootstrap_account(
					{
						token_store,
						password: deps.password,
						keyring: deps.keyring,
						audit: deps.audit,
						log: deps.log
					},
					route,
					input.token,
					input,
					{ session_cookie_name }
				);
				if (!result.ok) {
					// The lock-race loser — the window open here, the lock already
					// flipped in the database. Close the window so the next caller
					// takes the short-circuit, and write nothing and charge nothing:
					// it is reachable only with the right token, and folding it into the
					// silent closed-window refusal keeps the post-bootstrap probe channel
					// write-free. Twin of the Rust spine's `bootstrap_handler`.
					if (result.error === ERROR_ALREADY_BOOTSTRAPPED) {
						bootstrap_status.available = false;
						return route_fail(REST_ALREADY_BOOTSTRAPPED);
					}
					// An unreadable token file closes the window. Bootstrap cannot
					// succeed without one, and `is_bootstrap_available` already reads
					// an unreadable file as unavailable at startup — so leaving the
					// flag set means the two disagree, and every later request takes
					// this leg and writes another audit row. A wrong token and an
					// undeletable file leave it open (the operator retries); the
					// limiter bounds those.
					if (result.error === ERROR_TOKEN_FILE_MISSING) bootstrap_status.available = false;
					ip_reserved.reservation.record();
					await deps.audit.emit(route, {
						event_type: 'bootstrap',
						outcome: 'failure',
						ip: route.client_ip,
						metadata: { error: result.error }
					});
					return route_fail(
						result.error === ERROR_TOKEN_FILE_MISSING
							? REST_TOKEN_FILE_MISSING
							: result.error === ERROR_TOKEN_FILE_UNDELETABLE
								? REST_TOKEN_FILE_UNDELETABLE
								: REST_INVALID_TOKEN
					);
				}

				// Successful bootstrap — committed, its token burned. Nothing is
				// reset: bootstrap has no account-grain bucket to forgive (it
				// predates any account), and the IP bucket is never refunded on
				// success (see `RateLimiter.reset`). Bootstrap is one-shot, so at
				// most `max_attempts - 1` residual entries survive — and they sit
				// on this route's own limiter, not login's.
				bootstrap_status.available = false;

				// the session was minted, and its cookie line formatted, in the
				// transaction; the line rides the success
				const { account, actor, set_cookie } = result;
				// the new keeper, set only now that its account has committed, so
				// the daemon leg never resolves to a row a rollback could undo
				if (daemon_token_state) {
					daemon_token_state.keeper_account_id = account.id;
					// the Rust spine's `DaemonTokenKeeperResolved` line
					deps.log.info('daemon token: keeper account set by bootstrap', {
						account_id: account.id
					});
				}

				return route_ok(
					{
						ok: true,
						account: { id: account.id, username: account.username },
						actor: { id: actor.id }
					},
					{ set_cookie: [set_cookie] }
				);
			} finally {
				ip_reserved.reservation.release();
			}
		})
	];
};
