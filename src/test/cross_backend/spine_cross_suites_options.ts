/**
 * The options fuz_app's own spine runs the shipped cross suites with — the
 * declared surface, the whole live mount, the success fixtures, and every
 * audit row held to a closed world (`reject_unknown_audit_metadata_keys`).
 * Shared by `spine_suites.cross.test.ts` (`describe_spine_cross_suites`) and
 * the transcript differential (`register_spine_suites`), so the two run the
 * suites alike.
 *
 * Also the spine's reference id-access overrides, which the in-process
 * id-access census reads.
 *
 * @module
 */

import { SESSION_COOKIE_NAME } from '#lib/auth/session_cookie.ts';
import { create_spine_live_rpc_endpoints } from '#lib/testing/cross_backend/full_spine_mount.ts';
import { create_spine_rpc_success_fixtures } from '#lib/testing/cross_backend/rpc_success_fixtures.ts';
import {
	create_spine_surface_spec,
	spine_rpc_endpoints,
	spine_roles
} from '#lib/testing/cross_backend/default_spine_surface.ts';
import type { SpineSuiteRegistrationOptions } from '#lib/testing/cross_backend/spine_suites.ts';
import { DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES } from '#lib/testing/cross_backend/id_access_census.ts';
import type { IdAccessOverride } from '#lib/id_access.ts';

/** The reason the reference spines' room fields restate as `public`. */
const TEST_ROOM_AUTHORIZE_REASON =
	"create_test_room_authorize: the room id's prefix picks the rule, and open: rooms admit any actor; " +
	'this is the test policy, and a production authorizer restates its own kind';

/**
 * The id-access overrides of the reference spines' mount: the default offer
 * predicate, and the test room policy (`create_test_room_authorize`) for the
 * `delegated` room fields.
 */
export const SPINE_REFERENCE_ID_ACCESS_OVERRIDES: Readonly<Record<string, IdAccessOverride>> = {
	...DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES,
	'room_join.room_id': { access: { kind: 'public' }, reason: TEST_ROOM_AUTHORIZE_REASON },
	'room_watch.room_id': { access: { kind: 'public' }, reason: TEST_ROOM_AUTHORIZE_REASON }
};

/**
 * Build the spine's suite options, fresh per call.
 *
 * @returns the options every spine runner shares, no excludes, overrides or declared skips
 */
export const create_spine_cross_suites_options = (): SpineSuiteRegistrationOptions => ({
	surface_source: create_spine_surface_spec(),
	session_cookie_name: SESSION_COOKIE_NAME,
	rpc_endpoints: spine_rpc_endpoints,
	live_rpc_endpoints: create_spine_live_rpc_endpoints(),
	roles: spine_roles,
	rpc_success_fixtures: create_spine_rpc_success_fixtures(),
	setup: { reject_unknown_audit_metadata_keys: true }
});
