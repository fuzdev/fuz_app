/**
 * The schemas and route shape of `POST /signup`, without its handler.
 *
 * Split from `auth/signup_routes.ts`, whose handler pulls in the query layer, so a
 * cross-process test suite can build the route's surface without it.
 *
 * @module
 */

import { literal, nullable, object, optional, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Email, Username, UsernameCanonical, Uuid } from '../primitive_schemas.ts';

import { Password } from './password.ts';
import { define_route_shape, type RouteShape } from '../http/route_spec.ts';
import { REST_NO_MATCHING_INVITE, REST_SIGNUP_CONFLICT } from '../http/error_schemas.ts';

/**
 * Input for `POST /signup`. Unless signup is open, `email` and `username` must match an
 * unclaimed invite (`query_invite_find_unclaimed_match_for_update`). Without an email,
 * only a username-only invite matches.
 */
export const SignupInput = object({
	username: Username,
	password: Password,
	email: optional(nullable(Email))
});
export type SignupInput = Infer<typeof SignupInput>;

/**
 * Output for `POST /signup`, the shape of `BootstrapOutput`. The response also sets the
 * session cookie.
 */
export const SignupOutput = object({
	ok: literal(true),
	account: object({ id: Uuid, username: UsernameCanonical }),
	actor: object({ id: Uuid })
});
export type SignupOutput = Infer<typeof SignupOutput>;

export interface SignupRouteShapeOptions {
	/** Whether a per-username signup limiter is wired: declares the route's `rate_limit` as `'both'`, not `'ip'`. */
	signup_account_rate_limited: boolean;
}

/**
 * The `POST /signup` route minus its handler. `create_signup_route_specs` attaches the
 * live one (`attach_route_handler`), and a cross-process surface builder a stub
 * (`stub_route_spec`).
 */
export const create_signup_route_shape = (
	options: SignupRouteShapeOptions
): RouteShape<
	readonly [typeof REST_NO_MATCHING_INVITE, typeof REST_SIGNUP_CONFLICT],
	typeof SignupOutput,
	{ account: 'none'; actor: 'none' },
	'both' | 'ip',
	typeof SignupInput
> =>
	define_route_shape({
		method: 'POST',
		path: '/signup',
		auth: { account: 'none', actor: 'none' },
		mints_credential: true,
		description: 'Create account (invite-gated or open signup)',
		transaction: false, // manages its own transaction for TOCTOU safety
		input: SignupInput,
		output: SignupOutput,
		rate_limit: options.signup_account_rate_limited ? 'both' : 'ip',
		errors: [REST_NO_MATCHING_INVITE, REST_SIGNUP_CONFLICT]
	});
