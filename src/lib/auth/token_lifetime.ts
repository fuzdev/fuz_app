/**
 * API token lifetime — the temporal axis of a minted credential.
 *
 * `lifetime` is **required** on `account_token_create`, as `scope` is, so no
 * caller of that action gets a never-expiring token by omission. One who wants
 * it spells `{kind: 'eternal'}`.
 *
 * A lifetime is stored as `api_token.expires_at`, which the queries that
 * authenticate a token check against the database clock.
 *
 * @module
 */

import {
	integer,
	literal,
	max_value,
	min_value,
	number,
	object,
	pipe,
	tagged_union,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * Upper bound on `ttl.days` — a sanity cap (100 years), not a policy ceiling.
 * Shared with the Rust twin so out-of-range requests 400 identically on both
 * spines.
 */
export const TOKEN_TTL_DAYS_MAX = 36_500;

/**
 * Caller-provided lifetime for `account_token_create`, a `@fuzdev/fuz_schema`
 * schema.
 *
 * `eternal` mints a never-expiring token (`expires_at` NULL); `ttl` bounds it
 * to `days` from mint time. `eternal` is deliberately the first variant so
 * schema-driven test generators produce it by default.
 */
export const TokenLifetimeInput = tagged_union('kind', [
	object({ kind: literal('eternal') }),
	object({
		kind: literal('ttl'),
		days: pipe(number, integer, min_value(1), max_value(TOKEN_TTL_DAYS_MAX))
	})
]);
export type TokenLifetimeInput = Infer<typeof TokenLifetimeInput>;

/**
 * Resolve a lifetime input to the `expires_at` the mint query stores: `null` for
 * an eternal token, else `days` of 24 hours after `now`, the mint time.
 */
export const token_lifetime_to_expires_at = (
	lifetime: TokenLifetimeInput,
	now: Date = new Date()
): Date | null => {
	if (lifetime.kind === 'eternal') return null;
	return new Date(now.getTime() + lifetime.days * 86_400_000);
};
