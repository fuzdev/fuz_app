import '../assert_dev_env.ts';

/**
 * Test `PresenceAuthorize` policy mounted on **both** reference spines — the
 * TS spine binary's full mount (`full_spine_mount.ts`) and the Rust
 * `testing_spine_stub` — so the `presence_ws` cross suite drives the presence
 * verbs with one rule set on both. The twin of the Rust
 * `TestPresenceAuthorize`, rule for rule.
 *
 * Each set id's prefix decides, so a case picks its rule by naming its set:
 *
 * - `open:<rest>` — watch and hold, no scope, the registry's cap;
 * - `scoped:<scope>:<rest>` — watch and hold under the scope `<scope>`
 *   (non-empty);
 * - `pair:<rest>` — watch and hold, at most two actors present;
 * - `zero:<rest>` — watch and hold, a cap of 0, so a hold makes no one new
 *   present;
 * - `watch:<rest>` — watch only; a hold is denied;
 * - anything else — denied (absent from the answer).
 *
 * A test policy, not a model: it reads nothing. A cross-language test
 * contract.
 *
 * @module
 */

import type {
	PresenceAccess,
	PresenceAuthorize,
	PresenceVerdict
} from '../../actions/presence_actions.ts';

/**
 * The verdict for `set_id`, as the module doc lists. Twin of the Rust
 * `TestPresenceAuthorize::verdict`.
 *
 * @param set_id - the set the request names
 * @param access - watch or hold
 * @returns the verdict
 */
export const test_presence_verdict = (set_id: string, access: PresenceAccess): PresenceVerdict => {
	const colon = set_id.indexOf(':');
	if (colon === -1) return { allow: false };
	const kind = set_id.slice(0, colon);
	const rest = set_id.slice(colon + 1);
	switch (kind) {
		case 'open':
			return { allow: true };
		case 'scoped': {
			const scope_end = rest.indexOf(':');
			if (scope_end <= 0) return { allow: false };
			return { allow: true, scope: rest.slice(0, scope_end) };
		}
		case 'pair':
			return { allow: true, max_present: 2 };
		case 'zero':
			return { allow: true, max_present: 0 };
		case 'watch':
			return access === 'watch' ? { allow: true } : { allow: false };
		default:
			return { allow: false };
	}
};

/** The test policy (module doc). */
export const test_presence_authorize: PresenceAuthorize = {
	authorize: (input) => input.set_ids.map((set_id) => test_presence_verdict(set_id, input.access))
};
