import '../assert_dev_env.ts';

/**
 * Audit-row reads for the cross-backend suites, behind the
 * `_testing_drain_effects` barrier.
 *
 * A failure row is written on the pool, outside the request, so it can land
 * after the answer to the call it records. A read straight after that call can
 * miss the row, and an assertion that a row is absent then passes vacuously.
 * Read through `find_audit_events`, which drains first.
 *
 * @module
 */

import { assert } from 'vitest';

import { AuditLogFindOutput } from '../../auth/admin_action_specs.ts';
import type { AuditLogEventWithUsernamesJson } from '../../auth/audit_log_schema.ts';
import { assert_audit_event_metadata } from '../audit_drift_guard.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';
import { cross_rpc_call, expect_output } from './cross_rpc.ts';
import { SPINE_RPC_PATH } from './spine_surface_constants.ts';

/** The fixture members an audit read uses — every `TestFixture` has them. */
export interface AuditReadFixture {
	readonly fresh_transport: (options?: { readonly origin?: string | null }) => FetchTransport;
	/** The keeper's session headers — the keeper holds the admin role the audit read needs. */
	readonly create_session_headers: (extra?: Record<string, string>) => Record<string, string>;
	readonly create_daemon_token_headers: (extra?: Record<string, string>) => Record<string, string>;
	/** Refuse undeclared metadata keys — see `TestFixture.reject_unknown_audit_metadata_keys`. */
	readonly reject_unknown_audit_metadata_keys?: boolean;
}

/**
 * Await the backend's in-flight detached writes, audit rows among them, through
 * `_testing_drain_effects`, so a following read sees what they wrote. The
 * backend must mount the action; an in-process suite mounts
 * `create_testing_drain_effects_action`.
 *
 * Fails on any answer but exactly `{ok: true}`, an unknown key included. A
 * backend answering otherwise may not have drained, and a late row would then
 * read as absent.
 *
 * @param fixture - the per-test fixture, whose daemon token authorizes the drain
 * @param rpc_path - the RPC endpoint the drain action is mounted on
 */
export const cross_drain_effects = async (
	fixture: AuditReadFixture,
	rpc_path: string = SPINE_RPC_PATH
): Promise<void> => {
	const drained = await cross_rpc_call(
		fixture.fresh_transport({ origin: null }),
		rpc_path,
		'_testing_drain_effects',
		undefined,
		fixture.create_daemon_token_headers()
	);
	assert.ok(drained.ok, `_testing_drain_effects failed: ${JSON.stringify(drained.error)}`);
	assert.deepStrictEqual(
		drained.result,
		{ ok: true },
		`_testing_drain_effects must answer exactly {ok: true} (got ${JSON.stringify(drained.result)})`
	);
};

/**
 * Assert an audit row's `metadata` carries `expected` — each field compared
 * on its own, so a consumer's added key passes — and none of `absent`. When
 * the fixture's setup closed the world (`reject_unknown_audit_metadata_keys`),
 * the whole object must equal `expected`, so an undeclared key fails too.
 *
 * @param fixture - the per-test fixture, whose flag picks the comparison
 * @param absent - keys the row must not carry, e.g. an optional field left unset
 */
export const assert_audit_metadata_fields = (
	fixture: Pick<AuditReadFixture, 'reject_unknown_audit_metadata_keys'>,
	metadata: Record<string, unknown> | null,
	expected: Record<string, unknown>,
	absent: ReadonlyArray<string> = []
): void => {
	assert.ok(metadata, 'the audit row carries metadata');
	for (const [key, value] of Object.entries(expected)) {
		assert.deepStrictEqual(metadata[key], value, `metadata.${key}`);
	}
	for (const key of absent) assert.notProperty(metadata, key, `metadata.${key} is absent`);
	if (fixture.reject_unknown_audit_metadata_keys) {
		assert.deepStrictEqual(metadata, expected, 'metadata carries only the declared fields');
	}
};

/**
 * Drain the backend's audit writes (`cross_drain_effects`), then list audit rows
 * as the keeper, holding the `metadata` of each builtin event to its schema
 * (`assert_audit_event_metadata`), with unknown keys refused when
 * `fixture.reject_unknown_audit_metadata_keys` is set. The wire schema leaves
 * `metadata` a loose record, so parsing the output doesn't check it.
 *
 * Returns one page, newest first: `AUDIT_LOG_FIND_LIMIT_DEFAULT` rows unless
 * `params.limit` says otherwise. To assert that a row is absent, filter so that
 * the page can't cut it off.
 *
 * @param params - `audit_log_find` params, e.g. `{event_type: 'login', outcome: 'failure'}`
 * @param rpc_path - the RPC endpoint both actions are mounted on
 */
export const find_audit_events = async (
	fixture: AuditReadFixture,
	params: Record<string, unknown>,
	rpc_path: string = SPINE_RPC_PATH
): Promise<Array<AuditLogEventWithUsernamesJson>> => {
	await cross_drain_effects(fixture, rpc_path);
	const { events } = expect_output(
		await cross_rpc_call(
			fixture.fresh_transport(),
			rpc_path,
			'audit_log_find',
			params,
			fixture.create_session_headers()
		),
		AuditLogFindOutput
	);
	const reject_unknown_keys = fixture.reject_unknown_audit_metadata_keys ?? false;
	for (const event of events) assert_audit_event_metadata(event, { reject_unknown_keys });
	return events;
};
