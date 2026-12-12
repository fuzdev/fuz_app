/**
 * Id access — how an action's handler checks the caller's access to the id
 * each input field carries, declared on the field and read by the id-access
 * census (`testing/cross_backend/id_access_census.ts`).
 *
 * A field declares its kind with `meta(field, {id_access})`, the key this
 * module adds to fuz_schema's `SchemaMeta` by declaration merging, at the
 * **object entry** that names the field — never on a shared field schema
 * (`Uuid`, `RoomId`), which would carry the kind into every method reusing
 * it. A module that declares one and imports nothing else from here adds
 * `import type {} from '@fuzdev/fuz_app/id_access.ts';`.
 *
 * `find_id_access_fields` walks an input schema and finds every id field —
 * a uuid, a hash, an API token id, or a string named `id`, `ids`, `*_id` or
 * `*_ids` — with what it declares; `id_access_column` is the action
 * manifest's `id_access` column built from it. The Rust spine declares the
 * same kinds on its specs (`IdAccess` in `fuz_auth`), and the manifest parity
 * gates hold the two columns equal.
 *
 * A declaration is a claim about the handler, not a tested check.
 *
 * @module
 */

import {
	literal,
	object,
	literals,
	pipe,
	regex,
	string,
	tagged_union,
	type AnySchema,
	type Infer,
	type SchemaNode
} from '@fuzdev/fuz_schema/schema.ts';
import { get_meta } from '@fuzdev/fuz_schema/meta.ts';

/** What an `own` field is owned by: the caller's account, acting actor, or connection. */
export const IdAccessGrain = literals(['account', 'actor', 'connection']);
export type IdAccessGrain = Infer<typeof IdAccessGrain>;

/**
 * Where an `admin` field's gate is: the method's role gate (`role`, at least
 * one role and every one `admin` or `keeper`), or a handler-level gate on
 * this field alone, the method open to non-admins (`field`).
 */
export const IdAccessAdminGate = literals(['role', 'field']);
export type IdAccessAdminGate = Infer<typeof IdAccessAdminGate>;

/**
 * How a handler checks the caller's access to the id a field carries. One
 * closed set; the Rust twin is `fuz_auth`'s `IdAccess`, and `id_access_token`
 * gives the token both write in the manifest and in census lines.
 *
 * - `view`, `edit`, `manage` — the caller's access tier on the referenced row
 * - `member` — the caller is a member of the referenced scope
 * - `own` — the row belongs to the caller's account, acting actor, or connection
 * - `self_or_admin` — the caller's own account, or any for an admin
 * - `admin` — only an admin reaches it (`gate` says where it is checked)
 * - `target` — the id names whom the call acts on, not something the caller reads
 * - `public` — any caller may name any id
 * - `bound` — checked through another field of the same input (`to`, its path)
 * - `delegated` — a predicate the mounting injects decides; the mounting
 *   restates its concrete kind in the census's overrides
 * - `possession` — holding the id is the capability (a content hash, a secret)
 */
export const IdAccess = tagged_union('kind', [
	object({ kind: literal('view') }),
	object({ kind: literal('edit') }),
	object({ kind: literal('manage') }),
	object({ kind: literal('member') }),
	object({ kind: literal('own'), grain: IdAccessGrain }),
	object({ kind: literal('self_or_admin') }),
	object({ kind: literal('admin'), gate: IdAccessAdminGate }),
	object({ kind: literal('target') }),
	object({ kind: literal('public') }),
	object({ kind: literal('bound'), to: string }),
	object({ kind: literal('delegated') }),
	object({ kind: literal('possession') })
]);
export type IdAccess = Infer<typeof IdAccess>;

/**
 * The token grammar: a kind, with its parameter after a `:` where it has one.
 * A `bound` target is a field path — keys joined by `.`, `[]` after an array,
 * `{}` after a record.
 */
export const ID_ACCESS_TOKEN_REGEX =
	/^(view|edit|manage|member|self_or_admin|target|public|delegated|possession|own:(account|actor|connection)|admin:(role|field)|bound:[A-Za-z_][A-Za-z0-9_]*(\[\]|\{\})*(\.[A-Za-z_][A-Za-z0-9_]*(\[\]|\{\})*)*)$/;

/** An `IdAccess` as its token (`own:account`, `bound:cord_id`), what the manifest column holds. */
export const IdAccessToken = pipe(string, regex(ID_ACCESS_TOKEN_REGEX));
export type IdAccessToken = Infer<typeof IdAccessToken>;

/**
 * The token of `access`: the kind, then `:` and its parameter for `own`,
 * `admin`, and `bound`. Twin of the Rust `IdAccess::token`.
 *
 * @param access - the kind
 * @returns its token
 */
export const id_access_token = (access: IdAccess): string => {
	switch (access.kind) {
		case 'own':
			return `own:${access.grain}`;
		case 'admin':
			return `admin:${access.gate}`;
		case 'bound':
			return `bound:${access.to}`;
		default:
			return access.kind;
	}
};

/**
 * A census-side restatement of a field's kind, for a mounting whose injected
 * predicate decides it (a `delegated` field) or changes what the spec says.
 * It never enters the manifest; `reason` says why the mounting's kind is this.
 */
export const IdAccessOverride = object({ access: IdAccess, reason: string });
export type IdAccessOverride = Infer<typeof IdAccessOverride>;

/**
 * The kind of the `acting` input key on every actor-axis method: the
 * dispatcher resolves it to one of the caller's own actors. Declared once
 * here, so `acting` appears in no column and declares nothing itself.
 */
export const ACTING_ID_ACCESS: IdAccess = { kind: 'own', grain: 'actor' };

declare module '@fuzdev/fuz_schema/meta.ts' {
	interface SchemaMeta {
		/**
		 * How the handler checks the caller's access to the id this field
		 * carries (`IdAccess`). Declared at the object entry naming the field,
		 * read by `find_id_access_fields` from every schema between that entry
		 * and the id it reaches.
		 */
		id_access?: IdAccess;
	}
}

/** What a leaf's format or name says it is, in the order the detector tries them. */
export type IdAccessDetection = 'uuid' | 'hash' | 'token' | 'name';

/** One id field of an input schema, every occurrence of its path merged. */
export interface IdAccessField {
	/** Keys joined by `.`, `[]` after an array, `{}` after a record (`principal.actor_id`, `ids[]`). */
	path: string;
	/**
	 * What made it an id field, the strongest any occurrence had
	 * (`uuid` over `hash` over `token` over `name`), or `null` when the path
	 * is a declaration reaching no id leaf.
	 */
	detected: IdAccessDetection | null;
	/** The distinct tokens declared on its occurrences, sorted. */
	declared: Array<string>;
	/** Whether some occurrence carries no declaration (a union option that declares none). */
	undeclared_occurrence: boolean;
}

/** The detector's name rule: `id`, `ids`, `*_id`, `*_ids`. */
const ID_NAME_REGEX = /^ids?$|_ids?$/;
/** A 64-hex-digit hash (`BLAKE3_HASH_REGEX`, `FACT_HASH_EXACT`). */
const HASH_SOURCE = '[0-9a-f]{64}';
/** An API token id (`API_TOKEN_ID_REGEX`). */
const TOKEN_SOURCE_PREFIX = '^tok_';

/** The input key the walk skips: `ACTING_ID_ACCESS` covers it. */
const ACTING_KEY = 'acting';

const join_path = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

const compare_strings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A declaration in scope, with whether a detected leaf has taken it. */
interface Declaration {
	readonly token: string;
	readonly path: string;
	reached: boolean;
}

/** One occurrence of a path, before the merge. */
interface Occurrence {
	readonly path: string;
	readonly detected: IdAccessDetection | null;
	readonly declared: ReadonlyArray<string>;
}

// every node a leaf's classification reads: its layers, and each step of a pipe among them
const classify = (
	layers: ReadonlyArray<SchemaNode>,
	key: string | null
): IdAccessDetection | null => {
	const nodes: Array<SchemaNode> = [];
	for (const layer of layers) {
		nodes.push(layer);
		if (layer.kind === 'pipe') for (const step of layer.def.slice(1)) nodes.push(step);
	}
	if (nodes.some((n) => n.kind === 'uuid')) return 'uuid';
	const sources = nodes.flatMap((n) => (n.kind === 'regex' ? [n.def.source] : []));
	if (sources.some((s) => s.includes(HASH_SOURCE))) return 'hash';
	if (sources.some((s) => s.startsWith(TOKEN_SOURCE_PREFIX))) return 'token';
	const innermost = layers.at(-1);
	if (innermost?.kind === 'string' && key !== null && ID_NAME_REGEX.test(key)) return 'name';
	return null;
};

const DETECTED_RANK: Record<IdAccessDetection, number> = { uuid: 0, hash: 1, token: 2, name: 3 };

/**
 * Every id field of an action's input schema, one record per path, sorted by
 * path in byte order.
 *
 * The walk descends object entries (resetting the declarations in scope),
 * array items (`[]`), record and `object_with_rest` values (`{}`), every
 * option of a union or tagged union (no discriminant in the path), and every
 * wrapper; a `pipe` is walked through its first schema with every step read.
 * `unknown` and every other kind is a leaf. A top-level `acting` is skipped
 * (`ACTING_ID_ACCESS`).
 *
 * A leaf is an id when one of its layers or pipe steps is a `uuid`, a `regex`
 * for a 64-hex-digit hash or an API token id, or, failing those, when it is a
 * `string` under an entry named `id`, `ids`, `*_id` or `*_ids`. Each
 * `id_access` declaration between the leaf and its entry applies to it; one
 * reaching no id leaf is recorded at its own path with `detected: null`.
 *
 * @param input - an action's input schema
 * @returns the id fields, merged per path
 */
export const find_id_access_fields = (input: AnySchema): Array<IdAccessField> => {
	const occurrences: Array<Occurrence> = [];
	// the `lazy` schemas being walked, so a recursive schema ends
	const lazy_stack: Set<SchemaNode> = new Set();

	const walk = (
		node: SchemaNode,
		path: string,
		key: string | null,
		inherited: ReadonlyArray<Declaration>,
		layers: ReadonlyArray<SchemaNode>
	): void => {
		let declarations = inherited;
		const own: Array<Declaration> = [];
		const declare = (n: SchemaNode): void => {
			const access = get_meta(n)?.id_access;
			if (access !== undefined) own.push({ token: id_access_token(access), path, reached: false });
		};
		declare(node);
		if (node.kind === 'pipe') for (const step of node.def.slice(1)) declare(step);
		if (own.length > 0) declarations = [...inherited, ...own];

		const entries = (object_entries: Readonly<Record<string, SchemaNode>>): void => {
			for (const k in object_entries) {
				if (path === '' && k === ACTING_KEY) continue;
				walk(object_entries[k]!, join_path(path, k), k, [], []);
			}
		};

		switch (node.kind) {
			case 'object':
			case 'loose_object':
			case 'strip_object':
				entries(node.def);
				break;
			case 'object_with_rest':
				entries(node.def.entries);
				walk(node.def.rest, `${path}{}`, key, [], []);
				break;
			case 'array':
				walk(node.def, `${path}[]`, key, declarations, []);
				break;
			case 'record':
				walk(node.def, `${path}{}`, key, declarations, []);
				break;
			case 'keyed_record':
				walk(node.def.value, `${path}{}`, key, declarations, []);
				break;
			case 'union':
				for (const option of node.def) walk(option, path, key, declarations, layers);
				break;
			case 'tagged_union':
				for (const option of node.def.options) walk(option, path, key, declarations, layers);
				break;
			case 'optional':
			case 'nullable':
			case 'with_default':
			case 'with_default_fn':
				walk(node.def.schema, path, key, declarations, [...layers, node]);
				break;
			case 'pipe':
				walk(node.def[0]!, path, key, declarations, [...layers, node]);
				break;
			case 'lazy':
				if (lazy_stack.has(node)) break;
				lazy_stack.add(node);
				walk(node.def(), path, key, declarations, [...layers, node]);
				lazy_stack.delete(node);
				break;
			default: {
				const detected = classify([...layers, node], key);
				if (detected === null) break;
				for (const d of declarations) d.reached = true;
				occurrences.push({ path, detected, declared: declarations.map((d) => d.token) });
			}
		}

		for (const d of own) {
			if (!d.reached) occurrences.push({ path: d.path, detected: null, declared: [d.token] });
		}
	};

	walk(input as SchemaNode, '', null, [], []);

	const by_path: Map<string, IdAccessField> = new Map();
	for (const o of occurrences) {
		let field = by_path.get(o.path);
		if (field === undefined) {
			field = { path: o.path, detected: null, declared: [], undeclared_occurrence: false };
			by_path.set(o.path, field);
		}
		if (
			o.detected !== null &&
			(field.detected === null || DETECTED_RANK[o.detected] < DETECTED_RANK[field.detected])
		) {
			field.detected = o.detected;
		}
		if (o.declared.length === 0) field.undeclared_occurrence = true;
		for (const token of o.declared) if (!field.declared.includes(token)) field.declared.push(token);
	}
	const fields = [...by_path.values()];
	for (const field of fields) field.declared.sort(compare_strings);
	return fields.sort((a, b) => compare_strings(a.path, b.path));
};

/**
 * Whether an id field declares one kind on every occurrence — what the
 * manifest column holds and the census counts as declared.
 */
export const id_access_field_is_declared = (field: IdAccessField): boolean =>
	field.detected !== null && field.declared.length === 1 && !field.undeclared_occurrence;

/**
 * The action manifest's `id_access` column for an input schema: every id
 * field declaring one kind, path → token, keys in byte order; `{}` for a void
 * input or one declaring none. An undeclared or conflicting path and a
 * declaration on a non-id field are left out — the census reports them.
 *
 * @param input - an action's input schema
 */
export const id_access_column = (input: AnySchema): Record<string, string> => {
	const column: Record<string, string> = {};
	for (const field of find_id_access_fields(input)) {
		if (id_access_field_is_declared(field)) column[field.path] = field.declared[0]!;
	}
	return column;
};
