/**
 * The password length rules, and `PasswordHashDeps`, the hashing capability routes
 * take. The Argon2id implementation is `auth/password_argon2.ts`, a module of its own
 * so that importing a schema doesn't load the native `@node-rs/argon2`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import type { Infer } from '@fuzdev/fuz_schema/schema.ts';

import { bounded_string } from '../primitive_schemas.ts';

/** Minimum length of a new password, in UTF-16 code units. */
export const PASSWORD_LENGTH_MIN = 12;

/** Maximum password length, in UTF-16 code units, which bounds the input to the hash. */
export const PASSWORD_LENGTH_MAX = 300;

/** A new password, at account creation or a password change, held to the current length rules. */
export const Password = meta(
	bounded_string({ min: PASSWORD_LENGTH_MIN, max: PASSWORD_LENGTH_MAX }),
	{
		sensitivity: 'secret'
	}
);
export type Password = Infer<typeof Password>;

/**
 * A password submitted to be checked against a stored hash. Any length from 1 to
 * `PASSWORD_LENGTH_MAX`, so raising `PASSWORD_LENGTH_MIN` locks no account out.
 */
export const PasswordProvided = meta(bounded_string({ min: 1, max: PASSWORD_LENGTH_MAX }), {
	sensitivity: 'secret'
});
export type PasswordProvided = Infer<typeof PasswordProvided>;

/**
 * Password hashing, injected into route factories and other callers. A caller takes
 * only what it uses, such as `Pick<PasswordHashDeps, 'hash_password'>`.
 *
 * `argon2_password_deps` rejects from all three with a `ServiceUnavailableError` when
 * password work is at capacity. Let it through: the route answers 503.
 */
export interface PasswordHashDeps {
	hash_password: (password: string) => Promise<string>;
	/** Whether the password matches. A stored hash it can't use is `false`, as a wrong password is. */
	verify_password: (password: string, password_hash: string) => Promise<boolean>;
	/**
	 * Does the work of a verify and resolves to `false`. Call it when the account lookup
	 * misses, so timing doesn't tell which accounts exist.
	 */
	verify_dummy: (password: string) => Promise<boolean>;
}
