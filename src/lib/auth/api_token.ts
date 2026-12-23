/**
 * The format, hashing, and generation of API tokens. A raw token is `secret_fuz_token_`
 * and a base64url body. The database stores its blake3 hash and its public id
 * (`to_api_token_id`), never the raw token.
 *
 * `auth/bearer_auth.ts` authenticates a request by one. Twin of the Rust
 * `fuz_auth/src/api_token.rs`.
 *
 * @module
 */

import { pipe, regex, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';

import { generate_random_base64url } from '../crypto.ts';

/** Prefix for all fuz API tokens (enables secret scanning). */
export const API_TOKEN_PREFIX = 'secret_fuz_token_';

/** Random bytes encoded into the raw token body (256 bits). */
export const API_TOKEN_ENTROPY_BYTES = 32;

/** Length of the unpadded base64url body that encodes `API_TOKEN_ENTROPY_BYTES`. */
export const API_TOKEN_BODY_LENGTH = Math.ceil((API_TOKEN_ENTROPY_BYTES * 4) / 3);

/**
 * A raw API token: `API_TOKEN_PREFIX`, then exactly `API_TOKEN_BODY_LENGTH` base64url
 * characters.
 */
export const API_TOKEN_REGEX = new RegExp(
	`^${API_TOKEN_PREFIX}[A-Za-z0-9_-]{${API_TOKEN_BODY_LENGTH}}$`
);

/**
 * Whether `raw` has the shape of a raw API token (`API_TOKEN_REGEX`), which says nothing
 * about whether the token exists.
 */
export const is_api_token_shaped = (raw: string): boolean => API_TOKEN_REGEX.test(raw);

/** Prefix on the public API token id (e.g. `tok_abC0_d-3xyzA`). */
export const API_TOKEN_ID_PREFIX = 'tok_';

/** Length of the public id's body — the raw token body's first characters. */
export const API_TOKEN_ID_BODY_LENGTH = 12;

/**
 * A public API token id: `API_TOKEN_ID_PREFIX`, then exactly `API_TOKEN_ID_BODY_LENGTH`
 * base64url characters.
 */
export const API_TOKEN_ID_REGEX = new RegExp(
	`^${API_TOKEN_ID_PREFIX}[A-Za-z0-9_-]{${API_TOKEN_ID_BODY_LENGTH}}$`
);

/** The public id of an API token (`API_TOKEN_ID_REGEX`), derived by `to_api_token_id`. */
export const ApiTokenId = pipe(string, regex(API_TOKEN_ID_REGEX));
export type ApiTokenId = Infer<typeof ApiTokenId>;

/** Hash a raw API token to its storage key: the hex blake3 of the whole token, prefix included. */
export const hash_api_token = (token: string): string => hash_blake3(token);

/**
 * The public id of a raw API token: `API_TOKEN_ID_PREFIX`, then the first
 * `API_TOKEN_ID_BODY_LENGTH` characters of the token's body.
 *
 * The Rust twin returns `None` where this throws.
 *
 * @param token - the whole raw token, `API_TOKEN_PREFIX` included
 * @throws Error when `token` is not `is_api_token_shaped`
 */
export const to_api_token_id = (token: string): ApiTokenId => {
	if (!is_api_token_shaped(token)) throw new Error('to_api_token_id: not an API token');
	return (
		API_TOKEN_ID_PREFIX +
		token.slice(API_TOKEN_PREFIX.length, API_TOKEN_PREFIX.length + API_TOKEN_ID_BODY_LENGTH)
	);
};

/**
 * Generate an API token, with its public id and the hash to store. The raw `token` can't
 * be recovered from either, so show it to the user now.
 */
export const generate_api_token = (): { token: string; id: string; token_hash: string } => {
	const token = `${API_TOKEN_PREFIX}${generate_random_base64url(API_TOKEN_ENTROPY_BYTES)}`;
	return { token, id: to_api_token_id(token), token_hash: hash_api_token(token) };
};
