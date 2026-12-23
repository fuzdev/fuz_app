/**
 * Validator schemas for the values that no one domain owns, in
 * `@fuzdev/fuz_schema`: strings bounded in length, usernames, emails, ids,
 * timestamps, and hashes. A URL is `Url` from `@fuzdev/fuz_util/url.ts`.
 *
 * Client-safe: nothing here imports `@fuzdev/blake3-wasm`, so wire schemas
 * that validate a hash don't pull the WASM binary into a bundle.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	brand,
	check,
	iso_datetime,
	max_length,
	message,
	min_length,
	optional,
	pipe,
	regex,
	string,
	to_lower_case,
	transform,
	uuid,
	with_default_fn,
	type Infer,
	type PipeSchema
} from '@fuzdev/fuz_schema/schema.ts';
import { FACT_HASH_EXACT } from '@fuzdev/fuz_util/hash_schemas.ts';

// TODO consider `brand` on Username and Email for compile-time safety

/** Length bounds for `bounded_string`, in UTF-16 code units. */
export interface BoundedStringOptions {
	/** Shortest string admitted. Omit for no lower bound. */
	min?: number;
	/** Longest string admitted. */
	max: number;
	/** Message for the over-`max` issue, in place of the schema library's default. */
	max_message?: string;
}

/**
 * A string schema whose length is bounded in UTF-16 code units, which
 * `String.length` measures and the Rust spine counts too
 * (`encode_utf16().count()`), so an astral-plane character costs two on both.
 */
export const bounded_string = (
	options: BoundedStringOptions
): PipeSchema<string, typeof string> => {
	const { min, max, max_message } = options;
	const max_step =
		max_message === undefined ? max_length(max) : message(max_length(max), max_message);
	return min === undefined ? pipe(string, max_step) : pipe(string, min_length(min), max_step);
};

export const USERNAME_LENGTH_MIN = 3;

/** Maximum username length (matches GitHub's limit). The grammar is ASCII, so units and characters agree. */
export const USERNAME_LENGTH_MAX = 39;

/**
 * The creation username's grammar: a letter, then letters, digits, `_` or
 * `-`, ending in a letter or digit. It takes two characters at least, and
 * `Username` bounds the length beside it.
 */
export const USERNAME_REGEX = /^[a-zA-Z][0-9a-zA-Z_-]*[0-9a-zA-Z]$/;

/** Maximum length for username input on login/lookup, in UTF-16 code units, measured before trimming — more permissive than `USERNAME_LENGTH_MAX` for forward-compatibility if the creation limit is raised. */
export const USERNAME_PROVIDED_LENGTH_MAX = 255;

/**
 * Username for account creation: `USERNAME_REGEX` within `USERNAME_LENGTH_MIN` and
 * `USERNAME_LENGTH_MAX`, lowercased on output, the form an account row stores
 * (`UsernameCanonical`).
 *
 * The grammar admits no whitespace, so a padded name is refused, not trimmed. A
 * string outside the bounds and off the grammar gets the length issue alone.
 */
export const Username = pipe(
	bounded_string({ min: USERNAME_LENGTH_MIN, max: USERNAME_LENGTH_MAX }),
	regex(USERNAME_REGEX),
	to_lower_case
);
export type Username = Infer<typeof Username>;

/**
 * Refuse a username holding `@`, for a creation path that bypasses
 * `Username` (a dev seeder, a test fixture). The login lookup
 * (`query_account_with_password_hash`) matches username or email in one
 * query, sound only while the two value spaces are disjoint on `@`: a
 * username holding one could equal another account's email, and the lookup
 * would match two rows.
 *
 * @throws Error when `username` contains `@`
 */
export const assert_username_not_email_shaped = (username: string): void => {
	if (username.includes('@')) {
		throw new Error(
			`username "${username}" contains "@" — a username must never match the email side of the login lookup`
		);
	}
};

/**
 * `USERNAME_REGEX` in lowercase, the grammar of what `Username` outputs. An
 * `account` row's `account_username_lowercase` CHECK holds the case alone.
 */
export const USERNAME_CANONICAL_REGEX = /^[a-z][0-9a-z_-]*[0-9a-z]$/;

/**
 * A username as `Username` outputs it, for the `username` of an output: the
 * bounds of `Username` and `USERNAME_CANONICAL_REGEX`, no transform. A
 * username in any other case fails, where `Username` lowercases it.
 */
export const UsernameCanonical = pipe(
	bounded_string({ min: USERNAME_LENGTH_MIN, max: USERNAME_LENGTH_MAX }),
	regex(USERNAME_CANONICAL_REGEX)
);
export type UsernameCanonical = Infer<typeof UsernameCanonical>;

/**
 * Username submitted for login or lookup — minimal validation, for
 * forward-compatibility if the creation grammar changes: at least one and at
 * most `USERNAME_PROVIDED_LENGTH_MAX` UTF-16 code units, measured before
 * trimming, holding a character that isn't whitespace.
 *
 * Canonicalized to `.trim().toLowerCase()` at parse time, so login's
 * per-account rate-limit key and its lookup see one value whatever the casing
 * or surrounding whitespace, as `Username` canonicalizes what is stored.
 */
export const UsernameProvided = pipe(
	bounded_string({ min: 1, max: USERNAME_PROVIDED_LENGTH_MAX }),
	// JS `\s` is exactly the set `trim` removes, so this refuses what would trim to nothing
	message(regex(/\S/), 'Username must not be empty after trimming whitespace'),
	transform((s) => s.trim().toLowerCase())
);
export type UsernameProvided = Infer<typeof UsernameProvided>;

/**
 * Maximum email length in UTF-8 **bytes**: RFC 5321's 256-octet path
 * (§4.5.3.1.3) without its angle brackets. The Rust spine checks the same bound.
 */
export const EMAIL_LENGTH_MAX = 254;

/**
 * Loose email shape `local@domain.tld`: a non-empty local part, exactly one
 * `@`, a domain that holds a `.` and neither starts nor ends with one, and
 * no whitespace. Accepts `a@b.c` (single-char TLDs are fine), `a@b..c` and
 * `user+tag@a.co`. The Rust spine's `is_valid_email` is the same rule.
 *
 * The negated class excludes `\s` **plus** U+0085 (NEL): JS's `\s` omits
 * U+0085 but Unicode `White_Space` (Rust's `char::is_whitespace`) includes
 * it, so excluding it keeps the whitespace set identical across the twins.
 * (The Rust side correspondingly also rejects U+FEFF, which JS `\s` treats as
 * whitespace but Unicode `White_Space` does not — so both spines reject
 * exactly `White_Space ∪ {U+FEFF}`.)
 *
 * Linear in the input's length: the `@` can match only the first `@`, and the
 * `\.` only the domain's first `.`, since the classes before each exclude it,
 * so the tail after the `\.` is scanned once. The domain spelled
 * `[^\s\u0085@.][^\s\u0085@]*\.[^\s\u0085@]*[^\s\u0085@.]`, the same
 * language, is quadratic: it tries every `.` as the split.
 */
export const EMAIL_REGEX = /^[^\s\u0085@]+@[^\s\u0085@.]+\.[^\s\u0085@]*[^\s\u0085@.]$/;

/** The message of an email over `EMAIL_LENGTH_MAX` bytes, on `Email`. */
export const EMAIL_LENGTH_MESSAGE = `Email must be at most ${EMAIL_LENGTH_MAX} bytes`;

const utf8_encoder = new TextEncoder();

/**
 * Whether `s` is at most `EMAIL_LENGTH_MAX` bytes in UTF-8, the bound `Email`
 * checks.
 */
export const is_email_within_length_max = (s: string): boolean =>
	// a string has at least as many UTF-8 bytes as code units, so a long one is refused unencoded
	s.length <= EMAIL_LENGTH_MAX && utf8_encoder.encode(s).length <= EMAIL_LENGTH_MAX;

/**
 * An email address, by its shape (`EMAIL_REGEX`) and its length in UTF-8 bytes
 * (`EMAIL_LENGTH_MAX`).
 *
 * Deliberately permissive: not RFC 5322 conformance or deliverability, which only
 * a confirmation email proves. Case is preserved, and surrounding whitespace is
 * refused rather than trimmed, so what is stored is what was sent, and a
 * case-insensitive lookup folds in the database (`LOWER(email)`).
 *
 * A well-formed address over the bound gets `EMAIL_LENGTH_MESSAGE`. Its JSON
 * Schema carries the bound as `maxLength`, which counts characters.
 */
export const Email = pipe(
	string,
	message(max_length(EMAIL_LENGTH_MAX), EMAIL_LENGTH_MESSAGE),
	regex(EMAIL_REGEX),
	message(check(is_email_within_length_max), EMAIL_LENGTH_MESSAGE)
);
export type Email = Infer<typeof Email>;

/** Returns a new random (v4) `Uuid`. */
export const create_uuid = (): Uuid => crypto.randomUUID() as Uuid;

/**
 * The UUID grammar of RFC 9562, in either case: five groups of hex digits,
 * 8-4-4-4-12, with a version from 1 to 8 and the RFC's variant, or the nil or
 * the max UUID. The same source as the pattern fuz_schema's `uuid` renders to JSON
 * Schema, and the grammar of the Rust spine's `is_valid_uuid`.
 */
export const UUID_REGEX =
	/^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$/;

/**
 * Branded UUID schema: `UUID_REGEX`'s grammar in either case, output in lowercase.
 * That is the form Postgres renders a `uuid` in, so a parsed id compares equal to
 * the same id read back from the database. The Rust spine canonicalizes the same way.
 */
export const Uuid = brand(pipe(string, uuid, to_lower_case), 'Uuid');
export type Uuid = Infer<typeof Uuid>;

/** `Uuid` that defaults to a fresh `create_uuid()` when the input is `undefined`. */
export const UuidWithDefault = with_default_fn(Uuid, create_uuid);
export type UuidWithDefault = Infer<typeof UuidWithDefault>;

/**
 * A timestamp on the wire: a date and time of RFC 3339 in UTC, fuz_schema's
 * `iso_datetime`, which both spines' `YYYY-MM-DDTHH:MM:SSZ`
 * (`iso8601_timestamp_column`) and a `toISOString()` stamp satisfy. Not
 * branded.
 */
export const Timestamp = pipe(string, iso_datetime);
export type Timestamp = Infer<typeof Timestamp>;

/**
 * A `blake3:`-prefixed fact hash on the wire: `FACT_HASH_EXACT`, output as the
 * `FactHash` of `@fuzdev/fuz_util/hash_schemas.ts`, which `FactStore` takes.
 */
export const FactHashSchema = brand(pipe(string, regex(FACT_HASH_EXACT)), 'FactHash');

/** A BLAKE3 hex hash's grammar: 64 lowercase hex characters (256-bit output). */
export const BLAKE3_HASH_REGEX = /^[0-9a-f]{64}$/;

/** The message of a string off `BLAKE3_HASH_REGEX`. */
export const BLAKE3_HASH_MESSAGE = 'Expected a 64-character lowercase hex blake3 hash';

/**
 * A BLAKE3 hex hash: `BLAKE3_HASH_REGEX`, whose issue carries
 * `BLAKE3_HASH_MESSAGE`. A value that is no string gets fuz_schema's message.
 */
export const Blake3Hash = pipe(string, message(regex(BLAKE3_HASH_REGEX), BLAKE3_HASH_MESSAGE));
export type Blake3Hash = Infer<typeof Blake3Hash>;

/** The `description` of `ActingActor`. */
export const ACTING_ACTOR_DESCRIPTION =
	'Actor on the authenticated account that this request acts as. Omit on single-actor accounts; required on multi-actor.';

/**
 * The `acting` field of an input: which of the authenticated account's actors the
 * request acts as.
 *
 * On an input that declares it, the dispatcher resolves the actor
 * (`resolve_acting_actor`) and loads its role grants before the role check:
 *
 * - omitted, on an account with one actor: that actor
 * - omitted, with several: no actor when `auth.actor` is `'optional'`, otherwise
 *   refused as `actor_required`, with the actors to pick from
 * - an actor of the account: that actor
 * - any other UUID: refused as `actor_not_on_account`
 *
 * `parse_acting` tells how a malformed one is read.
 *
 * A spec declares it exactly when its `auth.actor` isn't `'none'`, on the input, or
 * on a REST route's query, and registration throws otherwise. The field is found
 * by reference (`input_schema_declares_acting`), so declare this export, not a copy.
 */
export const ActingActor = meta(optional(Uuid), { description: ACTING_ACTOR_DESCRIPTION });
export type ActingActor = Infer<typeof ActingActor>;
