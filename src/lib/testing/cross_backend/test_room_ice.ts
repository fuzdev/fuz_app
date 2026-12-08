import '../assert_dev_env.ts';

/**
 * The ICE env both reference spines mount their room joins with — the TS spine
 * binary's full mount (`full_spine_mount.ts`) and the Rust
 * `testing_spine_stub` — so the `rooms_ws` cross suite pins the join's `extra`
 * (`actions/room_ice.ts`) on both, the TURN credential checked against this
 * side's `turn_credential`. The twin of the Rust stub's `TEST_ROOM_ICE_*`
 * constants, value for value. The hosts are `.invalid`: nothing ever connects.
 *
 * @module
 */

import { parse_ice_env, type IceEnv, type IceEnvVars } from '../../actions/room_ice.ts';

/** The STUN URL the test env lists. */
export const TEST_ROOM_ICE_STUN_URL = 'stun:stun.test.invalid:3478';
/** The TURN URLs the test env lists, in order. */
export const TEST_ROOM_ICE_TURN_URLS: ReadonlyArray<string> = [
	'turn:turn.test.invalid:3478?transport=udp',
	'turns:turn.test.invalid:5349?transport=tcp'
];
/** The test relay's shared secret. */
export const TEST_ROOM_ICE_SECRET = 'testing-spine-turn-secret-0123456789';
/** The test credential's life, in seconds. */
export const TEST_ROOM_ICE_TTL_SECONDS = 3600;

/** The test env, as the vars would spell it. */
export const TEST_ROOM_ICE_VARS: IceEnvVars = {
	FUZ_ICE_URLS: [TEST_ROOM_ICE_STUN_URL, ...TEST_ROOM_ICE_TURN_URLS].join(','),
	SECRET_FUZ_TURN_SECRET: TEST_ROOM_ICE_SECRET,
	FUZ_TURN_TTL_SECONDS: String(TEST_ROOM_ICE_TTL_SECONDS)
};

/**
 * The test env, parsed.
 *
 * @returns the `IceEnv` the reference spines' room joins answer from
 * @throws Error if the test vars stop parsing (a broken fixture)
 */
export const create_test_room_ice_env = (): IceEnv => {
	const parsed = parse_ice_env(TEST_ROOM_ICE_VARS);
	if (!parsed.ok) throw new Error(`test room ICE env: ${parsed.message}`);
	return parsed.value;
};
