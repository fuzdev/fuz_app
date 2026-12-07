import '../assert_dev_env.ts';

/**
 * The rate census — every side-effecting or anonymously callable RPC method a backend mounts
 * declares a rate class, or is named in an exemption table with its reason.
 *
 * Runs over an `ActionManifest`: the live one a spawned backend dumps
 * (`describe_spine_cross_suites` captures it over `_testing_action_manifest`
 * and passes its `rate_limit_exemptions`), or one built in-process from a
 * registry (fuz_app's own unit test over the full spine mount, against
 * `SPINE_RATE_LIMIT_EXEMPTIONS`). The Rust spine runs the same rule over its
 * manifest, with an identical spine table.
 *
 * The rule, per manifest entry:
 *
 * - a method that is `side_effects: true`, or callable without an account
 *   (`account` not `'required'` — `'optional'` is anonymously callable too),
 *   needs a `rate_limit` class or an exemption;
 * - a `_testing_*` method is out of scope — the backdoors mount only in test
 *   binaries;
 * - an exemption needs a non-empty reason, and one that names no mounted method
 *   or a method that needs none is stale.
 *
 * A consumer passes only its own exemptions; the spine's
 * (`SPINE_RATE_LIMIT_EXEMPTIONS`) are inherited. An inherited entry is stale
 * only when its method is mounted and needs no exemption — a consumer may
 * leave a spine method unmounted — and a consumer entry repeating one is
 * refused, so each exemption has one owner.
 *
 * @module
 */

import { env_value_is_blank } from '../../env/env_schemas.ts';
import type { ActionManifest, ActionManifestEntry } from './action_manifest.ts';

/**
 * The spine's own rate-limit exemptions: method → why it carries no class.
 * Empty — every side-effecting or anonymously callable spine method carries one. The Rust
 * spine keeps an identical table.
 */
export const SPINE_RATE_LIMIT_EXEMPTIONS: Readonly<Record<string, string>> = {};

/** The method-name prefix of the testing backdoors, which the census skips. */
export const RATE_LIMIT_CENSUS_SKIPPED_PREFIX = '_testing_';

/** Options for `check_rate_limit_census`. */
export interface RateLimitCensusOptions {
	/** The backend's own exemptions, method → non-empty reason; `{}` declares none. */
	readonly exemptions: Readonly<Record<string, string>>;
	/**
	 * Exemptions the backend inherits, held loosely: an entry whose method isn't
	 * mounted is not stale. Default `SPINE_RATE_LIMIT_EXEMPTIONS`.
	 */
	readonly inherited_exemptions?: Readonly<Record<string, string>>;
}

/**
 * Whether a manifest entry needs a rate class: it writes, or it is callable
 * without an account (`account` `'none'` or `'optional'`).
 *
 * @param entry - the method's manifest entry
 */
export const rate_limit_census_requires_class = (entry: ActionManifestEntry): boolean =>
	!entry.method.startsWith(RATE_LIMIT_CENSUS_SKIPPED_PREFIX) &&
	(entry.side_effects || entry.account !== 'required');

/**
 * Whether an exemption or skip gives a reason: a string that isn't blank by
 * the Rust twin's rule (`env_value_is_blank`), the rule every census here
 * holds its tables to, as `fuz_testing::rate_limit_census::has_reason` does.
 *
 * @param reason - the table entry's reason
 */
export const has_reason = (reason: unknown): boolean =>
	typeof reason === 'string' && !env_value_is_blank(reason);

/**
 * The census's pure half — one line per offender, every offender listed.
 *
 * @param manifest - the backend's action manifest
 * @param options - its exemptions
 * @returns one line per problem, `[]` when the census passes
 */
export const check_rate_limit_census = (
	manifest: ActionManifest,
	options: RateLimitCensusOptions
): Array<string> => {
	const { exemptions, inherited_exemptions = SPINE_RATE_LIMIT_EXEMPTIONS } = options;
	const entries: Map<string, ActionManifestEntry> = new Map(
		manifest.methods.map((entry) => [entry.method, entry])
	);
	const problems: Array<string> = [];
	for (const [method, reason] of Object.entries(exemptions)) {
		if (!has_reason(reason)) problems.push(`exemption without a reason: ${method}`);
		if (Object.hasOwn(inherited_exemptions, method)) {
			problems.push(
				`exemption already inherited: ${method} — the spine's table exempts it, pass only your own`
			);
		}
	}
	for (const [method, reason] of Object.entries(inherited_exemptions)) {
		if (!has_reason(reason)) problems.push(`inherited exemption without a reason: ${method}`);
	}
	for (const entry of manifest.methods) {
		if (!rate_limit_census_requires_class(entry) || entry.rate_limit !== null) continue;
		if (
			Object.hasOwn(exemptions, entry.method) ||
			Object.hasOwn(inherited_exemptions, entry.method)
		)
			continue;
		problems.push(
			`no rate class: ${entry.method} (${
				entry.side_effects ? 'side_effects' : `account: ${entry.account}`
			}) — declare a rate_limit or an exemption with its reason`
		);
	}
	const stale = (method: string, inherited: boolean): void => {
		const entry = entries.get(method);
		if (entry === undefined) {
			if (!inherited) problems.push(`stale exemption: ${method} — no such method is mounted`);
		} else if (!rate_limit_census_requires_class(entry)) {
			problems.push(
				`stale exemption: ${method} — neither side-effecting nor callable without an account`
			);
		} else if (entry.rate_limit !== null) {
			problems.push(`stale exemption: ${method} — it declares rate_limit '${entry.rate_limit}'`);
		}
	};
	for (const method of Object.keys(exemptions)) stale(method, false);
	for (const method of Object.keys(inherited_exemptions)) {
		if (!Object.hasOwn(exemptions, method)) stale(method, true);
	}
	return problems;
};

/**
 * Throw listing every offender of the rate census — see the module doc.
 *
 * @param manifest - the backend's action manifest
 * @param options - its exemptions
 * @throws Error - naming every unclassed method and every stale or reasonless exemption
 */
export const assert_rate_limit_census = (
	manifest: ActionManifest,
	options: RateLimitCensusOptions
): void => {
	const problems = check_rate_limit_census(manifest, options);
	if (problems.length > 0) {
		throw new Error(`rate limit census failed:\n  ${problems.join('\n  ')}`);
	}
};
