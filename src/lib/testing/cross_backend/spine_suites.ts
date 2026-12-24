import '../assert_dev_env.ts';

/**
 * Every shipped single-backend cross suite a backend's capabilities admit, run by one call:
 * `describe_spine_cross_suites`. A consumer that wires a file per suite misses each suite
 * added here, and one that makes this call gets it.
 *
 * The call derives each suite's options from the handle: the paths, cookie name and
 * capabilities from `handle.config` (`to_cross_suite_options`), the daemon token, and a
 * `setup_test` with the seeding that suite needs. What the handle doesn't carry is an
 * option, such as the declared surface. `SpineCrossSuitesOptions.overrides` replaces a
 * derived option.
 *
 * **Every skip is stated.** A suite skips the cases its backend can't run, and closing
 * tests fail on a gated skip nothing states and on an entry that covers no skip:
 *
 * - `exclude` leaves out a whole suite, and `exclude_cases` single tests, each with a reason
 * - `expected_capability_skips` states the skips a missing capability causes, by flag
 *   (`ConsumerGatingCapability`)
 * - `expected_skips` names the other gated skips by path, such as a suite whose every case
 *   drives a backdoor the backend doesn't declare
 * - a suite states the skip itself when its cause is something the backend already passed:
 *   a resolver suite whose method isn't mounted (`SURFACE_GATED_SPINE_SUITES`), or a
 *   conferral role that can't run the case (`SpineSuiteRoles.conferral`)
 *
 * **Backdoors.** `capabilities.testing_backdoors` must declare
 * `SPINE_SUITES_REQUIRED_BACKDOORS`, `_testing_db_invariants` unless
 * `setup.exclude_db_invariants` turns that check off with `all`, and the ones that
 * `fact_serving`, `rooms` and `presence` need when the backend declares those. The call
 * throws naming what is missing.
 *
 * Suites are registered without a wrapping `describe`, so a test has the same name as when
 * its suite is called on its own. The suites in `STANDALONE_CROSS_SUITES` aren't in the
 * call, and each keeps its own entry point.
 *
 * @module
 */

import {
	beforeAll,
	beforeEach,
	describe,
	test,
	TestRunner,
	type RunnerTask,
	type RunnerTestFile,
	type RunnerTestSuite
} from 'vitest';

import { ROLE_KEEPER, ROLE_ADMIN, type RoleRegistry } from '../../auth/role_schema.ts';
import type { AppSurfaceSpec } from '../../http/surface.ts';
import {
	resolve_rpc_endpoints_for_setup,
	to_rpc_surface_specs,
	type RpcEndpointsSuiteOption
} from '../rpc_helpers.ts';
import type { RpcSuccessFixtures } from '../rpc_round_trip.ts';
import {
	describe_account_lifecycle_cross_tests,
	type AccountLifecycleCrossTestOptions
} from './account_lifecycle.ts';
import {
	describe_actor_lookup_cross_tests,
	type ActorLookupCrossTestOptions
} from './actor_lookup.ts';
import {
	describe_actor_search_cross_tests,
	type ActorSearchCrossTestOptions
} from './actor_search.ts';
import {
	describe_app_settings_cross_tests,
	type AppSettingsCrossTestOptions
} from './app_settings.ts';
import { describe_body_size_cross_tests, type BodySizeCrossTestOptions } from './body_size.ts';
import {
	describe_body_size_smuggling_cross_tests,
	type BodySizeSmugglingCrossTestOptions
} from './body_size_smuggling.ts';
import type { BackendCapabilities } from './capabilities.ts';
import {
	assert_declared_capability_skips,
	assert_declared_skip_reasons,
	check_declared_skips,
	test_skip_gated,
	type ExpectedCapabilitySkips
} from './declared_skips.ts';
import { assert_rate_limit_census, SPINE_RATE_LIMIT_EXEMPTIONS } from './rate_limit_census.ts';
import { assert_id_access_census, SPINE_ID_ACCESS_EXEMPTIONS } from './id_access_census.ts';
import type { IdAccessOverride } from '../../id_access.ts';
import type { RequestResponseActionSpec } from '../../actions/action_spec.ts';
import { register_id_seeding_tests, type IdSeeder, type IdWorldSeeder } from './id_seeding.ts';
import {
	describe_capability_mounts_cross_tests,
	resolve_capability_mounts_target,
	type CapabilityMountsCrossTestOptions
} from './capability_mounts.ts';
import { describe_cell_crud_cross_tests } from './cell_crud.ts';
import { describe_cell_gated_create_cross_tests } from './cell_gated_create.ts';
import {
	CELL_EDITOR_ROLE,
	CELL_ROLE_HOLDER_USERNAME,
	describe_cell_grant_role_cross_tests,
	type CellGrantRoleCrossTestOptions
} from './cell_grant_role.ts';
import { describe_cell_grant_steward_cross_tests } from './cell_grant_steward.ts';
import { describe_cell_ref_admission_cross_tests } from './cell_ref_admission.ts';
import { describe_cell_relations_cross_tests } from './cell_relations.ts';
import { describe_cell_rules_cross_tests, type CellRulesCrossTestOptions } from './cell_rules.ts';
import {
	describe_cookie_attributes_cross_tests,
	type CookieAttributesCrossTestOptions
} from './cookie_attributes.ts';
import {
	describe_credential_deadline_cross_tests,
	type CredentialDeadlineCrossTestOptions
} from './credential_deadline.ts';
import {
	describe_credential_conformance_cross_tests,
	type CredentialConformanceCrossTestOptions
} from './credential_conformance.ts';
import {
	describe_credential_conformance_wire_cross_tests,
	type CredentialConformanceWireCrossTestOptions
} from './credential_conformance_wire.ts';
import { create_credential_wire_seed } from './credential_wire.ts';
import {
	describe_credential_header_robustness_cross_tests,
	type CredentialHeaderRobustnessCrossTestOptions
} from './credential_header_robustness.ts';
import {
	describe_fact_serving_cross_tests,
	type FactServingCrossTestOptions
} from './fact_serving.ts';
import {
	describe_identity_parity_cross_tests,
	type IdentityParityCrossTestOptions
} from './identity_parity.ts';
import { describe_origin_cross_tests, type OriginCrossTestOptions } from './origin.ts';
import {
	describe_origin_conformance_cross_tests,
	type OriginConformanceCrossTestOptions
} from './origin_conformance.ts';
import {
	describe_origin_scope_cross_tests,
	type OriginScopeCrossTestOptions
} from './origin_scope.ts';
import { describe_peer_ping_ws_tests, type PeerPingWsTestOptions } from './peer_ping_ws.ts';
import {
	describe_query_shape_cross_tests,
	type QueryShapeCrossTestOptions
} from './query_shape.ts';
import { describe_ready_cross_tests, type ReadyCrossTestOptions } from './ready.ts';
import {
	describe_request_header_conformance_wire_cross_tests,
	type RequestHeaderConformanceWireCrossTestOptions
} from './request_header_conformance_wire.ts';
import {
	describe_request_target_conformance_wire_cross_tests,
	type RequestTargetConformanceWireCrossTestOptions
} from './request_target_conformance_wire.ts';
import {
	describe_role_grant_offer_enumeration_cross_tests,
	OFFER_GRANTOR_USERNAME,
	type RoleGrantOfferEnumerationCrossTestOptions
} from './role_grant_offer_enumeration.ts';
import {
	describe_role_grant_offer_lifecycle_cross_tests,
	type RoleGrantOfferLifecycleCrossTestOptions
} from './role_grant_offer_lifecycle.ts';
import {
	describe_role_grant_offer_notification_ws_tests,
	type RoleGrantOfferNotificationWsTestOptions
} from './role_grant_offer_notification_ws.ts';
import {
	describe_role_grant_participation_cross_tests,
	type RoleGrantParticipationCrossTestOptions
} from './role_grant_participation.ts';
import {
	describe_role_grant_role_grammar_cross_tests,
	type RoleGrantRoleGrammarCrossTestOptions
} from './role_grant_role_grammar.ts';
import { describe_rooms_ws_cross_tests, type RoomsWsCrossTestOptions } from './rooms_ws.ts';
import {
	describe_presence_ws_cross_tests,
	type PresenceWsCrossTestOptions
} from './presence_ws.ts';
import {
	describe_rpc_adversarial_cross_tests,
	type RpcAdversarialCrossTestOptions
} from './rpc_adversarial.ts';
import {
	describe_self_service_role_cross_tests,
	type SelfServiceRoleCrossTestOptions
} from './self_service_role.ts';
import {
	describe_session_cap_cross_tests,
	type SessionCapCrossTestOptions
} from './session_cap.ts';
import {
	describe_session_cookie_codec_cross_tests,
	type SessionCookieCodecCrossTestOptions
} from './session_cookie_codec.ts';
import {
	capture_action_manifest,
	default_cross_process_setup,
	NON_ADMIN_KEEPER_ACCOUNT,
	type CrossProcessSetupOptions,
	type ReconstructedBootstrappedBackendHandle,
	type RpcPathCapabilityGatedCrossSuiteOptions,
	type SetupTest,
	type TestFixture
} from './setup.ts';
import {
	describe_simple_request_cross_tests,
	type SimpleRequestCrossTestOptions
} from './simple_request.ts';
import {
	PRESENCE_TESTING_BACKDOOR_METHODS,
	ROOM_TESTING_BACKDOOR_METHODS,
	TESTING_GATE_BACKDOOR_METHODS,
	SPINE_PARTICIPANT_ROLE,
	SPINE_ROLE_GATED_WS_PATH,
	SPINE_ROLE_GATED_WS_ROLES,
	type TestingBackdoorMethod
} from './spine_surface_constants.ts';
import {
	describe_cross_process_sse_tests,
	type CrossProcessSseTestOptions
} from './sse_round_trip.ts';
import { describe_standard_cross_tests, type StandardCrossTestOptions } from './standard.ts';
import {
	describe_standard_auth_cross_tests,
	type StandardAuthCrossTestOptions
} from './standard_auth.ts';
import {
	describe_testing_backdoor_cross_tests,
	type TestingBackdoorCrossTestOptions
} from './testing_backdoor.ts';
import {
	describe_token_lifetime_cross_tests,
	type TokenLifetimeCrossTestOptions
} from './token_lifetime.ts';
import {
	describe_token_scope_surface_cross_tests,
	type TokenScopeSurfaceCrossTestOptions
} from './token_scope_surface.ts';
import {
	describe_transport_composition_cross_tests,
	type TransportCompositionCrossTestOptions
} from './transport_composition.ts';
import {
	describe_ws_connection_cap_cross_tests,
	type WsConnectionCapCrossTestOptions
} from './ws_connection_cap.ts';
import {
	describe_ws_inbound_dispatch_cross_tests,
	type WsInboundDispatchCrossTestOptions
} from './ws_inbound_dispatch.ts';
import {
	describe_ws_envelope_cross_tests,
	type WsEnvelopeCrossTestOptions
} from './ws_envelope.ts';
import {
	describe_ws_outbound_overflow_cross_tests,
	type WsOutboundOverflowCrossTestOptions
} from './ws_outbound_overflow.ts';
import {
	describe_ws_role_gated_cross_tests,
	type WsRoleGatedCrossTestOptions
} from './ws_role_gated.ts';
import {
	describe_cross_process_ws_tests,
	type CrossProcessWsTestOptions
} from './ws_round_trip.ts';
import { DB_INVARIANTS_EXCLUDE_ALL, type DbInvariantExclusions } from '../db_invariant_queries.ts';

/**
 * Every shipped suite `describe_spine_cross_suites` runs, in run order, each named by its
 * module under `testing/cross_backend/`. `ws_round_trip` is
 * `describe_cross_process_ws_tests`, and `standard_auth` and `standard` are the two halves
 * of the standard suites, the auth ones and the rest.
 *
 * A module that exports a `describe_*` suite is listed here or in `STANDALONE_CROSS_SUITES`.
 */
export const SUITE_NAMES = [
	'account_lifecycle',
	'actor_lookup',
	'actor_search',
	'app_settings',
	'body_size',
	'body_size_smuggling',
	'capability_mounts',
	'cell_crud',
	'cell_gated_create',
	'cell_grant_role',
	'cell_grant_steward',
	'cell_ref_admission',
	'cell_relations',
	'cell_rules',
	'cookie_attributes',
	'credential_conformance',
	'credential_conformance_wire',
	'credential_deadline',
	'credential_header_robustness',
	'fact_serving',
	'identity_parity',
	'origin',
	'origin_conformance',
	'origin_scope',
	'peer_ping_ws',
	'presence_ws',
	'query_shape',
	'ready',
	'request_header_conformance_wire',
	'request_target_conformance_wire',
	'role_grant_offer_enumeration',
	'role_grant_offer_lifecycle',
	'role_grant_offer_notification_ws',
	'role_grant_participation',
	'role_grant_role_grammar',
	'rooms_ws',
	'rpc_adversarial',
	'self_service_role',
	'session_cap',
	'session_cookie_codec',
	'simple_request',
	'sse_round_trip',
	'standard',
	'standard_auth',
	'testing_backdoor',
	'token_lifetime',
	'token_scope_surface',
	'transport_composition',
	'ws_connection_cap',
	'ws_envelope',
	'ws_inbound_dispatch',
	'ws_outbound_overflow',
	'ws_role_gated',
	'ws_round_trip'
] as const;

/** A shipped single-backend cross suite, named by its module. */
export type SuiteName = (typeof SUITE_NAMES)[number];

/** A shipped suite module `describe_spine_cross_suites` leaves out. */
export type StandaloneSuiteName =
	| 'backend_both_live'
	| 'backend_swap'
	| 'conformance_table'
	| 'differential'
	| 'login_security'
	| 'ws_action_rate_limit';

/**
 * The shipped suite modules `describe_spine_cross_suites` leaves out, each with why. A
 * consumer calls them beside the one call.
 */
export const STANDALONE_CROSS_SUITES: Readonly<Record<StandaloneSuiteName, string>> = {
	differential:
		'compares two backends: it needs both handles of a dual-spawn project, not one backend',
	login_security:
		'needs a backend spawned with the login limiters enabled, which the standard suites would exhaust',
	ws_action_rate_limit:
		'needs a backend spawned with the action limiters enabled, which the standard suites would exhaust',
	conformance_table: "a runner over the consumer's own cases, not a suite",
	backend_both_live:
		'spawns two backends of its own over one database and runs them at once, rather than running against one',
	backend_swap:
		'spawns and stops two backends of its own, one at a time over one database, rather than running against one'
};

/**
 * The backdoors `describe_spine_cross_suites` requires of every backend, since
 * the suites share them: `_testing_reset` is every `setup_test`'s per-test
 * reset, and `_testing_drain_effects` the barrier every audit read waits on. A
 * backend whose `capabilities.testing_backdoors` lacks one fails at collection.
 */
export const SPINE_SUITES_REQUIRED_BACKDOORS: ReadonlyArray<TestingBackdoorMethod> = Object.freeze([
	'_testing_reset',
	'_testing_drain_effects'
]);

/**
 * The suites `describe_spine_cross_suites` runs on every backend, each with
 * why: each checks declarations the other suites gate on, so neither `exclude`
 * nor `exclude_cases` can name it, and an override can't change the
 * declaration it reads.
 */
export const UNEXCLUDABLE_SPINE_SUITES: Readonly<Partial<Record<SuiteName, string>>> =
	Object.freeze({
		capability_mounts: 'it checks the capability flags the other suites gate on',
		testing_backdoor:
			'it checks the capabilities.testing_backdoors declaration the other suites gate on'
	});

/** A suite in `UNEXCLUDABLE_SPINE_SUITES`. */
type UnexcludableSuiteName = 'capability_mounts' | 'testing_backdoor';

/**
 * The override keys each unexcludable suite admits. It is an allowlist, so an option added
 * to the suite later is refused until it is classified here.
 *
 * Any key passes with the value the handle derives. Beyond that, a `free` key takes any
 * value, a `droppable` one `undefined` too (dropping the cases it turns on), and a `fixed`
 * one nothing else, since moving it would move what the suite checks against.
 */
const UNEXCLUDABLE_OVERRIDE_KEYS: {
	readonly [K in UnexcludableSuiteName]: {
		readonly free: ReadonlyArray<keyof SuiteOptionsMap[K] & string>;
		readonly droppable: ReadonlyArray<keyof SuiteOptionsMap[K] & string>;
		readonly fixed: ReadonlyArray<keyof SuiteOptionsMap[K] & string>;
	};
} = {
	// every option is where the probes send or what they hold it to
	capability_mounts: {
		free: [],
		droppable: [],
		fixed: ['capabilities', 'rpc_path', 'base_url', 'ws_path', 'sse_path']
	},
	// a consumer's own seams, and dropping the socket cases — never moving
	// them, which would send them to an endpoint the declaration doesn't name
	testing_backdoor: {
		free: ['extra_methods'],
		droppable: ['ws'],
		fixed: ['capabilities', 'rpc_path']
	}
};

/** The options each suite takes, by `SuiteName` — what `overrides` entries are partials of. */
export interface SuiteOptionsMap {
	account_lifecycle: AccountLifecycleCrossTestOptions;
	actor_lookup: ActorLookupCrossTestOptions;
	actor_search: ActorSearchCrossTestOptions;
	app_settings: AppSettingsCrossTestOptions;
	body_size: BodySizeCrossTestOptions;
	body_size_smuggling: BodySizeSmugglingCrossTestOptions;
	capability_mounts: CapabilityMountsCrossTestOptions;
	cell_crud: RpcPathCapabilityGatedCrossSuiteOptions;
	cell_gated_create: RpcPathCapabilityGatedCrossSuiteOptions;
	cell_grant_role: CellGrantRoleCrossTestOptions;
	cell_grant_steward: RpcPathCapabilityGatedCrossSuiteOptions;
	cell_ref_admission: RpcPathCapabilityGatedCrossSuiteOptions;
	cell_relations: RpcPathCapabilityGatedCrossSuiteOptions;
	cell_rules: CellRulesCrossTestOptions;
	cookie_attributes: CookieAttributesCrossTestOptions;
	credential_conformance: CredentialConformanceCrossTestOptions;
	credential_conformance_wire: CredentialConformanceWireCrossTestOptions;
	credential_deadline: CredentialDeadlineCrossTestOptions;
	credential_header_robustness: CredentialHeaderRobustnessCrossTestOptions;
	fact_serving: FactServingCrossTestOptions;
	identity_parity: IdentityParityCrossTestOptions;
	origin: OriginCrossTestOptions;
	origin_conformance: OriginConformanceCrossTestOptions;
	origin_scope: OriginScopeCrossTestOptions;
	peer_ping_ws: PeerPingWsTestOptions;
	presence_ws: PresenceWsCrossTestOptions;
	query_shape: QueryShapeCrossTestOptions;
	ready: ReadyCrossTestOptions;
	request_header_conformance_wire: RequestHeaderConformanceWireCrossTestOptions;
	request_target_conformance_wire: RequestTargetConformanceWireCrossTestOptions;
	role_grant_offer_enumeration: RoleGrantOfferEnumerationCrossTestOptions;
	role_grant_offer_lifecycle: RoleGrantOfferLifecycleCrossTestOptions;
	role_grant_offer_notification_ws: RoleGrantOfferNotificationWsTestOptions;
	role_grant_participation: RoleGrantParticipationCrossTestOptions;
	role_grant_role_grammar: RoleGrantRoleGrammarCrossTestOptions;
	rooms_ws: RoomsWsCrossTestOptions;
	rpc_adversarial: RpcAdversarialCrossTestOptions;
	self_service_role: SelfServiceRoleCrossTestOptions;
	session_cap: SessionCapCrossTestOptions;
	session_cookie_codec: SessionCookieCodecCrossTestOptions;
	simple_request: SimpleRequestCrossTestOptions;
	sse_round_trip: CrossProcessSseTestOptions;
	standard: StandardCrossTestOptions;
	standard_auth: StandardAuthCrossTestOptions;
	testing_backdoor: TestingBackdoorCrossTestOptions;
	token_lifetime: TokenLifetimeCrossTestOptions;
	token_scope_surface: TokenScopeSurfaceCrossTestOptions;
	transport_composition: TransportCompositionCrossTestOptions;
	ws_connection_cap: WsConnectionCapCrossTestOptions;
	ws_envelope: WsEnvelopeCrossTestOptions;
	ws_inbound_dispatch: WsInboundDispatchCrossTestOptions;
	ws_outbound_overflow: WsOutboundOverflowCrossTestOptions;
	ws_role_gated: WsRoleGatedCrossTestOptions;
	ws_round_trip: CrossProcessWsTestOptions;
}

/**
 * One suite's override: options shallow-merged over the ones the handle gives,
 * or a function of those derived options returning them — for a change that
 * builds on a derived value (a seeded `setup_test`, the capabilities) rather
 * than restating it.
 */
export type SuiteOverride<K extends SuiteName> =
	Partial<SuiteOptionsMap[K]> | ((derived: SuiteOptionsMap[K]) => Partial<SuiteOptionsMap[K]>);

export type SuiteOverrides = { readonly [K in SuiteName]?: SuiteOverride<K> };

/**
 * Per-suite test exclusions: each test's name path — its describe titles and
 * its own name, joined with `' > '`, as the reporter prints it after the file
 * (and after any `describe` wrapping the call) — mapped to why it can't run on
 * this backend.
 */
export type SuiteCaseExclusions = Readonly<
	Partial<Record<SuiteName, Readonly<Record<string, string>>>>
>;

/** The keys `T` requires — the ones an override must not leave `undefined`. */
type RequiredKeys<T> = {
	[P in keyof T]-?: T extends Record<P, T[P]> ? P : never;
}[keyof T];

/** Every key `T` requires, as a set — exhaustive by its type. */
type RequiredKeySet<T> = Readonly<Record<RequiredKeys<T>, true>>;

/** The suite options a backend's `BackendConfig` supplies. */
export interface CrossSuiteHandleOptions {
	readonly capabilities: BackendCapabilities;
	readonly base_url: string;
	readonly rpc_path: string;
	readonly ws_path: string;
	readonly sse_path: string | undefined;
	readonly cookie_name: string;
}

/**
 * The suite options a handle's `config` supplies, the fields most cross suites take beside
 * `setup_test`. For a suite called on its own:
 * `describe_ready_cross_tests({setup_test, ...to_cross_suite_options(handle)})`.
 */
export const to_cross_suite_options = (
	handle: Pick<ReconstructedBootstrappedBackendHandle, 'config'>
): CrossSuiteHandleOptions => {
	const { capabilities, base_url, rpc_path, ws_path, sse_path, cookie_name } = handle.config;
	return { capabilities, base_url, rpc_path, ws_path, sse_path, cookie_name };
};

/**
 * The roles the role-shaped suites use, for a backend whose registry lacks the spine's own.
 */
export interface SpineSuiteRoles {
	/**
	 * The role `cell_grant_role`'s grants and `cell_rules`' `shared_with: 'me'` case name. The
	 * call seeds each suite's holder with it, so set it here and not in `overrides`, which
	 * would leave the holder on the default role. `ROLE_KEEPER` serves a backend with only the
	 * builtin roles. `ROLE_ADMIN` throws, since an admin reaches every cell.
	 *
	 * @default SPINE_CELL_EDITOR_ROLE
	 */
	readonly cell_grant?: string;
	/**
	 * The admin-grantable role the conferral suites use: `role_grant_offer_lifecycle` offers
	 * it, `role_grant_participation` confers it, `actor_search` and
	 * `role_grant_offer_notification_ws` assign it in a scope, and `sse_round_trip` assigns it
	 * globally. `ROLE_ADMIN` serves a backend with only the builtin roles.
	 *
	 * The scoped cases skip for a role that applies at the global scope only
	 * (`to_global_only_role_reason`), and `sse_round_trip`'s case that a revoke of another
	 * role keeps the stream open skips for `ROLE_ADMIN`, the stream's own gate. The suites
	 * state these skips themselves.
	 *
	 * For a role that applies at other scope kinds and not at `space`, override `scope_kind`
	 * in `actor_search`, `role_grant_participation` and `role_grant_offer_notification_ws`,
	 * and `create_scope` wherever the suite makes its own scopes. `actor_search` takes them
	 * from the backend's own `actor_search` id seeder when `id_seeders` has one.
	 *
	 * @default SPINE_PARTICIPANT_ROLE
	 */
	readonly conferral?: string;
}

/** Options for `describe_spine_cross_suites`. */
export interface SpineCrossSuitesOptions {
	/** The declared surface, which `standard_auth`, `standard` and `rpc_adversarial` enumerate. */
	readonly surface_source: AppSurfaceSpec;
	/**
	 * The session cookie's name, for `standard_auth` and `standard`. A factory-form
	 * `rpc_endpoints` or `live_rpc_endpoints` is resolved with it too.
	 */
	readonly session_cookie_name: string;
	/**
	 * The backend's declared RPC endpoints, for `standard_auth` and `standard`. With
	 * `live_rpc_endpoints` they are the mounted surface: what the id-access census and the id
	 * seeding read, and what decides whether a `SURFACE_GATED_SPINE_SUITES` suite runs.
	 */
	readonly rpc_endpoints: RpcEndpointsSuiteOption;
	/**
	 * The RPC endpoints the backend live-mounts, for the methods it keeps off the declared
	 * surface (cell verbs, opt-in resolvers, `_testing_*` backdoors). Given,
	 * `rpc_adversarial` sends those bad envelopes and params too, and they join the mounted
	 * surface `rpc_endpoints` describes. Left out, a `SURFACE_GATED_SPINE_SUITES` suite whose
	 * method isn't in `rpc_endpoints` skips itself, and the id-access census and the id seeding
	 * don't check the methods missing there. Neither fails anything. The whole live mount is a
	 * fine value: a declared method still runs once, from the declared surface.
	 */
	readonly live_rpc_endpoints?: RpcEndpointsSuiteOption;
	/**
	 * The backend's role registry. Given, `standard_auth` runs its admin suite, and the scoped
	 * cases skip when the registry gives the conferral role no scope kind
	 * (`SpineSuiteRoles.conferral`). Without it, only a builtin role is known to apply at the
	 * global scope only.
	 */
	readonly roles?: RoleRegistry;
	/**
	 * Setup options every suite's `setup_test` starts from, such as a signup path the backend
	 * mounts elsewhere. A suite's own seeding is added to it: the role, account and actor
	 * lists concatenate.
	 */
	readonly setup?: CrossProcessSetupOptions;
	/**
	 * Suites this backend doesn't run, each with a non-empty reason. Each shows in the run as
	 * one skipped test carrying the reason. Throws on a suite in `UNEXCLUDABLE_SPINE_SUITES`,
	 * one `overrides` names too, and one that already skips itself, for an undeclared backdoor
	 * or for a method the mounted surface lacks (`SURFACE_GATED_SPINE_SUITES`).
	 */
	readonly exclude?: Readonly<Partial<Record<SuiteName, string>>>;
	/**
	 * Single tests this backend doesn't run, by suite, each by its name path
	 * (`SuiteCaseExclusions`) with a non-empty reason. Each shows in the run as skipped with
	 * its reason. An entry for a suite that is excluded, skips itself, or is in
	 * `UNEXCLUDABLE_SPINE_SUITES` throws, and a path no collected test of its suite has fails
	 * a closing test.
	 */
	readonly exclude_cases?: SuiteCaseExclusions;
	/**
	 * The gated skips no capability flag explains, each by its name path below the calling
	 * suite with a non-empty reason; `{}` when the backend owes none. They are:
	 *
	 * - a test skipped for an option-derived predicate, or for the part of a capability gate
	 *   that isn't a flag
	 * - a suite skipped for an undeclared backdoor (under `SPINE_SUITES_SKIPPED_TITLE`), whose
	 *   path ends in a generated reason: copy it from the closing test's failure
	 * - the rate census, when the backend doesn't declare `_testing_action_manifest`
	 *   (`RATE_LIMIT_CENSUS_TEST_PATH`)
	 *
	 * A closing test (`check_declared_skips`) fails on such a skip not listed here. It also
	 * fails on an entry whose test runs, that names no test, or that names a skip stated
	 * elsewhere: a capability skip, or one the suite states itself. An `exclude`d suite's
	 * skip needs no entry.
	 */
	readonly expected_skips: Readonly<Record<string, string>>;
	/**
	 * The capability flags this backend lacks, each with a non-empty reason;
	 * `{}` when it lacks none. One entry covers every case gated on the flag
	 * (`requires`), and a case lacking several is covered only when each is
	 * declared. Keep it beside the backend's other declarations, not derived
	 * from its capability config: a flag flipped by mistake then fails the run.
	 * A flag the config holds `true` throws at collection, as does a reference
	 * policy, whose skip needs no entry. One no skip in the run lacks fails the
	 * closing test as stale.
	 */
	readonly expected_capability_skips: ExpectedCapabilitySkips;
	/**
	 * The backend's own rate-limit exemptions, method → non-empty reason, for each method it
	 * mounts that has side effects or is callable without an account (`auth.account` `'none'`
	 * or `'optional'`) yet declares no `rate_limit`; `{}` when it has none. The spine's own
	 * (`SPINE_RATE_LIMIT_EXEMPTIONS`) are inherited, so list only yours. A census test reads
	 * the live action manifest, and fails on an unclassed method missing here and on a stale
	 * entry (`testing/cross_backend/rate_limit_census.ts`).
	 */
	readonly rate_limit_exemptions: Readonly<Record<string, string>>;
	/**
	 * The backend's own id-access exemptions, `method.field` → non-empty reason, for each id
	 * field of its mounted RPC specs (`rpc_endpoints` and `live_rpc_endpoints`) that declares
	 * no `id_access`; `{}` when it has none. The spine's own (`SPINE_ID_ACCESS_EXEMPTIONS`)
	 * are inherited, so list only yours (`testing/cross_backend/id_access_census.ts`).
	 *
	 * A WebSocket-only verb isn't on that surface, so this census doesn't check it:
	 * `assert_rpc_surface_id_access_census` takes such verbs as `extra_specs`.
	 */
	readonly id_access_exemptions: Readonly<Record<string, string>>;
	/**
	 * The backend's id-access overrides, `method.field` → `{access, reason}`: the concrete
	 * kind its injected predicate gives a field. Every `delegated` spine field it mounts needs
	 * one; `{}` when it has none. A mounting keeping the default offer predicate passes
	 * `DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES`. The census and the id seeding read them,
	 * and the action manifest keeps what the spec declares.
	 */
	readonly id_access_overrides: Readonly<Record<string, IdAccessOverride>>;
	/**
	 * The backend's own id seeders, method → `IdSeeder`, for each method of its mounted RPC
	 * surface with a masked id field (`find_masked_id_fields`) that the spine's seeders
	 * (`SPINE_ID_SEEDERS`, inherited) don't cover; `{}` when it adds none. Each gives every
	 * masked `view`, `edit` or `manage` field a `levels` entry, or an `unleveled` reason. One at
	 * an inherited key replaces the spine's, and needs `replaces_inherited` saying why
	 * (`testing/cross_backend/id_seeding.ts`).
	 */
	readonly id_seeders: Readonly<Record<string, IdSeeder>>;
	/**
	 * The methods with a masked id field (`find_masked_id_fields`) that the backend can't seed,
	 * method → non-empty reason; `{}` when it has none. An entry for an inherited method drops
	 * the spine's seeder there.
	 */
	readonly id_seeding_skips: Readonly<Record<string, string>>;
	/**
	 * Per-suite option overrides, a shallow merge over what the handle gives. Throws on a suite
	 * that skips itself, when the merge leaves a required option `undefined` or empty, and on
	 * a change a suite in `UNEXCLUDABLE_SPINE_SUITES` doesn't admit: `capability_mounts` takes
	 * none, and `testing_backdoor` only `extra_methods` and an `undefined` `ws`.
	 */
	readonly overrides?: SuiteOverrides;
	readonly suite_roles?: SpineSuiteRoles;
	/**
	 * The roles the backend's WS upgrade on `ws_path` requires (an admin-gated `/api/ws`:
	 * `[ROLE_ADMIN]`), each admin-grantable. Given, these suites seed them:
	 *
	 * - `credential_deadline`, `session_cap` and `ws_round_trip` on the accounts they create
	 *   to open sockets
	 * - `credential_conformance_wire` and `request_header_conformance_wire` on their credential
	 *   accounts and the keeper
	 * - `capability_mounts` and `request_target_conformance_wire` on the keeper
	 *
	 * With `ROLE_ADMIN` among them, `role_grant_offer_notification_ws` expects its revoke to
	 * close the socket. When the roles don't include it, exclude that suite, since the
	 * accounts it creates hold no other global role, and put a listed role in
	 * `setup.extra_keeper_roles`, since suites such as `ws_envelope` open their sockets as the
	 * keeper.
	 */
	readonly ws_required_roles?: ReadonlyArray<string>;
	/**
	 * The backend's request-body cap on `rpc_path`, in bytes, when it isn't the spine default
	 * (`SPINE_BODY_LIMIT_DEFAULT_BYTES`). `body_size`, `body_size_smuggling`,
	 * `transport_composition`'s RPC over-cap row and `standard`'s body-limit probe of the RPC
	 * endpoint take it as their boundary.
	 */
	readonly rpc_max_body_bytes?: number;
	/**
	 * The backend's inbound WebSocket message cap on `ws_path`, in bytes, when
	 * it isn't the spine default (`DEFAULT_WS_MAX_MESSAGE_BYTES`): the boundary
	 * `ws_round_trip`'s oversized-message case sends past, and what
	 * `ws_inbound_dispatch`'s byte-budget case sizes its requests by.
	 */
	readonly ws_max_message_bytes?: number;
	/** Forwarded to `standard` (`StandardCrossTestOptions.rpc_success_fixtures`). */
	readonly rpc_success_fixtures?: RpcSuccessFixtures;
	/**
	 * Forwarded to `standard` (`StandardCrossTestOptions.rpc_input_overrides`)
	 * and to `rpc_adversarial` (`RpcAdversarialCrossTestOptions.input_overrides`),
	 * where each override seeds the method's params cases. Those cases are sent
	 * as a single-actor principal, so an override omits `acting`. A key naming a
	 * method on neither the declared surface nor `live_rpc_endpoints` throws at
	 * collection.
	 */
	readonly rpc_input_overrides?: Map<string, Record<string, unknown>>;
}

/** What a suite's entry builds its options from. */
interface SuiteContext {
	readonly handle: ReconstructedBootstrappedBackendHandle;
	readonly config: CrossSuiteHandleOptions;
	readonly options: SpineSuiteRegistrationOptions;
	/** A `setup_test` from the base setup options plus this suite's seeding. */
	readonly setup: (seed?: CrossProcessSetupOptions) => SetupTest;
	/** `SpineSuiteRegistration.wrap_setup_test`, with every setup `setup` returned (`wrap_setup_slots`). */
	readonly wrap_setup_test: {
		readonly wrap: (setup_test: SetupTest) => SetupTest;
		readonly derived_setups: WeakSet<SetupTest>;
	} | null;
	/** `{base_url, ws_path}` when the backend mounts WS, for suites whose socket cases are optional. */
	readonly ws: { readonly base_url: string; readonly ws_path: string } | undefined;
	/**
	 * The backend's own `actor_search` seeder's world, when it replaces the
	 * spine's — the reach suite's scopes.
	 */
	readonly actor_search_world: IdWorldSeeder | undefined;
	/**
	 * A suite's options, derived and merged with its override — computed once
	 * per suite, so a suite reading a sibling's (the mount suite reads the
	 * paths the gated suites send to) sees what that sibling runs with.
	 */
	readonly merged: <K extends SuiteName>(name: K) => SuiteOptionsMap[K];
}

interface SuiteEntry<K extends SuiteName> {
	readonly derive: (context: SuiteContext) => SuiteOptionsMap[K];
	readonly describe: (options: SuiteOptionsMap[K]) => void;
	/**
	 * The suite's required options, checked after the override merge: none may be
	 * `undefined` or an empty string — an override that clears one, or an input the
	 * handle doesn't carry (`cookie_keys`), fails at collection.
	 */
	readonly required: RequiredKeySet<SuiteOptionsMap[K]>;
	/**
	 * The backdoors every case of the suite drives, beyond
	 * `SPINE_SUITES_REQUIRED_BACKDOORS`; a backend not declaring one skips the
	 * whole suite, with a reason naming it.
	 */
	readonly backdoors?: ReadonlyArray<TestingBackdoorMethod>;
	/** Whether fuz_app's transcript differential runs the suite (`SpineSuiteTranscript`). */
	readonly transcript: SpineSuiteTranscript;
}

/**
 * Why fuz_app's transcript differential leaves a suite out: it opens
 * WebSockets, sends on raw sockets, or reads the audit event stream — sends
 * the recording can't see — or it is HTTP only but its requests carry each
 * backend's own secrets re-spelled inside strings (`embedded_secrets`), which
 * no normalization places.
 *
 * @internal
 */
export type SpineSuiteTranscriptExclusionKind =
	'websocket' | 'raw_socket' | 'sse' | 'embedded_secrets';

/**
 * Whether fuz_app's transcript differential — the suites run once per backend,
 * every request and answer recorded and compared — runs a suite: `'http'`
 * when every request it sends goes through the fixture transports the
 * transcript records, else excluded with its kind and why.
 *
 * @internal
 */
export type SpineSuiteTranscript =
	| 'http'
	| {
			readonly excluded: {
				readonly kind: SpineSuiteTranscriptExclusionKind;
				readonly reason: string;
			};
	  };

const TRANSCRIPT_WEBSOCKET: SpineSuiteTranscript = {
	excluded: {
		kind: 'websocket',
		reason: 'opens WebSockets, whose frames the transcript does not record'
	}
};
const TRANSCRIPT_RAW_SOCKET: SpineSuiteTranscript = {
	excluded: {
		kind: 'raw_socket',
		reason: 'sends on raw sockets, outside the fixture transports the transcript records'
	}
};
const TRANSCRIPT_SSE: SpineSuiteTranscript = {
	excluded: {
		kind: 'sse',
		reason: 'reads the audit event stream, which the transcript records unread'
	}
};

/**
 * The roles of `ws_required_roles` the keeper must be seeded with so its
 * session can open a socket — the builtins it already holds left out.
 */
const to_keeper_ws_roles = (c: SuiteContext): Array<string> =>
	(c.options.ws_required_roles ?? []).filter((role) => role !== ROLE_KEEPER && role !== ROLE_ADMIN);

/**
 * The path each mount probe reads from a sibling suite — the suite gated on
 * the flag, whose option names where the surface is mounted.
 */
const MOUNT_PROBE_SIBLING_PATHS = [
	{ flag: 'ws_role_gated', suite: 'ws_role_gated', option: 'gated_ws_path' },
	{ flag: 'ready', suite: 'ready', option: 'ready_path' }
] as const;

/**
 * The suites whose `exclude` and `overrides` entries a suite reads beside its
 * own — the mount suite reads each probe's sibling — so a registration
 * running the reader without them still reads those entries.
 */
const SIBLING_READS: Readonly<Partial<Record<SuiteName, ReadonlyArray<SuiteName>>>> = {
	capability_mounts: MOUNT_PROBE_SIBLING_PATHS.map(({ suite }) => suite)
};

/**
 * A note for each mount probe whose sibling suite the call excludes: the probe
 * falls back to the spine default, and the remedy is the sibling's override.
 */
const to_sibling_path_notes = (
	c: SuiteContext
): Partial<Record<(typeof MOUNT_PROBE_SIBLING_PATHS)[number]['flag'], string>> => {
	const notes: Partial<Record<(typeof MOUNT_PROBE_SIBLING_PATHS)[number]['flag'], string>> = {};
	for (const { flag, suite, option } of MOUNT_PROBE_SIBLING_PATHS) {
		if (c.options.exclude?.[suite] === undefined) continue;
		notes[flag] =
			`'${suite}' is excluded, so this probe sends to the spine default; to probe the ` +
			`backend's own path, un-exclude '${suite}' and set it there with \`overrides.${suite}.${option}\``;
	}
	return notes;
};

/** The capability-gated RPC-path shape the cell suites and several others share. */
const rpc_gated = (c: SuiteContext, seed?: CrossProcessSetupOptions) => ({
	setup_test: c.setup(seed),
	capabilities: c.config.capabilities,
	rpc_path: c.config.rpc_path
});

const SUITE_ENTRIES: { readonly [K in SuiteName]: SuiteEntry<K> } = {
	account_lifecycle: {
		derive: (c) => rpc_gated(c),
		describe: describe_account_lifecycle_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	actor_lookup: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_actor_lookup_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	actor_search: {
		derive: (c) => ({
			setup_test: c.setup(),
			rpc_path: c.config.rpc_path,
			role: c.options.suite_roles?.conferral,
			roles: c.options.roles,
			scope_world:
				c.actor_search_world &&
				((fixture: TestFixture) =>
					c.actor_search_world!(fixture, {
						rpc_path: c.config.rpc_path,
						capabilities: c.config.capabilities
					}))
		}),
		describe: describe_actor_search_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	app_settings: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_app_settings_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	body_size: {
		derive: (c) => ({
			setup_test: c.setup(),
			rpc_path: c.config.rpc_path,
			base_url: c.config.base_url,
			rpc_max_body_bytes: c.options.rpc_max_body_bytes
		}),
		describe: describe_body_size_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { setup_test: true, base_url: true }
	},
	body_size_smuggling: {
		derive: (c) => ({
			base_url: c.config.base_url,
			rpc_path: c.config.rpc_path,
			rpc_max_body_bytes: c.options.rpc_max_body_bytes
		}),
		describe: describe_body_size_smuggling_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { base_url: true }
	},
	capability_mounts: {
		// the keeper holds the upgrade's roles, so its session can open the
		// socket the account-actions probe sends on; each path is the one the
		// suites gated on its flag send to — the config's, and the gated WS and
		// readiness paths of `ws_role_gated` and `ready` as they run (their
		// defaults when excluded)
		derive: (c) => ({
			setup_test: c.setup({ extra_keeper_roles: to_keeper_ws_roles(c) }),
			capabilities: c.config.capabilities,
			...resolve_capability_mounts_target({
				base_url: c.config.base_url,
				rpc_path: c.config.rpc_path,
				ws_path: c.config.ws_path,
				sse_path: c.config.sse_path,
				gated_ws_path:
					c.options.exclude?.ws_role_gated === undefined
						? c.merged('ws_role_gated').gated_ws_path
						: undefined,
				ready_path:
					c.options.exclude?.ready === undefined ? c.merged('ready').ready_path : undefined
			}),
			path_notes: to_sibling_path_notes(c)
		}),
		describe: describe_capability_mounts_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true }
	},
	cell_crud: {
		// the multi-actor setup is the account-grain caller `cell_list` refuses filters to
		derive: (c) => ({
			...rpc_gated(c),
			setup_test_multi_actor: c.setup({ extra_actors: ['cell_list_persona'] })
		}),
		describe: describe_cell_crud_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_gated_create: {
		derive: (c) => rpc_gated(c),
		describe: describe_cell_gated_create_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_grant_role: {
		// the holder is seeded at reset: `CELL_EDITOR_ROLE` has no grant path
		derive: (c) => {
			const role = c.options.suite_roles?.cell_grant ?? CELL_EDITOR_ROLE;
			return {
				...rpc_gated(c, {
					extra_accounts: [{ username: CELL_ROLE_HOLDER_USERNAME, roles: [role] }]
				}),
				role
			};
		},
		describe: describe_cell_grant_role_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_grant_steward: {
		derive: (c) => rpc_gated(c),
		describe: describe_cell_grant_steward_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_ref_admission: {
		derive: (c) => rpc_gated(c),
		describe: describe_cell_ref_admission_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_relations: {
		derive: (c) => rpc_gated(c),
		describe: describe_cell_relations_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cell_rules: {
		// the `shared_with: 'me'` case's holder, seeded as `cell_grant_role` seeds it
		derive: (c) => {
			const role = c.options.suite_roles?.cell_grant ?? CELL_EDITOR_ROLE;
			return {
				...rpc_gated(c, {
					extra_accounts: [{ username: CELL_ROLE_HOLDER_USERNAME, roles: [role] }]
				}),
				role
			};
		},
		describe: describe_cell_rules_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	cookie_attributes: {
		derive: (c) => ({ setup_test: c.setup(), cookie_name: c.config.cookie_name }),
		describe: describe_cookie_attributes_cross_tests,
		transcript: 'http',
		required: { setup_test: true, cookie_name: true }
	},
	credential_deadline: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			sse_path: c.config.sse_path,
			rpc_path: c.config.rpc_path,
			ws_account_roles: c.options.ws_required_roles
		}),
		describe: describe_credential_deadline_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true },
		backdoors: ['_testing_shorten_credential_expiry']
	},
	credential_conformance: {
		derive: (c) => ({
			setup_test: c.setup(),
			cookie_name: c.config.cookie_name,
			cookie_keys: c.handle.config.env.SECRET_FUZ_COOKIE_KEYS ?? '',
			daemon_token: c.handle.daemon_token,
			rpc_path: c.config.rpc_path
		}),
		describe: describe_credential_conformance_cross_tests,
		transcript: {
			excluded: {
				kind: 'embedded_secrets',
				reason:
					"its header lines carry the backend's own credentials re-spelled inside strings — " +
					'signed under its cookie keys with a per-run expiry, percent-encoded, tampered — ' +
					'which no placeholder recognizes; every answer is a `_testing_credential_read` ' +
					'reading the suite already holds to the shared table'
			}
		},
		required: { setup_test: true, cookie_name: true, cookie_keys: true, daemon_token: true },
		backdoors: ['_testing_credential_read']
	},
	credential_conformance_wire: {
		// the session and the API token on accounts of their own, so the account
		// a request authenticates as says which credential did; `ws_required_roles`
		// lets each of them, and the keeper behind the daemon token, open a
		// socket where the upgrade is role-gated
		derive: (c) => ({
			setup_test: c.setup(create_credential_wire_seed(c.options.ws_required_roles)),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			cookie_name: c.config.cookie_name,
			cookie_keys: c.handle.config.env.SECRET_FUZ_COOKIE_KEYS ?? '',
			daemon_token: c.handle.daemon_token,
			rpc_path: c.config.rpc_path,
			ws_path: c.config.ws_path
		}),
		describe: describe_credential_conformance_wire_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: {
			setup_test: true,
			capabilities: true,
			base_url: true,
			cookie_name: true,
			cookie_keys: true,
			daemon_token: true
		}
	},
	credential_header_robustness: {
		derive: (c) => ({
			base_url: c.config.base_url,
			rpc_path: c.config.rpc_path
		}),
		describe: describe_credential_header_robustness_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { base_url: true }
	},
	fact_serving: {
		// the multi-actor setup reaches the fallthrough a single-actor keeper can't
		derive: (c) => ({
			...rpc_gated(c),
			setup_test_multi_actor: c.setup({ extra_actors: ['second_persona'] })
		}),
		describe: describe_fact_serving_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	identity_parity: {
		derive: (c) => ({ setup_test: c.setup() }),
		describe: describe_identity_parity_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	origin: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_origin_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	origin_conformance: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_origin_conformance_cross_tests,
		transcript: 'http',
		required: { setup_test: true },
		backdoors: ['_testing_origin_check']
	},
	origin_scope: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url
		}),
		describe: describe_origin_scope_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { setup_test: true, capabilities: true }
	},
	peer_ping_ws: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path
		}),
		describe: describe_peer_ping_ws_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	query_shape: {
		derive: (c) => rpc_gated(c),
		describe: describe_query_shape_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	ready: {
		derive: (c) => ({ setup_test: c.setup(), capabilities: c.config.capabilities }),
		describe: describe_ready_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	request_header_conformance_wire: {
		// the credential accounts, so the account a request authenticates as
		// says which credential did
		derive: (c) => ({
			setup_test: c.setup(create_credential_wire_seed(c.options.ws_required_roles)),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			cookie_name: c.config.cookie_name,
			daemon_token: c.handle.daemon_token,
			rpc_path: c.config.rpc_path,
			ws_path: c.config.ws_path
		}),
		describe: describe_request_header_conformance_wire_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: {
			setup_test: true,
			capabilities: true,
			base_url: true,
			cookie_name: true,
			daemon_token: true
		}
	},
	request_target_conformance_wire: {
		// the keeper holds the upgrade's roles, so its session can open a socket
		// (it already holds the builtin ones)
		derive: (c) => ({
			setup_test: c.setup({
				extra_keeper_roles: to_keeper_ws_roles(c)
			}),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			rpc_path: c.config.rpc_path,
			ws_path: c.config.ws_path,
			sse_path: c.config.sse_path
		}),
		describe: describe_request_target_conformance_wire_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { setup_test: true, capabilities: true, base_url: true }
	},
	role_grant_offer_enumeration: {
		// a sibling actor for the wrong-persona arm, and a single-actor admin
		// grantor (the keeper can't offer to itself)
		derive: (c) => ({
			setup_test: c.setup({
				extra_actors: ['offer_sibling'],
				extra_accounts: [{ username: OFFER_GRANTOR_USERNAME, roles: [ROLE_ADMIN] }]
			}),
			rpc_path: c.config.rpc_path
		}),
		describe: describe_role_grant_offer_enumeration_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	role_grant_offer_lifecycle: {
		derive: (c) => ({
			setup_test: c.setup(),
			rpc_path: c.config.rpc_path,
			role: c.options.suite_roles?.conferral
		}),
		describe: describe_role_grant_offer_lifecycle_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	role_grant_offer_notification_ws: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			ws_required_roles: c.options.ws_required_roles,
			scoped_role: c.options.suite_roles?.conferral,
			roles: c.options.roles
		}),
		describe: describe_role_grant_offer_notification_ws_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	role_grant_participation: {
		derive: (c) => ({
			setup_test: c.setup(),
			rpc_path: c.config.rpc_path,
			role: c.options.suite_roles?.conferral,
			roles: c.options.roles
		}),
		describe: describe_role_grant_participation_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	role_grant_role_grammar: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_role_grant_role_grammar_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	presence_ws: {
		// the multi-actor setup reaches a connection acting as two actors
		derive: (c) => ({
			setup_test: c.setup(),
			setup_test_multi_actor: c.setup({ extra_actors: ['presence_second_persona'] }),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			rpc_path: c.config.rpc_path
		}),
		describe: describe_presence_ws_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	rooms_ws: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			rpc_path: c.config.rpc_path
		}),
		describe: describe_rooms_ws_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	rpc_adversarial: {
		derive: (c) => ({
			setup_test: c.setup(),
			surface_source: c.options.surface_source,
			live_rpc_endpoints:
				c.options.live_rpc_endpoints &&
				resolve_rpc_endpoints_for_setup(
					c.options.live_rpc_endpoints,
					c.options.session_cookie_name
				),
			rpc_path: c.config.rpc_path,
			capabilities: c.config.capabilities,
			input_overrides: c.options.rpc_input_overrides
		}),
		describe: describe_rpc_adversarial_cross_tests,
		transcript: 'http',
		required: { setup_test: true, surface_source: true, capabilities: true }
	},
	self_service_role: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_self_service_role_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	session_cap: {
		derive: (c) => ({
			setup_test: c.setup(),
			rpc_path: c.config.rpc_path,
			capabilities: c.config.capabilities,
			ws: c.ws,
			ws_account_roles: c.options.ws_required_roles
		}),
		describe: describe_session_cap_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true }
	},
	session_cookie_codec: {
		derive: (c) => ({
			setup_test: c.setup(),
			cookie_name: c.config.cookie_name,
			cookie_keys: c.handle.config.env.SECRET_FUZ_COOKIE_KEYS ?? '',
			rpc_path: c.config.rpc_path
		}),
		describe: describe_session_cookie_codec_cross_tests,
		transcript: 'http',
		required: { setup_test: true, cookie_name: true, cookie_keys: true }
	},
	simple_request: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_simple_request_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	sse_round_trip: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			sse_path: c.config.sse_path,
			rpc_path: c.config.rpc_path,
			other_role: c.options.suite_roles?.conferral
		}),
		describe: describe_cross_process_sse_tests,
		transcript: TRANSCRIPT_SSE,
		required: { setup_test: true, capabilities: true, base_url: true }
	},
	standard: {
		derive: (c) => ({
			setup_test: c.setup(),
			surface_source: c.options.surface_source,
			session_cookie_name: c.options.session_cookie_name,
			rpc_endpoints: c.options.rpc_endpoints,
			rpc_success_fixtures: c.options.rpc_success_fixtures,
			rpc_input_overrides: c.options.rpc_input_overrides,
			base_url: c.config.base_url,
			rpc_max_body_bytes: c.options.rpc_max_body_bytes
		}),
		describe: describe_standard_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: {
			setup_test: true,
			surface_source: true,
			session_cookie_name: true,
			rpc_endpoints: true,
			base_url: true
		}
	},
	standard_auth: {
		// a keeper-only account for the admin suite's keeper ≠ admin probe —
		// `ROLE_KEEPER` is bootstrap-only, so it is seeded at reset
		derive: (c) => ({
			setup_test: c.setup({
				extra_accounts: [NON_ADMIN_KEEPER_ACCOUNT]
			}),
			surface_source: c.options.surface_source,
			capabilities: c.config.capabilities,
			session_cookie_name: c.options.session_cookie_name,
			rpc_endpoints: c.options.rpc_endpoints,
			roles: c.options.roles
		}),
		describe: describe_standard_auth_cross_tests,
		transcript: 'http',
		required: {
			setup_test: true,
			surface_source: true,
			session_cookie_name: true,
			rpc_endpoints: true,
			capabilities: true
		}
	},
	testing_backdoor: {
		derive: (c) => ({ ...rpc_gated(c), ws: c.ws }),
		describe: describe_testing_backdoor_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true }
	},
	token_lifetime: {
		derive: (c) => ({ setup_test: c.setup(), rpc_path: c.config.rpc_path }),
		describe: describe_token_lifetime_cross_tests,
		transcript: 'http',
		required: { setup_test: true }
	},
	token_scope_surface: {
		derive: (c) => ({ ...rpc_gated(c), sse_path: c.config.sse_path }),
		describe: describe_token_scope_surface_cross_tests,
		transcript: 'http',
		required: { setup_test: true, capabilities: true }
	},
	transport_composition: {
		derive: (c) => ({
			...rpc_gated(c),
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			sse_path: c.config.sse_path,
			multi_actor: { setup_test: c.setup({ extra_actors: ['keeper_second_persona'] }) },
			rpc_max_body_bytes: c.options.rpc_max_body_bytes
		}),
		describe: describe_transport_composition_cross_tests,
		transcript: TRANSCRIPT_RAW_SOCKET,
		required: { setup_test: true, capabilities: true, base_url: true }
	},
	ws_connection_cap: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path
		}),
		describe: describe_ws_connection_cap_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	ws_envelope: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path
		}),
		describe: describe_ws_envelope_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	ws_inbound_dispatch: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			max_message_bytes: c.options.ws_max_message_bytes
		}),
		describe: describe_ws_inbound_dispatch_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	},
	ws_outbound_overflow: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			rpc_path: c.config.rpc_path
		}),
		describe: describe_ws_outbound_overflow_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true },
		backdoors: ['_testing_flood_notifications']
	},
	ws_role_gated: {
		// the reference spines' role-gated endpoint; a backend mounting its own
		// overrides these, and one without it states `ws_role_gated: false`
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			gated_ws_path: SPINE_ROLE_GATED_WS_PATH,
			gated_roles: SPINE_ROLE_GATED_WS_ROLES,
			scoped_role: SPINE_PARTICIPANT_ROLE
		}),
		describe: describe_ws_role_gated_cross_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: {
			setup_test: true,
			capabilities: true,
			base_url: true,
			ws_path: true,
			gated_ws_path: true,
			gated_roles: true,
			scoped_role: true
		}
	},
	ws_round_trip: {
		derive: (c) => ({
			setup_test: c.setup(),
			capabilities: c.config.capabilities,
			base_url: c.config.base_url,
			ws_path: c.config.ws_path,
			rpc_path: c.config.rpc_path,
			ws_account_roles: c.options.ws_required_roles,
			max_message_bytes: c.options.ws_max_message_bytes
		}),
		describe: describe_cross_process_ws_tests,
		transcript: TRANSCRIPT_WEBSOCKET,
		required: { setup_test: true, capabilities: true, base_url: true, ws_path: true }
	}
};

/** Merge two setups' invariant exclusions by name, to `all` alone when either excludes `all`. */
const merge_db_invariant_exclusions = (
	base: DbInvariantExclusions | undefined,
	seed: DbInvariantExclusions | undefined
): DbInvariantExclusions => {
	const all = base?.[DB_INVARIANTS_EXCLUDE_ALL] ?? seed?.[DB_INVARIANTS_EXCLUDE_ALL];
	return all !== undefined ? { [DB_INVARIANTS_EXCLUDE_ALL]: all } : { ...base, ...seed };
};

/**
 * Add a suite's seeding to the base setup options: the lists concatenate, and the invariant
 * exclusions merge (`merge_db_invariant_exclusions`).
 */
const merge_setup_options = (
	base: CrossProcessSetupOptions | undefined,
	seed: CrossProcessSetupOptions | undefined
): CrossProcessSetupOptions => ({
	...base,
	...seed,
	extra_keeper_roles: [...(base?.extra_keeper_roles ?? []), ...(seed?.extra_keeper_roles ?? [])],
	extra_accounts: [...(base?.extra_accounts ?? []), ...(seed?.extra_accounts ?? [])],
	extra_actors: [...(base?.extra_actors ?? []), ...(seed?.extra_actors ?? [])],
	exclude_db_invariants: merge_db_invariant_exclusions(
		base?.exclude_db_invariants,
		seed?.exclude_db_invariants
	)
});

/**
 * The backdoors every case of `name` drives beyond `SPINE_SUITES_REQUIRED_BACKDOORS`, empty
 * for a suite needing none. A backend not declaring one skips the suite.
 *
 * @internal
 */
export const get_spine_suite_backdoors = (name: SuiteName): ReadonlyArray<TestingBackdoorMethod> =>
	SUITE_ENTRIES[name].backdoors ?? [];

/**
 * Whether fuz_app's transcript differential runs `name` (`SpineSuiteTranscript`).
 *
 * @internal
 */
export const get_spine_suite_transcript = (name: SuiteName): SpineSuiteTranscript =>
	SUITE_ENTRIES[name].transcript;

const is_suite_name = (name: string): name is SuiteName =>
	(SUITE_NAMES as ReadonlyArray<string>).includes(name);

/**
 * Each suite of `run` with a backdoor `declared` lacks (`SuiteEntry.backdoors`), with its skip's reason.
 */
const to_backdoor_skips = (
	declared: ReadonlyArray<string>,
	run: ReadonlySet<SuiteName>
): Map<SuiteName, string> => {
	const skips: Map<SuiteName, string> = new Map();
	for (const name of SUITE_NAMES) {
		if (!run.has(name)) continue;
		const missing = get_spine_suite_backdoors(name).filter((m) => !declared.includes(m));
		if (missing.length > 0) {
			skips.set(
				name,
				`needs ${missing.map((m) => `\`${m}\``).join(', ')}, which capabilities.testing_backdoors doesn't declare`
			);
		}
	}
	return skips;
};

/**
 * The suites that drive one opt-in method, each with that method. A backend whose mounted
 * surface (`rpc_endpoints`, then `live_rpc_endpoints`) lacks the method has nothing for the
 * suite to drive, so the suite skips itself.
 */
export const SURFACE_GATED_SPINE_SUITES: Readonly<Partial<Record<SuiteName, string>>> =
	Object.freeze({
		actor_lookup: 'actor_lookup',
		actor_search: 'actor_search',
		self_service_role: 'self_service_role_set'
	});

/**
 * The suites of `run` that skip themselves for a method the mounted surface lacks
 * (`SURFACE_GATED_SPINE_SUITES`), each with its reason.
 */
const to_surface_skips = (
	options: SpineSuiteRegistrationOptions,
	run: ReadonlySet<SuiteName>
): Map<SuiteName, string> => {
	const skips: Map<SuiteName, string> = new Map();
	const gated = Object.entries(SURFACE_GATED_SPINE_SUITES).filter(([name]) =>
		run.has(name as SuiteName)
	);
	if (gated.length === 0) return skips;
	const mounted = new Set(to_mounted_rpc_specs(options).map((spec) => spec.method));
	for (const [name, method] of gated) {
		if (!mounted.has(method)) {
			skips.set(name as SuiteName, `the mounted surface declares no \`${method}\``);
		}
	}
	return skips;
};

/**
 * Refuse options the call can't honor, before anything is registered: an unknown suite or
 * method, an entry with no reason or one another option contradicts, an entry for a suite
 * the registration doesn't run or read, and a backdoor the backend needs and doesn't
 * declare.
 *
 * @throws Error naming the first problem
 */
const validate_spine_cross_suites_options = (
	options: SpineSuiteRegistrationOptions,
	declared: ReadonlyArray<string>,
	backdoor_skips: ReadonlyMap<SuiteName, string>,
	capabilities: BackendCapabilities,
	run: ReadonlySet<SuiteName>,
	surface_skips: ReadonlyMap<SuiteName, string> = new Map()
): void => {
	const self_skip = (name: SuiteName): string | undefined =>
		backdoor_skips.get(name) ?? surface_skips.get(name);
	// an entry for a suite the registration neither runs nor reads beside one it
	// runs (`SIBLING_READS`) would be ignored silently; a case exclusion is read
	// only by its own suite
	const read: Set<SuiteName> = new Set(run);
	for (const name of run) for (const sibling of SIBLING_READS[name] ?? []) read.add(sibling);
	for (const [field, names, live] of [
		['exclude', Object.keys(options.exclude ?? {}), read],
		['overrides', Object.keys(options.overrides ?? {}), read],
		['exclude_cases', Object.keys(options.exclude_cases ?? {}), run]
	] as const) {
		for (const name of names) {
			if (is_suite_name(name) && !live.has(name)) {
				throw new Error(
					`describe_spine_cross_suites: ${field} names '${name}', which the registration doesn't run`
				);
			}
		}
	}
	if (options.rpc_input_overrides?.size) {
		// a key the round-trip (the declared surface) and `rpc_adversarial` (that
		// and the live mount) both lack would be ignored silently — a typo
		const methods: Set<string> = new Set();
		for (const endpoint of options.surface_source.surface.rpc_endpoints) {
			for (const method of endpoint.methods) methods.add(method.name);
		}
		if (options.live_rpc_endpoints) {
			const live = resolve_rpc_endpoints_for_setup(
				options.live_rpc_endpoints,
				options.session_cookie_name
			);
			for (const endpoint of live) {
				for (const action of endpoint.actions) methods.add(action.spec.method);
			}
		}
		for (const method of options.rpc_input_overrides.keys()) {
			if (!methods.has(method)) {
				throw new Error(
					`describe_spine_cross_suites: rpc_input_overrides names '${method}', ` +
						`a method on neither the declared surface nor the live mount`
				);
			}
		}
	}
	for (const [name, reason] of Object.entries(options.exclude ?? {})) {
		if (!is_suite_name(name)) {
			throw new Error(`describe_spine_cross_suites: exclude names unknown suite '${name}'`);
		}
		if (typeof reason !== 'string' || reason.trim() === '') {
			throw new Error(`describe_spine_cross_suites: exclude '${name}' needs a reason`);
		}
		if (options.overrides?.[name] !== undefined) {
			throw new Error(`describe_spine_cross_suites: '${name}' is both excluded and overridden`);
		}
		const unexcludable = UNEXCLUDABLE_SPINE_SUITES[name];
		if (unexcludable !== undefined) {
			throw new Error(`describe_spine_cross_suites: '${name}' can't be excluded — ${unexcludable}`);
		}
		const skip = self_skip(name);
		if (skip !== undefined) {
			throw new Error(
				`describe_spine_cross_suites: exclude '${name}' is redundant — the suite skips itself (${skip})`
			);
		}
	}
	for (const name of Object.keys(options.overrides ?? {})) {
		if (!is_suite_name(name)) {
			throw new Error(`describe_spine_cross_suites: overrides names unknown suite '${name}'`);
		}
		const skip = self_skip(name);
		if (skip !== undefined) {
			throw new Error(
				`describe_spine_cross_suites: overrides names '${name}', which skips itself (${skip})`
			);
		}
	}
	if (options.expected_skips !== undefined) {
		assert_declared_skip_reasons(
			options.expected_skips,
			'describe_spine_cross_suites: expected_skips'
		);
	}
	if (options.expected_capability_skips !== undefined) {
		assert_declared_capability_skips(
			options.expected_capability_skips,
			capabilities,
			'describe_spine_cross_suites: expected_capability_skips'
		);
	}
	if (
		(options.expected_skips === undefined) !==
		(options.expected_capability_skips === undefined)
	) {
		throw new Error(
			'register_spine_suites: expected_skips and expected_capability_skips are given together or not at all'
		);
	}
	for (const [name, cases] of Object.entries(options.exclude_cases ?? {})) {
		if (!is_suite_name(name)) {
			throw new Error(`describe_spine_cross_suites: exclude_cases names unknown suite '${name}'`);
		}
		if (options.exclude?.[name] !== undefined) {
			throw new Error(
				`describe_spine_cross_suites: '${name}' is excluded, so its exclude_cases entries name nothing`
			);
		}
		const unexcludable = UNEXCLUDABLE_SPINE_SUITES[name];
		if (unexcludable !== undefined) {
			throw new Error(
				`describe_spine_cross_suites: exclude_cases can't name '${name}' — ${unexcludable}, ` +
					'and a case of it failing is a wrong declaration or a bug, not a case to skip'
			);
		}
		const skip = self_skip(name);
		if (skip !== undefined) {
			throw new Error(
				`describe_spine_cross_suites: exclude_cases names '${name}', which skips itself (${skip})`
			);
		}
		const entries = Object.entries(cases ?? {});
		if (entries.length === 0) {
			throw new Error(`describe_spine_cross_suites: exclude_cases '${name}' names no test`);
		}
		for (const [test_name, reason] of entries) {
			if (typeof reason !== 'string' || reason.trim() === '') {
				throw new Error(
					`describe_spine_cross_suites: exclude_cases '${name}' › '${test_name}' needs a reason`
				);
			}
		}
	}
	require_declared(
		declared,
		SPINE_SUITES_REQUIRED_BACKDOORS,
		'every suite',
		'it resets through _testing_reset and reads audit rows behind _testing_drain_effects'
	);
	if (
		!declared.includes('_testing_db_invariants') &&
		options.setup?.exclude_db_invariants?.[DB_INVARIANTS_EXCLUDE_ALL] === undefined
	) {
		throw new Error(
			'describe_spine_cross_suites: every suite needs _testing_db_invariants in ' +
				'capabilities.testing_backdoors — every setup checks the database invariants through it after ' +
				`each test — or turn the check off with setup: {exclude_db_invariants: {${DB_INVARIANTS_EXCLUDE_ALL}: '<reason>'}}`
		);
	}
	if (capabilities.fact_serving) {
		require_declared(
			declared,
			['_testing_put_fact'],
			'capabilities.fact_serving',
			'the fact suites seed through it'
		);
	}
	if (capabilities.rooms) {
		require_declared(
			declared,
			[...ROOM_TESTING_BACKDOOR_METHODS, ...TESTING_GATE_BACKDOOR_METHODS],
			'capabilities.rooms',
			'the rooms suite evicts through ROOM_TESTING_BACKDOOR_METHODS and gates through TESTING_GATE_BACKDOOR_METHODS'
		);
	}
	if (capabilities.presence) {
		require_declared(
			declared,
			[...PRESENCE_TESTING_BACKDOOR_METHODS, ...TESTING_GATE_BACKDOOR_METHODS],
			'capabilities.presence',
			'the presence suite evicts, withdraws, and publishes through PRESENCE_TESTING_BACKDOOR_METHODS and gates through TESTING_GATE_BACKDOOR_METHODS'
		);
	}
};

/**
 * Throws naming each of `methods` that `declared` lacks.
 *
 * @throws Error when a method is missing, saying who needs it and why
 */
const require_declared = (
	declared: ReadonlyArray<string>,
	methods: ReadonlyArray<TestingBackdoorMethod>,
	needed_by: string,
	why: string
): void => {
	const missing = methods.filter((m) => !declared.includes(m));
	if (missing.length === 0) return;
	throw new Error(
		`describe_spine_cross_suites: ${needed_by} needs ${missing.join(', ')} in ` +
			`capabilities.testing_backdoors — ${why}`
	);
};

/**
 * The keys on which two option values differ: `[]` when they are the same, and `null` when
 * they differ with no keys to name. Two lists are the same as multisets, and two objects
 * key by key.
 */
const differing_keys = (a: unknown, b: unknown): Array<string> | null => {
	if (a === b) return [];
	if (Array.isArray(a) && Array.isArray(b)) {
		const key = (list: ReadonlyArray<unknown>) =>
			list
				.map((v) => JSON.stringify(v))
				.sort()
				.join(',');
		return key(a) === key(b) ? [] : null;
	}
	if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
		const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
		return [...keys].filter(
			(k) =>
				differing_keys((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
					?.length !== 0
		);
	}
	return null;
};

/**
 * Hold an override of an unexcludable suite to its allowlist
 * (`UNEXCLUDABLE_OVERRIDE_KEYS`): any key with its derived value passes, a
 * free key with any value, a droppable key with `undefined`, and every other
 * change throws. Other suites pass unchecked.
 *
 * @param patch - the override's patch, as merged over `derived`
 * @param derived - the options the handle gives
 * @throws Error - naming the key, on a fixed key moved or a key not admitted
 * @internal
 */
export const check_unexcludable_override = (
	name: SuiteName,
	patch: object | undefined,
	derived: object
): void => {
	if (!(name in UNEXCLUDABLE_OVERRIDE_KEYS) || patch === undefined) return;
	const keys = UNEXCLUDABLE_OVERRIDE_KEYS[name as UnexcludableSuiteName];
	const free: ReadonlySet<string> = new Set(keys.free);
	const fixed: ReadonlySet<string> = new Set(keys.fixed);
	const droppable: ReadonlySet<string> = new Set(keys.droppable);
	const why = UNEXCLUDABLE_SPINE_SUITES[name];
	for (const [key, value] of Object.entries(patch)) {
		const derived_value = (derived as Record<string, unknown>)[key];
		// an unchanged value is no override, whatever the key
		if (differing_keys(value, derived_value)?.length === 0) continue;
		if (free.has(key)) continue;
		if (droppable.has(key) && value === undefined) continue;
		if (!fixed.has(key) && !droppable.has(key)) {
			const admitted = [
				...keys.free,
				...keys.droppable.map((k) => `${k} (unchanged or undefined)`),
				...keys.fixed.map((k) => `${k} (unchanged)`)
			];
			throw new Error(
				`describe_spine_cross_suites: overrides can't set '${name}' ${key} — ${why}; ` +
					`it admits ${admitted.length > 0 ? admitted.join(', ') : 'nothing'}`
			);
		}
		const differs = differing_keys(value, derived_value);
		throw new Error(
			`describe_spine_cross_suites: overrides can't change '${name}' ${key}` +
				`${differs?.length ? ` (${differs.join(', ')})` : ''} — ${why}`
		);
	}
};

/**
 * Derive a suite's options and merge its override over them — the allowlist
 * of an unexcludable suite checked — with no required-option check (a
 * sibling's read of them needs none).
 */
const merge_suite_options = <K extends SuiteName>(
	name: K,
	context: SuiteContext
): SuiteOptionsMap[K] => {
	const derived = SUITE_ENTRIES[name].derive(context);
	const override: SuiteOverride<K> | undefined = context.options.overrides?.[name];
	const patch = typeof override === 'function' ? override(derived) : override;
	check_unexcludable_override(name, patch, derived);
	const merged = { ...derived, ...patch };
	return context.wrap_setup_test
		? wrap_setup_slots(derived, merged, context.wrap_setup_test)
		: merged;
};

/**
 * Wrap every setup in `merged` at a slot where `derived` held one `setup`
 * returned — top-level (`setup_test`, `setup_test_multi_actor`) or one object
 * down (`multi_actor.setup_test`) — whether the derived setup is still there
 * or an override replaced it. Only an object directly holding a derived setup
 * is rebuilt; every other value passes through as the same instance (a `Map`,
 * a class instance, the declared surface).
 */
const wrap_setup_slots = <T>(
	derived: T,
	merged: T,
	{
		wrap,
		derived_setups
	}: {
		readonly wrap: (setup_test: SetupTest) => SetupTest;
		readonly derived_setups: WeakSet<SetupTest>;
	},
	depth = 0
): T => {
	const is_derived_setup = (v: unknown): boolean =>
		typeof v === 'function' && derived_setups.has(v as SetupTest);
	const out: Record<string, unknown> = { ...(merged as Record<string, unknown>) };
	for (const [key, held] of Object.entries(derived as Record<string, unknown>)) {
		const value = out[key];
		if (is_derived_setup(held)) {
			if (typeof value === 'function') out[key] = wrap(value as SetupTest);
		} else if (
			depth === 0 &&
			held !== null &&
			typeof held === 'object' &&
			!Array.isArray(held) &&
			Object.values(held).some(is_derived_setup) &&
			value !== null &&
			typeof value === 'object' &&
			!Array.isArray(value)
		) {
			out[key] = wrap_setup_slots(held, value, { wrap, derived_setups }, depth + 1);
		}
	}
	return out as T;
};

const run_suite = <K extends SuiteName>(name: K, context: SuiteContext): void => {
	const entry: SuiteEntry<K> = SUITE_ENTRIES[name];
	const suite_options = context.merged(name);
	for (const field of Object.keys(entry.required)) {
		const value: unknown = suite_options[field as keyof SuiteOptionsMap[K]];
		if (value === undefined || value === '') {
			const remedy =
				UNEXCLUDABLE_SPINE_SUITES[name] === undefined
					? `pass \`overrides.${name}\` with it or exclude '${name}' with a reason`
					: `pass \`overrides.${name}\` with it`;
			throw new Error(
				`describe_spine_cross_suites: '${name}' needs \`${field}\`, which neither the handle ` +
					`nor the override gives — ${remedy}`
			);
		}
	}
	entry.describe(suite_options);
};

/** The top-level tasks one suite registered, as indices into the calling suite's tasks. */
export interface SuiteTaskRange {
	readonly name: SuiteName;
	readonly start: number;
	readonly end: number;
}

/**
 * Where `task` sits below `root`: its name path (its describe titles and its
 * name) and its top-level ancestor, one of `root`'s own tasks — or `null`
 * outside `root`.
 */
const locate_task = (
	task: RunnerTask,
	root: RunnerTask
): { path: Array<string>; top: RunnerTask } | null => {
	const path: Array<string> = [];
	let current: RunnerTask = task;
	for (;;) {
		path.unshift(current.name);
		// a test or describe at a file's top level has no `suite`, only its `file`
		const parent: RunnerTask | undefined = current.suite ?? current.file;
		if (parent === root) return { path, top: current };
		if (!parent || parent === current) return null;
		current = parent;
	}
};

/** Every test under `task`, as name paths starting with `prefix`. */
const collect_test_paths = (task: RunnerTask, prefix: Array<string>, out: Set<string>): void => {
	const path = [...prefix, task.name];
	if (task.type === 'suite') {
		for (const child of task.tasks) collect_test_paths(child, path, out);
	} else {
		out.add(path.join(' > '));
	}
};

/**
 * Check every `exclude_cases` entry against the test paths each suite
 * collected.
 *
 * @throws Error - naming every entry whose suite collected no test at its path
 * @internal
 */
export const check_spine_case_exclusions = (
	exclude_cases: SuiteCaseExclusions,
	collected: ReadonlyMap<SuiteName, ReadonlySet<string>>
): void => {
	const dead: Array<string> = [];
	for (const [name, cases] of Object.entries(exclude_cases) as Array<
		[SuiteName, Readonly<Record<string, string>> | undefined]
	>) {
		const paths = collected.get(name);
		for (const test_name of Object.keys(cases ?? {})) {
			if (!paths?.has(test_name)) dead.push(`${name} › ${test_name}`);
		}
	}
	if (dead.length > 0) {
		throw new Error(
			`exclude_cases entries naming no collected test of their suite (a renamed or removed ` +
				`test, or a path missing a describe title): ${dead.join('; ')}`
		);
	}
};

/**
 * Skip the `exclude_cases` tests at run time, each shown with its reason, through one
 * `beforeEach` on the calling suite. A closing test fails on an entry no collected test has
 * (`check_spine_case_exclusions`).
 *
 * Call it after registering the suites, in the same suite. A skipped test's own `beforeEach`
 * hooks don't run, but its `afterEach` hooks and its suite's `beforeAll` still do.
 *
 * @param ranges - each run suite's top-level tasks in the calling suite
 * @internal
 */
export const register_spine_case_exclusions = (
	exclude_cases: SuiteCaseExclusions,
	ranges: ReadonlyArray<SuiteTaskRange>
): void => {
	let root: Readonly<RunnerTestSuite | RunnerTestFile> | undefined;
	const collected: Map<SuiteName, Set<string>> = new Map();
	const suite_of = (index: number): SuiteName | undefined =>
		ranges.find((r) => index >= r.start && index < r.end)?.name;

	// vitest passes the suite a hook is registered on as the second argument,
	// and requires the first be destructured
	// eslint-disable-next-line no-empty-pattern
	beforeAll(({}, suite) => {
		root = suite;
		for (const range of ranges) {
			const paths: Set<string> = new Set();
			for (const task of suite.tasks.slice(range.start, range.end)) {
				collect_test_paths(task, [], paths);
			}
			collected.set(range.name, paths);
		}
	});

	beforeEach((ctx) => {
		if (!root) return;
		const located = locate_task(ctx.task, root);
		if (!located) return;
		const name = suite_of(root.tasks.indexOf(located.top));
		if (name === undefined) return;
		const reason = exclude_cases[name]?.[located.path.join(' > ')];
		if (reason !== undefined) ctx.skip(`excluded on this backend: ${reason}`);
	});

	test('spine cross suites: every exclude_cases entry names a collected test', () => {
		check_spine_case_exclusions(exclude_cases, collected);
	});
};

/**
 * Which suites `register_spine_suites` runs, a wrapper for their setups, and the tables that
 * turn on the censuses and the id seeding.
 *
 * @internal
 */
export interface SpineSuiteRegistration {
	/**
	 * The suites to register, run in `SUITE_NAMES` order whatever the order
	 * given; default every suite. An `exclude` or override naming a suite
	 * outside it is refused as dead unless a listed suite reads it beside its
	 * own (the mount suite reads its probes' siblings), and an `exclude_cases`
	 * entry outside it always is.
	 */
	readonly names?: ReadonlyArray<SuiteName>;
	/**
	 * Wraps every suite's `setup_test` — the transcript differential's
	 * recorder — after its override merge, so a setup an override supplies is
	 * wrapped too; also the multi-actor setups a suite derives. A setup an
	 * override adds at a key the derive never filled, or deeper than one object
	 * level, isn't wrapped.
	 */
	readonly wrap_setup_test?: (setup_test: SetupTest) => SetupTest;
	/**
	 * Given, the rate census runs over the backend's live action manifest with
	 * these exemptions (`describe_spine_cross_suites`' `rate_limit_exemptions`),
	 * registered after the suites and ahead of the closing skip check.
	 */
	readonly rate_limit_exemptions?: Readonly<Record<string, string>>;
	/**
	 * Given, the id-access census runs over the mounted RPC surface's specs with
	 * these tables (`describe_spine_cross_suites`' `id_access_exemptions` and
	 * `id_access_overrides`), registered after the rate census.
	 */
	readonly id_access?: {
		readonly exemptions: Readonly<Record<string, string>>;
		readonly overrides: Readonly<Record<string, IdAccessOverride>>;
	};
	/**
	 * Given, the seeded-foreign runner runs over the mounted RPC surface's
	 * specs (`describe_spine_cross_suites`' `id_seeders` and
	 * `id_seeding_skips`, with the census overrides), registered after the
	 * id-access census; a backend's own `actor_search` world is the reach
	 * suite's scopes.
	 */
	readonly id_seeding?: {
		readonly seeders: Readonly<Record<string, IdSeeder>>;
		readonly skips: Readonly<Record<string, string>>;
		readonly overrides: Readonly<Record<string, IdAccessOverride>>;
	};
}

/**
 * `register_spine_suites`' options: `describe_spine_cross_suites`' with `expected_skips` and
 * `expected_capability_skips` optional, together, since a runner over a subset of the
 * suites (fuz_app's transcript differential) holds the gated skips itself. Given, they are
 * checked as the one call checks them, against the suites the registration runs. The
 * census and seeding tables go in `SpineSuiteRegistration` instead.
 *
 * @internal
 */
export type SpineSuiteRegistrationOptions = Omit<
	SpineCrossSuitesOptions,
	| 'expected_skips'
	| 'expected_capability_skips'
	| 'rate_limit_exemptions'
	| 'id_access_exemptions'
	| 'id_access_overrides'
	| 'id_seeders'
	| 'id_seeding_skips'
> & {
	readonly expected_skips?: Readonly<Record<string, string>>;
	readonly expected_capability_skips?: ExpectedCapabilitySkips;
};

/**
 * `describe_spine_cross_suites` over the suites `registration.names` lists.
 *
 * @param handle - the backend, as `inject_backend_handle()` returns it
 * @throws Error as `describe_spine_cross_suites`, though no table is required, and when
 *   `names` is empty, repeats a suite or lists an unknown one, or an option has an entry that
 *   `SpineSuiteRegistration.names` refuses
 * @internal
 */
export const register_spine_suites = (
	handle: ReconstructedBootstrappedBackendHandle,
	options: SpineSuiteRegistrationOptions,
	registration: SpineSuiteRegistration
): void => {
	const run = to_registered_names(registration.names);
	const config = to_cross_suite_options(handle);
	const declared: ReadonlyArray<string> = config.capabilities.testing_backdoors;
	const backdoor_skips = to_backdoor_skips(declared, run);
	const surface_skips = to_surface_skips(options, run);
	validate_spine_cross_suites_options(
		options,
		declared,
		backdoor_skips,
		config.capabilities,
		run,
		surface_skips
	);
	const derived_setups: WeakSet<SetupTest> = new WeakSet();
	const merged: Map<SuiteName, unknown> = new Map();
	const context: SuiteContext = {
		handle,
		config,
		options,
		setup: (seed) => {
			const setup_test = default_cross_process_setup(
				handle,
				merge_setup_options(options.setup, seed)
			);
			derived_setups.add(setup_test);
			return setup_test;
		},
		wrap_setup_test:
			registration.wrap_setup_test === undefined
				? null
				: { wrap: registration.wrap_setup_test, derived_setups },
		ws: config.capabilities.ws ? { base_url: config.base_url, ws_path: config.ws_path } : undefined,
		actor_search_world: to_actor_search_world(registration.id_seeding),
		merged: <K extends SuiteName>(name: K): SuiteOptionsMap[K] => {
			if (!merged.has(name)) merged.set(name, merge_suite_options(name, context));
			return merged.get(name) as SuiteOptionsMap[K];
		}
	};
	// each suite's top-level tasks, by index, so the case exclusions know which
	// suite a test belongs to
	const collector = TestRunner.getCurrentSuite();
	const ranges: Array<SuiteTaskRange> = [];
	// an exclude of a suite the registration only reads (`SIBLING_READS`) shows
	// no skip: the suite wasn't to run here anyway
	const excluded_run: Array<[string, string]> = Object.entries(options.exclude ?? {}).filter(
		([name]) => run.has(name as SuiteName)
	);
	const skipped: Array<[string, string]> = [...excluded_run];
	const surface_skipped: Array<[string, string]> = [];
	for (const name of SUITE_NAMES) {
		if (!run.has(name) || options.exclude?.[name] !== undefined) continue;
		const skip = backdoor_skips.get(name);
		if (skip !== undefined) {
			skipped.push([name, skip]);
			continue;
		}
		const surface_skip = surface_skips.get(name);
		if (surface_skip !== undefined) {
			surface_skipped.push([name, surface_skip]);
			continue;
		}
		const start = collector.tasks.length;
		run_suite(name, context);
		ranges.push({ name, start, end: collector.tasks.length });
	}
	if (Object.keys(options.exclude_cases ?? {}).length > 0) {
		register_spine_case_exclusions(options.exclude_cases!, ranges);
	}
	if (registration.rate_limit_exemptions !== undefined) {
		describe_rate_limit_census(handle, registration.rate_limit_exemptions);
	}
	if (registration.id_access !== undefined) {
		describe_id_access_census(options, registration.id_access);
	}
	if (registration.id_seeding !== undefined) {
		register_id_seeding_tests({
			specs: to_mounted_rpc_specs(options),
			seeders: registration.id_seeding.seeders,
			skips: registration.id_seeding.skips,
			overrides: registration.id_seeding.overrides,
			setup_test: context.setup(),
			rpc_path: config.rpc_path,
			capabilities: config.capabilities
		});
	}
	if (skipped.length > 0 || surface_skipped.length > 0) {
		describe(SPINE_SUITES_SKIPPED_TITLE, () => {
			for (const [name, reason] of skipped) test_skip_gated(`${name}: ${reason}`, () => {});
			// tagged with its reason, a skip the suite declares itself
			for (const [name, reason] of surface_skipped) {
				test_skip_gated(`${name}: ${reason}`, () => {}, [], reason);
			}
		});
	}
	if (options.expected_skips !== undefined) {
		// an exclude is its suite's declaration; a backdoor skip is owed one
		const excluded = Object.fromEntries(
			excluded_run.map(([name, reason]) => [
				`${SPINE_SUITES_SKIPPED_TITLE} > ${name}: ${reason}`,
				reason
			])
		);
		check_declared_skips(
			{ ...excluded, ...options.expected_skips },
			{
				expected_capability_skips: options.expected_capability_skips ?? {},
				capabilities: config.capabilities
			}
		);
	}
};

/** The suites a registration runs, refusing an empty, unknown or repeated name. */
const to_registered_names = (
	names: ReadonlyArray<SuiteName> | undefined
): ReadonlySet<SuiteName> => {
	if (names === undefined) return new Set(SUITE_NAMES);
	if (names.length === 0) throw new Error('register_spine_suites: names is empty');
	const run: Set<SuiteName> = new Set();
	for (const name of names) {
		if (!is_suite_name(name)) {
			throw new Error(`register_spine_suites: names lists unknown suite '${name}'`);
		}
		if (run.has(name)) throw new Error(`register_spine_suites: names lists '${name}' twice`);
		run.add(name);
	}
	return run;
};

/**
 * Run every shipped single-backend cross suite against one spawned backend. The module
 * comment says how skips are stated and what stays outside.
 *
 * @param handle - the backend, as `inject_backend_handle()` returns it
 * @throws Error at collection, naming the problem: a required table left out, an option
 *   entry its field refuses, a backdoor the backend needs and doesn't declare, or a suite
 *   option that neither the handle nor an override gives
 */
export const describe_spine_cross_suites = (
	handle: ReconstructedBootstrappedBackendHandle,
	options: SpineCrossSuitesOptions
): void => {
	// required by the type; an untyped or cast caller would skip the check silently
	if ((options.expected_skips as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: expected_skips is required — `{}` declares no gated skip'
		);
	}
	if ((options.expected_capability_skips as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: expected_capability_skips is required — `{}` declares no capability gap'
		);
	}
	const {
		rate_limit_exemptions,
		id_access_exemptions,
		id_access_overrides,
		id_seeders,
		id_seeding_skips,
		...registration_options
	} = options;
	if ((rate_limit_exemptions as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: rate_limit_exemptions is required — `{}` declares no exemption'
		);
	}
	if ((id_access_exemptions as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: id_access_exemptions is required — `{}` declares no exemption'
		);
	}
	if ((id_access_overrides as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: id_access_overrides is required — `{}` declares no override'
		);
	}
	if ((id_seeders as unknown) === undefined) {
		throw new Error('describe_spine_cross_suites: id_seeders is required — `{}` adds no seeder');
	}
	if ((id_seeding_skips as unknown) === undefined) {
		throw new Error(
			'describe_spine_cross_suites: id_seeding_skips is required — `{}` declares no skip'
		);
	}
	register_spine_suites(handle, registration_options, {
		rate_limit_exemptions,
		id_access: { exemptions: id_access_exemptions, overrides: id_access_overrides },
		id_seeding: { seeders: id_seeders, skips: id_seeding_skips, overrides: id_access_overrides }
	});
};

/** The `describe` holding the rate census `describe_spine_cross_suites` registers. */
export const RATE_LIMIT_CENSUS_TITLE = 'rate limit census';

export const RATE_LIMIT_CENSUS_TEST_NAME =
	'every method with side effects or callable without an account has a rate class or an exemption';

/**
 * The census test's name path, the `expected_skips` key a backend not
 * declaring `_testing_action_manifest` owes.
 */
export const RATE_LIMIT_CENSUS_TEST_PATH = `${RATE_LIMIT_CENSUS_TITLE} > ${RATE_LIMIT_CENSUS_TEST_NAME}`;

/**
 * Register the rate census over the backend's live action manifest — a gated
 * skip on a backend not declaring `_testing_action_manifest`.
 */
const describe_rate_limit_census = (
	handle: ReconstructedBootstrappedBackendHandle,
	exemptions: Readonly<Record<string, string>>
): void => {
	const declared = handle.config.capabilities.testing_backdoors.includes(
		'_testing_action_manifest'
	);
	describe(RATE_LIMIT_CENSUS_TITLE, () => {
		if (!declared) {
			test_skip_gated(RATE_LIMIT_CENSUS_TEST_NAME, () => {});
			return;
		}
		test(RATE_LIMIT_CENSUS_TEST_NAME, async () => {
			const manifest = await capture_action_manifest(handle);
			assert_rate_limit_census(manifest, {
				exemptions,
				inherited_exemptions: SPINE_RATE_LIMIT_EXEMPTIONS
			});
		});
	});
};

/** The `describe` holding the id-access census `describe_spine_cross_suites` registers. */
export const ID_ACCESS_CENSUS_TITLE = 'id access census';

export const ID_ACCESS_CENSUS_TEST_NAME =
	'every id field the mounted RPC surface takes declares its access, or an exemption gives its reason';

/**
 * Register the id-access census over the mounted RPC surface (`to_mounted_rpc_specs`). It
 * reads no live backend, so it never skips.
 */
const describe_id_access_census = (
	options: SpineSuiteRegistrationOptions,
	tables: NonNullable<SpineSuiteRegistration['id_access']>
): void => {
	describe(ID_ACCESS_CENSUS_TITLE, () => {
		test(ID_ACCESS_CENSUS_TEST_NAME, () => {
			assert_id_access_census(to_mounted_rpc_specs(options), {
				exemptions: tables.exemptions,
				overrides: tables.overrides,
				inherited_exemptions: SPINE_ID_ACCESS_EXEMPTIONS
			});
		});
	});
};

/**
 * The request-response specs of the mounted RPC surface: `rpc_endpoints`,
 * then `live_rpc_endpoints`, each method once (the declared spec wins).
 */
const to_mounted_rpc_specs = (
	options: SpineSuiteRegistrationOptions
): Array<RequestResponseActionSpec> =>
	to_rpc_surface_specs(
		options.rpc_endpoints,
		options.session_cookie_name,
		options.live_rpc_endpoints
	);

/**
 * The world of the backend's own `actor_search` seeder, which the reach suite takes its
 * scopes from. `undefined` without one, and the suite then makes its scopes with
 * `create_scope`. The spine's world isn't used, since it grants the spine's participant role,
 * which a backend with other roles needn't register.
 */
const to_actor_search_world = (
	id_seeding: SpineSuiteRegistration['id_seeding']
): IdWorldSeeder | undefined =>
	id_seeding !== undefined && Object.hasOwn(id_seeding.seeders, 'actor_search')
		? id_seeding.seeders.actor_search!.world
		: undefined;

/**
 * The `describe` holding one skipped test per suite the call leaves out, each named
 * `{suite}: {reason}`.
 */
export const SPINE_SUITES_SKIPPED_TITLE = 'spine cross suites excluded on this backend';
