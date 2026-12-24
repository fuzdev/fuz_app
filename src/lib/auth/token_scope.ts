/**
 * `TokenScope` — the per-credential authority narrowing stored on
 * `api_token.scope`.
 *
 * Twin of the Rust spine's `fuz_auth/src/token_scope.rs`. Both spines read the
 * same `api_token.scope` JSONB, so the `kind` strings, the field names, and the
 * version constant must match exactly.
 *
 * ## The whole vocabulary
 *
 * Two variants, and three rules:
 *
 * 1. **`full` must be spelled at mint.** `account_token_create` takes a required
 *    `scope`, the column is `NOT NULL`, and sessions and daemon tokens always
 *    resolve to `full`. No credential is without a scope, so a missing one can't
 *    be read as full authority.
 * 2. **`methods` denies every method it does not list.** An empty list is legal
 *    and renders the token inert for RPC — unlike an empty `credential_types`
 *    allowlist, which is rejected because it renders an *action* unreachable.
 * 3. **A narrowed token is RPC-only.** Outside the RPC endpoints, each fuz_app
 *    surface that serves account data or carries authority refuses a `methods`
 *    token or answers it as an anonymous caller. A consumer's own route has to
 *    enforce this itself (`RouteAuth.required_scope` says how).
 *    `docs/security.md` §Token scoping goes through the surfaces.
 *
 * @module
 */

import {
	array,
	boolean,
	literal,
	object,
	optional,
	parse,
	string,
	tagged_union,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import { to_bytes } from '@fuzdev/fuz_util/bytes.ts';

import { is_valid_name } from './name_schema.ts';

/** Current `TokenScope` document version. Must match the Rust `TOKEN_SCOPE_VERSION`. */
export const TOKEN_SCOPE_VERSION = 1;

/**
 * Serialized-document cap, in UTF-8 bytes of the document's compact JSON (no
 * whitespace, what `JSON.stringify` writes) — never the text a driver or
 * Postgres prints it as, which for `jsonb` adds a space after every `:` and
 * `,`. Must match the Rust `MAX_TOKEN_SCOPE_BYTES`, which measures the same.
 */
export const MAX_TOKEN_SCOPE_BYTES = 4 * 1024;

/**
 * The stored `api_token.scope` document, a `@fuzdev/fuz_schema` schema.
 *
 * `grandfathered` marks a token minted before scoping existed, which the
 * `api_token_scope` migration gave full authority. It is for the token list
 * alone: enforcement never branches on it, which is what stops "grandfathered"
 * from becoming a third authority level.
 *
 * Another `version` or an unknown key fails to parse, `methods` beside
 * `kind: 'full'` included. So a later version's document is refused, not read
 * without the part this version doesn't know.
 */
export const TokenScope = tagged_union('kind', [
	object({
		version: literal(TOKEN_SCOPE_VERSION),
		kind: literal('full'),
		grandfathered: optional(boolean)
	}),
	object({
		version: literal(TOKEN_SCOPE_VERSION),
		kind: literal('methods'),
		methods: array(string),
		grandfathered: optional(boolean)
	})
]);
export type TokenScope = Infer<typeof TokenScope>;

/**
 * The `scope` input accepted by `account_token_create` — the stored shape minus
 * the row-owned fields, a `@fuzdev/fuz_schema` schema.
 *
 * `version` and `grandfathered` are refused as unknown keys: the first is stamped
 * by `token_scope_full` / `token_scope_methods`, and the second is the migration's
 * mark for tokens that predate scoping.
 *
 * A method name isn't checked against the mounted actions, so a misspelled one is
 * stored without an error.
 */
export const TokenScopeInput = tagged_union('kind', [
	object({ kind: literal('full') }),
	object({ kind: literal('methods'), methods: array(string) })
]);
export type TokenScopeInput = Infer<typeof TokenScopeInput>;

/** A full-authority scope, not marked `grandfathered`. */
export const token_scope_full = (): TokenScope => ({
	version: TOKEN_SCOPE_VERSION,
	kind: 'full'
});

/** A narrowed scope over `methods`, kept as given. An empty list admits no method. */
export const token_scope_methods = (methods: Array<string>): TokenScope => ({
	version: TOKEN_SCOPE_VERSION,
	kind: 'methods',
	methods
});

/**
 * Build the stored scope from a mint-time input.
 *
 * Duplicate method names collapse into one, first occurrence kept: the set is
 * what the scope admits, and the Rust spine stores a set, so both count the
 * same methods (the `account_token_find` label reads `N methods`).
 */
export const token_scope_from_input = (input: TokenScopeInput): TokenScope =>
	input.kind === 'full' ? token_scope_full() : token_scope_methods([...new Set(input.methods)]);

/** Whether `scope` admits dispatching `method`. */
export const token_scope_admits_method = (scope: TokenScope, method: string): boolean =>
	scope.kind === 'full' || scope.methods.includes(method);

/**
 * Whether `scope` admits a surface outside the RPC endpoints: only `full` does
 * (the module's rule 3). A method list alone would be a false promise, since a
 * token labeled as scoped to one method could still use the other routes a
 * bearer token reaches.
 *
 * This only answers. A route refuses a narrowed token by declaring
 * `RouteAuth.required_scope`.
 */
export const token_scope_admits_non_rpc = (scope: TokenScope): boolean => scope.kind === 'full';

/**
 * The non-RPC surfaces fuz_app itself mounts that refuse a narrowed token
 * (rule 3), each the `<name>` of a `surface:<name>` capability. Twin of the Rust
 * `TokenSurface` enum, name for name, except `app_surface`, the opt-in
 * `GET /api/surface` explorer (`server/surface_route.ts`), which only the TS
 * spine serves.
 *
 * Not a registry: a consumer's route names its own surface in
 * `RouteAuth.required_scope`, with no entry here. A name decides nothing. It
 * labels which surface refused, in the `required_scope` a denial reports.
 */
export const TOKEN_SURFACES = [
	'db_admin',
	'fact_bare',
	'audit_stream',
	'ws_upgrade',
	'app_surface'
] as const;
export type TokenSurface = (typeof TOKEN_SURFACES)[number];

/**
 * Whether `value` is one of `TOKEN_SURFACES`, without the `surface:` prefix. To
 * check a declared capability, use `is_route_scope_capability`.
 */
export const is_token_surface = (value: string): value is TokenSurface =>
	(TOKEN_SURFACES as ReadonlyArray<string>).includes(value);

const CAPABILITY_RPC_PREFIX = 'rpc:';
const CAPABILITY_SURFACE_PREFIX = 'surface:';

/**
 * The capability a denial names when a token's scope doesn't list `method`:
 * `rpc:<method>`.
 */
export const token_scope_method_capability = (method: string): string =>
	`${CAPABILITY_RPC_PREFIX}${method}`;

/**
 * Whether `value` is a capability a route may declare as `auth.required_scope`:
 * `surface:<name>`, the name on the shared grammar (`is_valid_name`).
 *
 * Checks the form, not membership in `TOKEN_SURFACES`, so a consumer names its
 * own surface. `rpc:<method>` is `false`: it belongs to the RPC dispatcher's
 * per-method gate, which a route never reaches.
 */
export const is_route_scope_capability = (value: string): boolean =>
	value.startsWith(CAPABILITY_SURFACE_PREFIX) &&
	is_valid_name(value.slice(CAPABILITY_SURFACE_PREFIX.length));

/**
 * The flat body of the 403 that a surface outside the RPC endpoints answers a
 * narrowed token with, `capability` being the surface's `surface:<name>`. The RPC
 * endpoints refuse with a JSON-RPC error instead.
 *
 * Twin of the Rust `token_scope_surface_denied_response`.
 */
export const token_scope_denied_body = (
	capability: string
): { error: 'token_scope_required'; required_scope: string } => ({
	error: 'token_scope_required',
	required_scope: capability
});

/**
 * The label `account_token_find` shows for a scope: `full`,
 * `full (grandfathered)`, or `N methods`.
 */
export const token_scope_label = (scope: TokenScope): string => {
	if (scope.kind === 'full') return scope.grandfathered ? 'full (grandfathered)' : 'full';
	return `${scope.methods.length} methods`;
};

/** The UTF-8 byte length of `json`, the unit `MAX_TOKEN_SCOPE_BYTES` counts. */
const token_scope_json_bytes = (json: string): number => to_bytes(json).length;

/**
 * Read a document's parsed JSON value, enforcing the size cap on its compact
 * serialization and the schema; `null` when it is unreadable.
 */
const token_scope_from_value = (value: unknown): TokenScope | null => {
	// `JSON.stringify(undefined)` returns `undefined`, not a string — so a row
	// missing the column entirely must be caught here rather than measured.
	const json = JSON.stringify(value);
	if (json === undefined || token_scope_json_bytes(json) > MAX_TOKEN_SCOPE_BYTES) return null;
	const parsed = parse(TokenScope, value);
	return parsed.ok ? parsed.value : null;
};

/**
 * Parse the JSON text of a stored document. `null` when it is unreadable: not
 * JSON, off the `TokenScope` schema, or over `MAX_TOKEN_SCOPE_BYTES`, which counts
 * the document's compact form and not `raw`. A `raw` of more than twice that many
 * UTF-16 code units is `null` without being parsed.
 *
 * **Fail-closed**: `null` means "refuse the credential", never "allow
 * everything". The scope *is* the gate, so widening on a parse failure would
 * hand a narrowed token full authority exactly when something is already wrong.
 */
export const parse_token_scope = (raw: string): TokenScope | null => {
	// Refuses no document either spine can write. Postgres prints a `jsonb` as its
	// compact form plus one space after each `:` and `,` outside strings, each of
	// which is a byte of that form beside its braces, so the text is under twice
	// the cap. `length` counts code units, which never exceed UTF-8 bytes.
	if (raw.length > 2 * MAX_TOKEN_SCOPE_BYTES) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	return token_scope_from_value(value);
};

/**
 * Serialize for storage, as compact JSON.
 *
 * @throws Error when the document is over `MAX_TOKEN_SCOPE_BYTES`
 */
export const serialize_token_scope = (scope: TokenScope): string => {
	const json = JSON.stringify(scope);
	const bytes = token_scope_json_bytes(json);
	if (bytes > MAX_TOKEN_SCOPE_BYTES) {
		throw new Error(
			`token scope document is ${bytes} bytes, exceeding the ${MAX_TOKEN_SCOPE_BYTES} byte cap`
		);
	}
	return json;
};

/**
 * Read a stored `api_token.scope` back into a `TokenScope`, given the parsed
 * `jsonb` value or its text. `null` when the document is unreadable, and
 * the credential must then be refused (`parse_token_scope`).
 */
export const parse_stored_token_scope = (value: unknown): TokenScope | null =>
	typeof value === 'string' ? parse_token_scope(value) : token_scope_from_value(value);
