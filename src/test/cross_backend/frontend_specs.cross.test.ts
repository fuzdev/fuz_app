/**
 * Holds the spine's declared specs to what each spine binary registers,
 * through `assert_frontend_specs_registered`, the check a consumer's cross
 * suite runs over its frontend's specs: the spine binary's whole live mount
 * (`create_spine_live_rpc_endpoints`) and the WebSocket-only room and
 * presence verbs, each method's input shape, auth axes, gates,
 * `side_effects`, rate-limit class, id access, and transport. The protocol
 * actions are out of both sides and the `_testing_*` backdoors out of the
 * server's.
 *
 * Under every single-backend project, so against the Rust
 * `testing_spine_stub` too: the declared side is the TS spine's own specs, so
 * there it holds the Rust spine's registry to them on any database, beside
 * the parity project's two-backend gate.
 *
 * @module
 */

import { test } from 'vitest';

import { all_presence_action_specs } from '#lib/actions/presence_action_specs.ts';
import { all_room_action_specs } from '#lib/actions/room_action_specs.ts';
import { create_spine_live_rpc_endpoints } from '#lib/testing/cross_backend/full_spine_mount.ts';
import { assert_frontend_specs_registered } from '#lib/testing/cross_backend/action_manifest_parity.ts';
import { inject_backend_handle } from '#lib/testing/cross_backend/provided_context.ts';

const handle = inject_backend_handle();

test("the spine's declared specs match the backend's registered specs", async () => {
	await assert_frontend_specs_registered(
		handle,
		[
			...create_spine_live_rpc_endpoints().flatMap((endpoint) =>
				endpoint.actions.map((action) => action.spec)
			),
			...all_room_action_specs,
			...all_presence_action_specs
		],
		{ label: "the spine's declared specs" }
	);
});
