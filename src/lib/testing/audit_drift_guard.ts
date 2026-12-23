import './assert_dev_env.ts';

import { assert, beforeEach, afterEach } from 'vitest';
import {
	format_issue,
	nullable,
	object,
	parse,
	type AnySchema,
	type SchemaEntries,
	type SchemaWrapperDef
} from '@fuzdev/fuz_schema/schema.ts';

import {
	get_audit_metadata_validation_failures,
	get_audit_unknown_event_type_failures,
	reset_audit_metadata_validation_failures,
	reset_audit_unknown_event_type_failures
} from '../auth/audit_log_queries.ts';
import {
	get_audit_success_outside_transaction,
	get_audit_write_failures,
	reset_audit_success_outside_transaction,
	reset_audit_write_failures,
	type AuditEmitter
} from '../auth/audit_emitter.ts';
import {
	audit_metadata_schemas,
	type AuditLogEvent,
	type AuditLogEventJson,
	type AuditLogInput
} from '../auth/audit_log_schema.ts';

/**
 * Register hooks that fail a test when it emits an audit row wrongly. They reset the
 * process-wide counters before each test and assert them zero after it
 * (`assert_no_audit_drift`). Caught:
 *
 * - metadata that fails its event type's schema, such as a missing or mistyped
 *   field. The builtin schemas are loose, so an undeclared field passes, and null or
 *   omitted metadata isn't checked.
 * - an `event_type` the active `AuditLogConfig` doesn't have
 * - a row the emitter failed to write on the pool, which it logs and drops
 * - a success row emitted outside a transaction: by `emit` with none open, even
 *   when the caller swallows its throw, or by `emit_pool`
 *
 * `create_test_app` runs the same check for an app built in a test. Call this at
 * the top of a `describe` that writes audit rows some other way: through deps of
 * its own, or an app built in `beforeAll`. A write still in flight when the test
 * ends escapes the check, so an app needs `await_pending_effects: true`,
 * `create_test_app`'s default.
 *
 * A test that moves a counter on purpose resets it once it has asserted it, with
 * `reset_audit_write_failures`, say.
 */
export const install_audit_drift_guard = (): void => {
	beforeEach(reset_audit_drift_counters);
	afterEach(assert_no_audit_drift);
};

/** Reset every process-wide audit counter `assert_no_audit_drift` checks. */
export const reset_audit_drift_counters = (): void => {
	reset_audit_metadata_validation_failures();
	reset_audit_unknown_event_type_failures();
	reset_audit_write_failures();
	reset_audit_success_outside_transaction();
};

/**
 * Assert the process-wide audit counters are zero, for a test that manages them
 * itself. `install_audit_drift_guard` says what they count.
 *
 * @throws AssertionError naming the first counter that is not zero
 */
export const assert_no_audit_drift = (): void => {
	assert.strictEqual(
		get_audit_metadata_validation_failures(),
		0,
		'audit metadata failed schema validation — see audit_log_schema.audit_metadata_schemas'
	);
	assert.strictEqual(
		get_audit_unknown_event_type_failures(),
		0,
		'audit emitted an unknown event_type — see AUDIT_EVENT_TYPES'
	);
	assert.strictEqual(
		get_audit_write_failures(),
		0,
		'an audit row failed to write and was lost — the emitter logged the database error'
	);
	assert.strictEqual(
		get_audit_success_outside_transaction(),
		0,
		'a success audit row was emitted outside a transaction — write it in the transaction of the change it reports'
	);
};

/** What `create_recording_audit_emitter` returns. */
export interface RecordingAuditEmitter {
	/** Pass it as `deps.audit`. */
	emitter: AuditEmitter;
	/** Every emission so far, in call order. */
	calls: Array<AuditLogInput>;
}

/**
 * Create an `AuditEmitter` that records each `emit`, `emit_pool`, and
 * `emit_role_grant_target` into `calls` and writes nothing, to test what a handler
 * emits without a database.
 *
 * An `emit_role_grant_target` is recorded as the input `emit` would take, its
 * `actor_id`, `account_id`, and `ip` filled from `auth` and `ctx`.
 *
 * Nothing is validated, and a success row emitted with no transaction open is
 * recorded where production throws. Listeners can be added and removed, and are never
 * called, not even by `notify`.
 *
 * The emitter isn't frozen, as the production one is, so a test can replace a method,
 * for example with an `emit_pool` that throws.
 *
 * @param calls_ref - the array to record into, instead of a new one
 */
export const create_recording_audit_emitter = (
	calls_ref?: Array<AuditLogInput>
): RecordingAuditEmitter => {
	const calls = calls_ref ?? [];
	// one entry per registration, as `create_audit_emitter` keeps them
	const listeners: Array<{ listener: (event: AuditLogEvent) => void }> = [];
	const emitter: AuditEmitter = {
		emit: (_ctx, input) => {
			calls.push(input as AuditLogInput);
			return Promise.resolve();
		},
		emit_role_grant_target: (ctx, auth, input) => {
			calls.push({
				event_type: input.event_type,
				actor_id: auth.actor.id,
				account_id: auth.account.id,
				outcome: input.outcome,
				target_account_id: input.target_account_id,
				target_actor_id: input.target_actor_id,
				ip: ctx.client_ip,
				metadata: input.metadata
			} as AuditLogInput);
			return Promise.resolve();
		},
		emit_pool: (input) => {
			calls.push(input as AuditLogInput);
			return Promise.resolve();
		},
		notify: () => undefined,
		add_listener: (listener) => {
			const entry = { listener };
			listeners.push(entry);
			return () => {
				const index = listeners.indexOf(entry);
				if (index !== -1) listeners.splice(index, 1);
			};
		},
		listener_count: () => listeners.length,
		drain_inflight: () => Promise.resolve(),
		inflight_count: () => 0
	};
	return { emitter, calls };
};

/**
 * A builtin event's metadata schema with unknown top-level keys refused: its
 * `loose_object` remade as an `object`, under the `nullable` it may have.
 */
const to_closed_metadata_schema = (schema: AnySchema): AnySchema => {
	if (schema.kind === 'nullable') {
		return nullable(to_closed_metadata_schema((schema.def as SchemaWrapperDef<AnySchema>).schema));
	}
	if (schema.kind === 'loose_object') return object({ ...(schema.def as SchemaEntries) });
	return schema;
};

const declared_metadata_schemas: Map<string, AnySchema> = new Map(
	Object.entries(audit_metadata_schemas)
);

const closed_metadata_schemas: Map<string, AnySchema> = new Map(
	Object.entries(audit_metadata_schemas).map(([event_type, schema]) => [
		event_type,
		to_closed_metadata_schema(schema)
	])
);

export interface AssertAuditEventMetadataOptions {
	/**
	 * Refuse metadata keys the event type doesn't declare, for a backend that adds
	 * none to the builtin events. Off by default, since a consumer may add fields.
	 */
	readonly reject_unknown_keys?: boolean;
}

/**
 * Assert that an audit row read off the wire carries the metadata its event type
 * declares: `metadata` must parse against its `audit_metadata_schemas` entry. `null`
 * fails too, unless the entry is `nullable`.
 *
 * The wire schema leaves `metadata` a loose record, and a spine that writes a
 * mismatched row still serves it, so this is what holds the rows to their
 * schemas. An event type a consumer registered has no entry here and passes
 * unchecked.
 *
 * @param event - an audit row from `audit_log_list` or an audit read like it
 * @throws AssertionError naming the event type and the schema issues
 */
export const assert_audit_event_metadata = (
	event: Pick<AuditLogEventJson, 'event_type' | 'outcome' | 'metadata'>,
	options?: AssertAuditEventMetadataOptions
): void => {
	const schema = (
		options?.reject_unknown_keys ? closed_metadata_schemas : declared_metadata_schemas
	).get(event.event_type);
	if (!schema) return;
	const parsed = parse(schema, event.metadata);
	if (parsed.ok) return;
	assert.fail(
		`audit row ${event.event_type} (outcome=${event.outcome}) carries metadata outside its ` +
			`audit_metadata_schemas entry: ${JSON.stringify(event.metadata)} — ` +
			parsed.issues.map(format_issue).join('; ')
	);
};
