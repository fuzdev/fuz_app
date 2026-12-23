import '../assert_dev_env.ts';

/**
 * Reconcile a backend's **live-mounted** RPC method set against a tagged
 * coverage manifest, so a method can't reach the live mount without a row
 * saying how it is covered.
 *
 * The spec-derived suites (`describe_rpc_round_trip_tests` /
 * `describe_rpc_attack_surface_tests`) enumerate the **declared** surface, so a
 * method added there is tested without naming it. A live endpoint also mounts
 * methods kept off that surface (stateful cell verbs, opt-in resolvers,
 * `_testing_*` backdoors), which those suites don't reach.
 *
 * `assert_no_testing_methods` (`testing/surface_invariants.ts`) guards the
 * reverse: a backdoor on the declared surface.
 *
 * @module
 */

import { assert } from 'vitest';

import type { BackendCapabilities } from './capabilities.ts';

/** How a live-mounted RPC method earns its cross-backend coverage. */
export type MethodCoverageTier =
	/**
	 * On the declared surface, so the spec-derived round-trip and attack-surface
	 * suites enumerate it.
	 */
	| 'declared' /**
	 * Live-mounted but deliberately off the declared surface (stateful or
	 * opt-in), where the spec-derived suites don't reach it.
	 */
	| 'off_surface' /**
	 * A `_testing_*` daemon-token backdoor — live-mounted on the test binary,
	 * never on the declared surface.
	 */
	| 'backdoor';

/** One row of the live-RPC-method coverage manifest. */
export interface MethodCoverageEntry {
	/** The RPC method name (`action.spec.method`). */
	readonly method: string;
	readonly tier: MethodCoverageTier;
	/**
	 * The `BackendCapabilities` flag gating this method's cross suite; omitted
	 * when none does. For the reader: `assert_rpc_method_coverage` doesn't check
	 * it.
	 */
	readonly capability?: keyof BackendCapabilities;
	/**
	 * The cross-backend suite or test file that covers this method. An
	 * `off_surface` entry without one fails. That the name is a real suite isn't
	 * checked.
	 */
	readonly suite?: string;
	/** A note for the reader, printed nowhere. */
	readonly note?: string;
}

export interface RpcMethodCoverageInput {
	/** Every method the live RPC endpoint mounts (`action.spec.method`). */
	readonly live_methods: ReadonlyArray<string>;
	/** The declared surface's method names. */
	readonly declared_methods: ReadonlyArray<string>;
	readonly manifest: ReadonlyArray<MethodCoverageEntry>;
	/**
	 * What a backdoor method's name starts with.
	 *
	 * @default '_testing_'
	 */
	readonly testing_method_prefix?: string;
}

const sorted = (set: Iterable<string>): string => [...set].sort().join('\n  ');

/**
 * Assert the live RPC method set and the coverage manifest name the same
 * methods, each entry under its right tier.
 *
 * Fails on:
 *
 * - a method the manifest names twice
 * - a live method missing from the manifest
 * - a manifest entry whose method isn't live
 * - a declared method that isn't live
 * - an entry whose tier disagrees with the declared surface or the backdoor
 *   prefix, such as an `off_surface` method that is declared
 * - an `off_surface` entry with no `suite`
 *
 * @throws AssertionError on the first of these found, naming the methods
 */
export const assert_rpc_method_coverage = (input: RpcMethodCoverageInput): void => {
	const prefix = input.testing_method_prefix ?? '_testing_';
	const live = new Set(input.live_methods);
	const declared = new Set(input.declared_methods);

	const manifest_methods = new Set<string>();
	for (const entry of input.manifest) {
		assert.ok(
			!manifest_methods.has(entry.method),
			`method coverage: duplicate manifest entry for '${entry.method}'`
		);
		manifest_methods.add(entry.method);
	}

	const unclaimed = [...live].filter((m) => !manifest_methods.has(m));
	assert.ok(
		unclaimed.length === 0,
		`method coverage: ${unclaimed.length} live-mounted RPC method(s) absent from the coverage ` +
			`manifest — add a {method, tier, suite} entry for each (or stop mounting it):\n  ${sorted(
				unclaimed
			)}`
	);

	const stale = [...manifest_methods].filter((m) => !live.has(m));
	assert.ok(
		stale.length === 0,
		`method coverage: ${
			stale.length
		} manifest entr(y/ies) name a method the live mount no longer ` +
			`exposes — remove the stale row(s):\n  ${sorted(stale)}`
	);

	const declared_not_live = [...declared].filter((m) => !live.has(m));
	assert.ok(
		declared_not_live.length === 0,
		`method coverage: ${declared_not_live.length} declared-surface method(s) not present in the ` +
			`live mount — the full mount must be a superset of the declared surface:\n  ${sorted(
				declared_not_live
			)}`
	);

	for (const entry of input.manifest) {
		const is_backdoor = entry.method.startsWith(prefix);
		const is_declared = declared.has(entry.method);
		switch (entry.tier) {
			case 'declared':
				assert.ok(
					is_declared,
					`method coverage: '${entry.method}' is tagged 'declared' but is not on the declared ` +
						`surface (create_*_surface_spec) — retag it 'off_surface' or 'backdoor'`
				);
				assert.ok(
					!is_backdoor,
					`method coverage: '${entry.method}' is tagged 'declared' but starts with '${prefix}' ` +
						`(backdoors must never reach the declared surface) — retag it 'backdoor'`
				);
				break;
			case 'backdoor':
				assert.ok(
					is_backdoor,
					`method coverage: '${entry.method}' is tagged 'backdoor' but does not start with ` +
						`'${prefix}'`
				);
				assert.ok(
					!is_declared,
					`method coverage: '${entry.method}' is tagged 'backdoor' but appears on the declared ` +
						`surface — a '${prefix}*' action must be live-mounted only`
				);
				break;
			case 'off_surface':
				assert.ok(
					!is_declared,
					`method coverage: '${entry.method}' is tagged 'off_surface' but is on the declared ` +
						`surface — retag it 'declared' (the spec-derived suites already enumerate it)`
				);
				assert.ok(
					!is_backdoor,
					`method coverage: '${entry.method}' is tagged 'off_surface' but starts with '${
						prefix
					}' ` + `— retag it 'backdoor'`
				);
				assert.ok(
					!!entry.suite,
					`method coverage: off-surface method '${entry.method}' must name the cross-backend ` +
						`'suite' that covers it — it gets no auto-enumeration`
				);
				break;
		}
	}
};
