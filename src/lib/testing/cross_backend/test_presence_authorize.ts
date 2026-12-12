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
 * - `gate:<name>:<rest>` — park on the gate `<name>` (non-empty, no `:`)
 *   until a test releases it (`TestingGate`, `_testing_presence_gate`), then
 *   decide `<rest>` by the rules above; a `gate:` id with an empty name or no
 *   `:` after it is denied without parking, and a `<rest>` gated again is
 *   denied. A batch parks on each distinct gate its sets name, in the order
 *   they first appear, then decides every set;
 * - anything else — denied (absent from the answer).
 *
 * A test policy, not a model: it reads nothing. The gate parks inside the
 * reserve window, so an eviction, a withdrawal, or a close landing while a
 * batch is parked reaches it in flight. A cross-language test contract.
 *
 * @module
 */

import type {
	PresenceAccess,
	PresenceAuthorize,
	PresenceVerdict
} from '../../actions/presence_actions.ts';
import { split_testing_gate_key, type TestingGate } from './testing_gate.ts';

/**
 * The verdict for `set_id`, as the module doc lists. Twin of the Rust
 * `TestPresenceAuthorize::verdict`.
 *
 * @param set_id - the set the request names
 * @param access - watch or hold
 * @returns the verdict
 */
export const test_presence_verdict = (set_id: string, access: PresenceAccess): PresenceVerdict => {
	const key = split_testing_gate_key(set_id)?.rest ?? set_id;
	const colon = key.indexOf(':');
	if (colon === -1) return { allow: false };
	const kind = key.slice(0, colon);
	const rest = key.slice(colon + 1);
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

/**
 * The gates a batch parks on: each distinct gate its sets name, in the order
 * they first appear. Twin of the Rust `TestPresenceAuthorize::gates`.
 *
 * @param set_ids - the batch's sets
 * @returns the gates' names
 */
export const test_presence_gates = (set_ids: ReadonlyArray<string>): Array<string> => {
	const names: Array<string> = [];
	for (const set_id of set_ids) {
		const name = split_testing_gate_key(set_id)?.name;
		if (name !== undefined && !names.includes(name)) names.push(name);
	}
	return names;
};

/**
 * The test policy (module doc), parking a gated batch on `gate`. Twin of the
 * Rust `TestPresenceAuthorize`.
 *
 * @param gate - the gate the presence backdoor (`_testing_presence_gate`) drives
 * @returns the authorizer
 */
export const create_test_presence_authorize = (gate: TestingGate): PresenceAuthorize => ({
	authorize: async (input) => {
		for (const name of test_presence_gates(input.set_ids)) await gate.park(name);
		return input.set_ids.map((set_id) => test_presence_verdict(set_id, input.access));
	}
});
