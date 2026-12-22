import '../assert_dev_env.ts';

/**
 * Cross-impl action-manifest parity — structural diff + assertion over two
 * `ActionManifest`s captured via the `_testing_action_manifest` RPC action.
 *
 * The action-surface twin of `schema_parity.ts`: two live impls (the TS
 * fuz_app spine and the Rust `testing_spine_stub`) are each other's parity
 * reference. After both bootstrap, dump each one's live RPC method set, diff,
 * fail loudly on drift. The diff entries name the specific divergence (a
 * method only one impl mounts, a per-method input-shape, auth-axis,
 * side-effect, rate-limit-class, or id-access mismatch) so the error message
 * points at the source.
 *
 * ```ts
 * const manifest_a = await capture_action_manifest(ts_handle);
 * const manifest_b = await capture_action_manifest(rust_handle);
 * assert_action_manifests_equal(manifest_a, manifest_b, {a: 'ts', b: 'rust'});
 * ```
 *
 * Non-coverage: the manifest captures `{method, input, side_effects, account,
 * actor, roles, credential_types, rate_limit, id_access}` — the wire-relevant
 * auth shape, whether the method takes params at all, and the id access each
 * input field declares (a declaration, not the handler's behavior). It does
 * **not** capture the input/output schemas themselves (the declared-surface wire shape is gated by
 * `rpc_round_trip`) nor the protocol actions `heartbeat` / `cancel` (excluded
 * by construction — see `action_manifest.ts`).
 *
 * @module
 */

import type { RateLimitKey } from '../../rate_limiter.ts';
import type { ActionSpecUnion } from '../../actions/action_spec.ts';
import { TESTING_METHOD_PREFIX } from '../surface_invariants.ts';
import {
	build_frontend_action_manifest,
	type ActionManifest,
	type ActionManifestEntry
} from './action_manifest.ts';
import { capture_action_manifest, type ReconstructedBootstrappedBackendHandle } from './setup.ts';

/** The auth axes compared as scalars (`'none' | 'optional' | 'required'`). */
const AUTH_SCALAR_FIELDS = ['account', 'actor'] as const satisfies ReadonlyArray<
	keyof ActionManifestEntry
>;
/** The auth axes compared as sorted string lists. */
const AUTH_LIST_FIELDS = ['roles', 'credential_types'] as const satisfies ReadonlyArray<
	keyof ActionManifestEntry
>;

/** Structured drift entry. `where` is the named source impl ('a' or 'b'). */
export type ActionManifestDiff =
	| { readonly kind: 'method_only_in'; readonly where: 'a' | 'b'; readonly method: string }
	| {
			readonly kind: 'input_differs';
			readonly method: string;
			readonly a: ActionManifestEntry['input'];
			readonly b: ActionManifestEntry['input'];
	  }
	| {
			readonly kind: 'side_effects_differ';
			readonly method: string;
			readonly a: boolean;
			readonly b: boolean;
	  }
	| {
			readonly kind: 'rate_limit_differs';
			readonly method: string;
			readonly a: RateLimitKey | null;
			readonly b: RateLimitKey | null;
	  }
	| {
			readonly kind: 'id_access_differs';
			readonly method: string;
			readonly a: Readonly<Record<string, string>>;
			readonly b: Readonly<Record<string, string>>;
	  }
	| {
			readonly kind: 'auth_field_differs';
			readonly method: string;
			readonly field: 'account' | 'actor' | 'roles' | 'credential_types';
			readonly a: unknown;
			readonly b: unknown;
	  };

/** Positional string-list equality (entries are pre-sorted by `build_action_manifest`). */
const string_lists_equal = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
	a.length === b.length && a.every((v, i) => v === b[i]);

/** Whether two id-access columns hold the same keys with the same tokens. */
const id_access_columns_equal = (
	a: Readonly<Record<string, string>>,
	b: Readonly<Record<string, string>>
): boolean => {
	const a_keys = Object.keys(a);
	return (
		a_keys.length === Object.keys(b).length &&
		a_keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
	);
};

/** An id-access column as JSON with its keys sorted, so the rendering doesn't depend on key order. */
const id_access_json = (column: Readonly<Record<string, string>>): string =>
	JSON.stringify(
		Object.fromEntries(Object.entries(column).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
	);

/**
 * Structural diff between two manifests — empty array means parity holds.
 *
 * Order is deterministic: methods in sorted order, with each method's
 * input-shape, side-effect, rate-limit, id-access, and auth-field sub-diffs
 * grouped together.
 */
export const diff_action_manifests = (
	a: ActionManifest,
	b: ActionManifest
): Array<ActionManifestDiff> => {
	const diffs: Array<ActionManifestDiff> = [];
	const a_by = new Map(a.methods.map((m) => [m.method, m]));
	const b_by = new Map(b.methods.map((m) => [m.method, m]));
	const all_methods = new Set([...a_by.keys(), ...b_by.keys()]);
	for (const method of [...all_methods].sort()) {
		const ea = a_by.get(method);
		const eb = b_by.get(method);
		if (!ea) {
			diffs.push({ kind: 'method_only_in', where: 'b', method });
			continue;
		}
		if (!eb) {
			diffs.push({ kind: 'method_only_in', where: 'a', method });
			continue;
		}
		if (ea.input !== eb.input) {
			diffs.push({ kind: 'input_differs', method, a: ea.input, b: eb.input });
		}
		if (ea.side_effects !== eb.side_effects) {
			diffs.push({ kind: 'side_effects_differ', method, a: ea.side_effects, b: eb.side_effects });
		}
		if (ea.rate_limit !== eb.rate_limit) {
			diffs.push({ kind: 'rate_limit_differs', method, a: ea.rate_limit, b: eb.rate_limit });
		}
		if (!id_access_columns_equal(ea.id_access, eb.id_access)) {
			diffs.push({ kind: 'id_access_differs', method, a: ea.id_access, b: eb.id_access });
		}
		for (const field of AUTH_SCALAR_FIELDS) {
			if (ea[field] !== eb[field]) {
				diffs.push({ kind: 'auth_field_differs', method, field, a: ea[field], b: eb[field] });
			}
		}
		for (const field of AUTH_LIST_FIELDS) {
			if (!string_lists_equal(ea[field], eb[field])) {
				diffs.push({ kind: 'auth_field_differs', method, field, a: ea[field], b: eb[field] });
			}
		}
	}
	return diffs;
};

/** Labels used in formatted output — defaults to `'a'` and `'b'`. */
export interface ActionManifestDiffLabels {
	readonly a?: string;
	readonly b?: string;
}

/**
 * Render a diff list as a human-readable multi-line string. Empty diffs
 * produce an empty string.
 */
export const format_action_manifest_diffs = (
	diffs: ReadonlyArray<ActionManifestDiff>,
	labels: ActionManifestDiffLabels = {}
): string => {
	if (diffs.length === 0) return '';
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	const where_label = (where: 'a' | 'b'): string => (where === 'a' ? label_a : label_b);

	const lines: Array<string> = [];
	for (const d of diffs) {
		switch (d.kind) {
			case 'method_only_in':
				lines.push(`  method ${d.method} only in ${where_label(d.where)}`);
				break;
			case 'input_differs':
				lines.push(`  ${d.method} input differs: ${label_a}=${d.a}, ${label_b}=${d.b}`);
				break;
			case 'side_effects_differ':
				lines.push(`  ${d.method} side_effects differs: ${label_a}=${d.a}, ${label_b}=${d.b}`);
				break;
			case 'rate_limit_differs':
				lines.push(
					`  ${d.method} rate_limit differs: ${label_a}=${JSON.stringify(d.a)}, ${
						label_b
					}=${JSON.stringify(d.b)}`
				);
				break;
			case 'id_access_differs':
				lines.push(
					`  ${d.method} id_access differs: ${label_a}=${id_access_json(d.a)}, ${
						label_b
					}=${id_access_json(d.b)}`
				);
				break;
			case 'auth_field_differs':
				lines.push(
					`  ${d.method} auth.${d.field} differs: ${label_a}=${JSON.stringify(d.a)}, ${
						label_b
					}=${JSON.stringify(d.b)}`
				);
				break;
			default:
				// Compile-time exhaustiveness — a new variant without a case here
				// makes `d` non-never and fails type-check.
				d satisfies never;
				break;
		}
	}
	return lines.join('\n');
};

/**
 * Throw if the two manifests disagree, or if either is empty, since two empty
 * ones agree about nothing. The error message names the impls (via `labels`)
 * and lists every diff.
 */
export const assert_action_manifests_equal = (
	a: ActionManifest,
	b: ActionManifest,
	labels: ActionManifestDiffLabels = {}
): void => {
	const label_a = labels.a ?? 'a';
	const label_b = labels.b ?? 'b';
	for (const [label, manifest] of [
		[label_a, a],
		[label_b, b]
	] as const) {
		if (manifest.methods.length === 0) {
			throw new Error(`Action-manifest parity failed: ${label}'s manifest lists no method`);
		}
	}
	const diffs = diff_action_manifests(a, b);
	if (diffs.length === 0) return;
	throw new Error(
		`Action-manifest parity failed: ${diffs.length} diff(s) between ${label_a} and ${
			label_b
		}\n${format_action_manifest_diffs(diffs, labels)}`
	);
};

/** Options for `assert_frontend_specs_registered`. */
export interface FrontendSpecsRegisteredOptions {
	/**
	 * The methods the server serves on its WebSocket only, which the declared
	 * side marks `transport: 'ws'`; the spine's room and presence verbs
	 * (`SPINE_WS_ONLY_METHODS`) by default.
	 */
	readonly ws_only_methods?: ReadonlyArray<string>;
	/** The declared side's name in a failure; `'the frontend specs'` by default. */
	readonly label?: string;
}

/**
 * Assert the requests in `specs` are exactly what the backend registers: each
 * method's input shape, auth axes, role and credential gates, `side_effects`,
 * rate-limit class, id access, and transport. The protocol actions
 * (`build_frontend_action_manifest`) and the `_testing_*` actions are out of
 * both sides: test seams, not a frontend's surface.
 *
 * A consumer's cross suite calls it with the specs its frontend registers, so
 * a spec added, dropped, or changed on one side alone fails; the backend's
 * side is its `_testing_action_manifest`, mounted last over the assembled
 * list.
 *
 * @param handle - the backend under test
 * @param specs - the specs a frontend registers
 * @param options - the WebSocket-only methods and the declared side's label
 */
export const assert_frontend_specs_registered = async (
	handle: ReconstructedBootstrappedBackendHandle,
	specs: ReadonlyArray<ActionSpecUnion>,
	options: FrontendSpecsRegisteredOptions = {}
): Promise<void> => {
	const declared = build_frontend_action_manifest(specs, options.ws_only_methods);
	const registered = await capture_action_manifest(handle);
	assert_action_manifests_equal(
		{
			methods: declared.methods.filter((entry) => !entry.method.startsWith(TESTING_METHOD_PREFIX))
		},
		{
			methods: registered.methods.filter((entry) => !entry.method.startsWith(TESTING_METHOD_PREFIX))
		},
		{ a: options.label ?? 'the frontend specs', b: handle.config.name }
	);
};
