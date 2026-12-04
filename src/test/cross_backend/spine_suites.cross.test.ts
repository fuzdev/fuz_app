/**
 * Every shipped single-backend cross suite against fuz_app's own spine, in one
 * `describe_spine_cross_suites` call — under each single-backend project, so
 * against the TS spine binaries (Node, Bun) and the Rust
 * `testing_spine_stub`. The spines mount everything, so nothing is excluded,
 * and the two spines agree, so the one override holds `standard_auth`'s
 * error coverage to the exact set it leaves uncovered on these spines, so a
 * dropped record fails the run. `live_rpc_endpoints`
 * is the spine binary's whole mount, so `rpc_adversarial` also walks the
 * methods kept off the declared surface — the cell verbs, the actor
 * resolvers and the `_testing_*` backdoors.
 *
 * Each backend declares what it skips (`DECLARED_SKIPS`), so a skip no
 * backend owes fails the run.
 *
 * The options beside those are `create_spine_cross_suites_options`, shared
 * with the transcript differential: among them, the audit-reading suites hold
 * every row to a closed world (`reject_unknown_audit_metadata_keys`), so
 * neither spine can add an undeclared metadata key.
 *
 * Spine-specific extras stay in files of their own: the conformance runner
 * over fuz_app's case files (`conformance.cross.test.ts`,
 * `conformance_participation.cross.test.ts`), the notification suite again on
 * the role-gated endpoint (`role_grant_offer_notification_ws_gated.cross.test.ts`),
 * the reset-isolation pair, and the bootstrap-token probe.
 *
 * @module
 */

import { assert } from 'vitest';

import { inject_backend_handle } from '#lib/testing/cross_backend/provided_context.ts';
import {
	describe_spine_cross_suites,
	type SpineCrossSuitesOptions
} from '#lib/testing/cross_backend/spine_suites.ts';
import { DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES } from '#lib/testing/cross_backend/id_access_census.ts';

import { CROSS_PROJECT_RESOURCES } from './cross_backend_projects.ts';
import { create_spine_cross_suites_options } from './spine_cross_suites_options.ts';

const handle = inject_backend_handle();

/**
 * Each backend's gated skips, by backend name — keyed by name, not read off
 * the capabilities, so a capability flipped by mistake fails the run instead
 * of declaring its own skips.
 */
const DECLARED_SKIPS: Record<
	string,
	Pick<SpineCrossSuitesOptions, 'expected_skips' | 'expected_capability_skips'>
> = {
	[CROSS_PROJECT_RESOURCES.cross_backend_ts_node.node.name]: {
		expected_skips: {},
		expected_capability_skips: {}
	},
	[CROSS_PROJECT_RESOURCES.cross_backend_ts_bun.bun.name]: {
		expected_skips: {},
		expected_capability_skips: {
			ws_handshake_pipelining:
				'Bun.serve answers 400 to an upgrade carrying frames in its TCP write when the handler ' +
				"upgrades after yielding to the event loop, as the spine's does behind its auth reads"
		}
	},
	[CROSS_PROJECT_RESOURCES.cross_backend_rust_spine_stub.stub.name]: {
		expected_skips: {},
		expected_capability_skips: {}
	}
};

const declared_skips = DECLARED_SKIPS[handle.config.name];
if (declared_skips === undefined) {
	throw new Error(
		`spine_suites.cross.test.ts: no declared skips for backend '${handle.config.name}'`
	);
}

/**
 * The counted routes' declared errors `standard_auth`'s integration suite
 * drives on no spine: the body 400s, the limiters' 429s (limiters are off in
 * these binaries) and the credential-type 403s. The middleware gates' refusals
 * are the `standard` suite's gate probes', out of this count.
 */
const SPINE_UNCOVERED_ERRORS: Array<string> = [
	'POST /api/account/login 400 invalid_request_body',
	'POST /api/account/login 400 invalid_json_body',
	'POST /api/account/login 429 rate_limit_exceeded',
	'POST /api/account/logout 403 credential_type_required',
	'POST /api/account/password 400 invalid_request_body',
	'POST /api/account/password 400 invalid_json_body',
	'POST /api/account/password 403 credential_type_required',
	'POST /api/account/password 429 rate_limit_exceeded',
	'POST /api/account/signup 400 invalid_request_body',
	'POST /api/account/signup 400 invalid_json_body',
	'POST /api/account/signup 429 rate_limit_exceeded'
];

describe_spine_cross_suites(handle, {
	...create_spine_cross_suites_options(),
	...declared_skips,
	// the spine's own exemptions are inherited (`SPINE_RATE_LIMIT_EXEMPTIONS`)
	rate_limit_exemptions: {},
	// the spine's own id-access exemptions are inherited (`SPINE_ID_ACCESS_EXEMPTIONS`)
	id_access_exemptions: {},
	// the RPC mounts' only `delegated` fields are the offer predicate's; the
	// room verbs, WS-only, are on neither RPC mount
	id_access_overrides: DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES,
	// the spine's own seeders are inherited (`SPINE_ID_SEEDERS`); the room
	// verbs' `own:connection` fields are WS-only, on neither RPC mount
	id_seeders: {},
	id_seeding_skips: {},
	// exactly what `standard_auth` leaves uncovered on every spine, so a
	// dropped record or one covered code swapped for another fails; a code the
	// suite comes to cover leaves this list, and a newly declared one is driven
	overrides: {
		standard_auth: {
			check_uncovered_errors: (uncovered) => {
				assert.deepStrictEqual(
					uncovered.map(({ method, path, status, code }) => `${method} ${path} ${status} ${code}`),
					SPINE_UNCOVERED_ERRORS
				);
			}
		}
	}
});
