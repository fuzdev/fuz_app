/**
 * The invite row type, its client-safe schemas, and `invite_find`'s cursor grammar.
 *
 * @module
 */

import { nullable, object, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import { Email, Timestamp, UsernameCanonical, Uuid, type Username } from '../primitive_schemas.ts';
import type { FindPageCursorGrammar } from '../db/find_page.ts';

/** Invite row from the database. */
export interface Invite {
	id: Uuid;
	email: Email | null;
	username: Username | null;
	/** The claiming account. Back to `null` when that account is purged, so read `claimed_at` for whether the invite is claimed. */
	claimed_by: Uuid | null;
	claimed_at: string | null;
	created_at: string;
	/** The issuing actor, `null` once it is purged. */
	created_by: Uuid | null;
}

/**
 * Client-safe invite data, a `@fuzdev/fuz_schema` schema. Its `username` refuses
 * uppercase (`UsernameCanonical`), so what is stored has to be lowercase
 * (`CreateInviteInput.username`).
 */
export const InviteJson = object({
	id: Uuid,
	email: nullable(Email),
	username: nullable(UsernameCanonical),
	claimed_by: nullable(Uuid),
	claimed_at: nullable(Timestamp),
	created_at: Timestamp,
	created_by: nullable(Uuid)
});
export type InviteJson = Infer<typeof InviteJson>;

/**
 * Invite data with names, a `@fuzdev/fuz_schema` schema. `created_by_username` is
 * the issuing actor's `name`, and `claimed_by_username` the claiming account's
 * `username`. Each is `null` when its id is.
 */
export const InviteWithUsernamesJson = object({
	...InviteJson.def,
	created_by_username: nullable(string),
	claimed_by_username: nullable(string)
});
export type InviteWithUsernamesJson = Infer<typeof InviteWithUsernamesJson>;

/**
 * Input for creating an invite: an `email`, a `username`, or both. With neither,
 * the table's `invite_has_identifier` CHECK rejects the insert.
 */
export interface CreateInviteInput {
	email?: Email | null;
	/** Stored as given, so pass the output of parsing `Username`, which is lowercase. */
	username?: Username | null;
	/** The issuing actor, which must be active on a live account (`query_create_invite`). */
	created_by: Uuid;
}

/**
 * The `invite_find` cursor grammar (`db/find_page.ts`): `invite_cd`, newest
 * first by `created_at`, over the invite's UUID. Twin of the Rust
 * `INVITE_FIND_CURSOR_GRAMMAR`.
 */
export const INVITE_FIND_CURSOR_GRAMMAR: FindPageCursorGrammar = {
	tags: ['invite_cd'],
	id_kind: 'uuid'
};
