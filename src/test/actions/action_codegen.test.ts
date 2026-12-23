/**
 * Tests for action_codegen.ts — codegen utilities extracted from zzz.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import ts from 'typescript';
import {
	array,
	is,
	literal,
	nullable,
	number,
	object,
	optional,
	string,
	union,
	void as fuz_void
} from '@fuzdev/fuz_schema/schema.ts';

import {
	ImportBuilder,
	get_executor_phases,
	get_handler_return_type,
	generate_phase_handlers,
	generate_action_method_enums,
	generate_typed_action_event_alias,
	generate_action_specs_record,
	generate_action_inputs_outputs,
	generate_action_event_datas,
	generate_frontend_actions_api,
	generate_frontend_action_handlers,
	generate_backend_actions_api,
	compose_gen_file,
	create_namespace_qualifier,
	PROTOCOL_ACTION_METHODS,
	is_protocol_action_method
} from '#lib/actions/action_codegen.ts';
import { cell_get_action_spec, cell_list_action_spec } from '#lib/auth/cell_action_specs.ts';
import { cell_field_list_action_spec } from '#lib/auth/cell_field_action_specs.ts';
import { cell_member_list_action_spec } from '#lib/auth/cell_member_action_specs.ts';
import type { ActionSpecUnion } from '#lib/actions/action_spec.ts';
import { protocol_action_specs } from '#lib/actions/protocol.ts';
import * as room_specs_module from '#lib/actions/room_action_specs.ts';
import * as role_grant_notifications_module from '#lib/auth/role_grant_offer_notifications.ts';

// --- helpers ---

const create_rr = (initiator: 'frontend' | 'backend' | 'both'): ActionSpecUnion => ({
	method: 'thing_create',
	kind: 'request_response',
	initiator,
	auth: { account: 'required', actor: 'none' },
	side_effects: true,
	input: object({ name: string }),
	output: object({ id: string }),
	async: true,
	description: 'Create a thing'
});

const create_rn = (initiator: 'frontend' | 'backend' | 'both'): ActionSpecUnion => ({
	method: 'thing_created',
	kind: 'remote_notification',
	initiator,
	auth: null,
	side_effects: true,
	input: object({ id: string }),
	output: fuz_void,
	async: true,
	description: 'A thing was created'
});

const create_lc = (
	initiator: 'frontend' | 'backend' | 'both',
	async_: boolean = false
): ActionSpecUnion => ({
	method: 'toggle_menu',
	kind: 'local_call',
	initiator,
	auth: null,
	side_effects: false,
	input: literal(null),
	output: literal(null),
	async: async_,
	description: 'Toggle the menu'
});

// --- ImportBuilder ---

describe('ImportBuilder', () => {
	test('value import', () => {
		const b = new ImportBuilder();
		b.add('node:path', 'join');
		assert.strictEqual(b.build(), "import {join} from 'node:path';");
	});

	test('type import uses import type syntax', () => {
		const b = new ImportBuilder();
		b.add_type('./foo.ts', 'Foo');
		assert.strictEqual(b.build(), "import type {Foo} from './foo.ts';");
	});

	test('mixed value + type in same module', () => {
		const b = new ImportBuilder();
		b.add('./foo.ts', 'bar');
		b.add_type('./foo.ts', 'Baz');
		assert.strictEqual(b.build(), "import {bar, type Baz} from './foo.ts';");
	});

	test('multiple types sorted alphabetically', () => {
		const b = new ImportBuilder();
		b.add_types('./types.ts', 'Zebra', 'Apple', 'Mango');
		assert.strictEqual(b.build(), "import type {Apple, Mango, Zebra} from './types.ts';");
	});

	test('namespace import', () => {
		const b = new ImportBuilder();
		b.add('./specs.ts', '* as specs');
		assert.strictEqual(b.build(), "import * as specs from './specs.ts';");
	});

	test('a namespace import keeps the other imports of its module', () => {
		const b = new ImportBuilder();
		b.add_type('./specs.ts', 'Foo');
		b.add('./specs.ts', '* as specs');
		b.add('./specs.ts', 'bar');
		b.add('./specs.ts', '* as more');
		assert.deepStrictEqual(b.preview(), [
			"import * as specs from './specs.ts';",
			"import * as more from './specs.ts';",
			"import {bar, type Foo} from './specs.ts';"
		]);
	});

	test('a namespace import beside only types leaves them in an import type', () => {
		const b = new ImportBuilder();
		b.add('./specs.ts', '* as specs');
		b.add_type('./specs.ts', 'Foo');
		assert.deepStrictEqual(b.preview(), [
			"import * as specs from './specs.ts';",
			"import type {Foo} from './specs.ts';"
		]);
	});

	test('value import does not downgrade to type', () => {
		const b = new ImportBuilder();
		b.add('./foo.ts', 'Foo');
		b.add_type('./foo.ts', 'Foo');
		assert.strictEqual(b.build(), "import {Foo} from './foo.ts';");
	});

	test('build returns empty string with no imports', () => {
		const b = new ImportBuilder();
		assert.strictEqual(b.build(), '');
	});

	test('has_imports', () => {
		const b = new ImportBuilder();
		assert.ok(!b.has_imports());
		b.add('node:path', 'join');
		assert.ok(b.has_imports());
	});

	test('import_count', () => {
		const b = new ImportBuilder();
		b.add('./a.ts', 'a');
		b.add('./b.ts', 'b');
		assert.strictEqual(b.import_count, 2);
	});

	test('clear removes all imports', () => {
		const b = new ImportBuilder();
		b.add('node:path', 'join');
		b.clear();
		assert.ok(!b.has_imports());
	});

	test('preview returns same as build split by line', () => {
		const b = new ImportBuilder();
		b.add('node:path', 'join');
		b.add_type('./foo.ts', 'Foo');
		assert.deepStrictEqual(b.preview(), b.build().split('\n'));
	});
});

// --- get_executor_phases ---

describe('get_executor_phases', () => {
	describe('request_response', () => {
		test('frontend initiator — frontend executor gets send phases', () => {
			const phases = get_executor_phases(create_rr('frontend'), 'frontend');
			assert.ok(phases.includes('send_request'));
			assert.ok(phases.includes('receive_response'));
			assert.ok(phases.includes('send_error'));
			assert.ok(phases.includes('receive_error'));
			assert.ok(!phases.includes('receive_request'));
		});

		test('frontend initiator — backend executor gets receive phases', () => {
			const phases = get_executor_phases(create_rr('frontend'), 'backend');
			assert.ok(phases.includes('receive_request'));
			assert.ok(phases.includes('send_response'));
			assert.ok(!phases.includes('send_request'));
		});

		test('both initiator — both executors get all phases (deduplicated)', () => {
			const frontend_phases = get_executor_phases(create_rr('both'), 'frontend');
			const backend_phases = get_executor_phases(create_rr('both'), 'backend');
			// No duplicates
			assert.strictEqual(frontend_phases.length, new Set(frontend_phases).size);
			assert.strictEqual(backend_phases.length, new Set(backend_phases).size);
			// Both get the full set of 6 unique phases
			const all_rr_phases = new Set([
				'send_request',
				'receive_response',
				'send_error',
				'receive_error',
				'receive_request',
				'send_response'
			]);
			assert.deepStrictEqual(new Set(frontend_phases), all_rr_phases);
			assert.deepStrictEqual(new Set(backend_phases), all_rr_phases);
		});
	});

	describe('remote_notification', () => {
		test('backend initiator — backend gets send', () => {
			const phases = get_executor_phases(create_rn('backend'), 'backend');
			assert.ok(phases.includes('send'));
			assert.ok(!phases.includes('receive'));
		});

		test('backend initiator — frontend gets receive', () => {
			const phases = get_executor_phases(create_rn('backend'), 'frontend');
			assert.ok(phases.includes('receive'));
			assert.ok(!phases.includes('send'));
		});
	});

	describe('local_call', () => {
		test('frontend initiator — frontend gets execute', () => {
			const phases = get_executor_phases(create_lc('frontend'), 'frontend');
			assert.deepStrictEqual(phases, ['execute']);
		});

		test('frontend initiator — backend gets nothing (empty)', () => {
			const phases = get_executor_phases(create_lc('frontend'), 'backend');
			assert.deepStrictEqual(phases, []);
		});
	});
});

// --- FrontendActionsApi method signatures ---

/** The one method line `generate_frontend_actions_api` emits for `spec`. */
const api_signature = (
	spec: ActionSpecUnion,
	imports: ImportBuilder,
	options?: { sync_returns_value?: boolean; collections_path?: string }
): string => {
	const block = generate_frontend_actions_api([spec], imports, options);
	const lines = block.split('\n').filter((line) => line.startsWith('\t'));
	assert.strictEqual(lines.length, 1, block);
	return lines[0]!.slice(1);
};

describe('FrontendActionsApi method signature', () => {
	test('a spec only the backend initiates is left out', () => {
		const block = generate_frontend_actions_api(
			[create_rn('backend'), { ...create_rr('backend'), method: 'thing_refresh' }],
			new ImportBuilder()
		);
		assert.ok(block.includes('export interface FrontendActionsApi {}'), block);
		const kept = generate_frontend_actions_api(
			[create_rn('both'), create_rr('frontend')],
			new ImportBuilder()
		);
		assert.ok(kept.includes('\tthing_created: ('), kept);
		assert.ok(kept.includes('\tthing_create: ('), kept);
	});

	test('request_response — Promise<Result<...>> with options arg', () => {
		const imports = new ImportBuilder();
		const sig = api_signature(create_rr('frontend'), imports);
		assert.ok(sig.startsWith('thing_create: ('));
		assert.ok(sig.includes("input: ActionCallInputs['thing_create']"));
		assert.ok(sig.includes('options?: RpcClientCallOptions'));
		assert.ok(
			sig.includes(
				"Promise<Result<{value: ActionOutputs['thing_create']}, {error: JsonrpcErrorObject}>>"
			)
		);
		const built = imports.build();
		assert.ok(
			built.includes("import type {ActionCallInputs, ActionOutputs} from './action_collections.ts'")
		);
		assert.ok(
			built.includes(
				"import type {RpcClientCallOptions} from '@fuzdev/fuz_app/actions/rpc_client.ts'"
			)
		);
		assert.ok(built.includes("import type {Result} from '@fuzdev/fuz_util/result.ts'"));
		assert.ok(
			built.includes("import type {JsonrpcErrorObject} from '@fuzdev/fuz_app/http/jsonrpc.ts'")
		);
	});

	test('a handler-guarded method keeps its input required though its schema accepts {}', () => {
		for (const spec of [
			cell_get_action_spec,
			cell_field_list_action_spec,
			cell_member_list_action_spec
		]) {
			assert.ok(is(spec.input, {}), `${spec.method}: precondition`);
			const sig = api_signature(spec, new ImportBuilder());
			assert.ok(sig.includes(`input: ActionCallInputs['${spec.method}']`), sig);
		}
		// an all-optional input outside the list stays optional
		const sig = api_signature(cell_list_action_spec, new ImportBuilder());
		assert.ok(sig.includes("input?: ActionCallInputs['cell_list']"), sig);
	});

	test('remote_notification — Promise<Result<{value: void}>> with options arg', () => {
		// Regression pin: notifications previously emitted `=> void`, which
		// (a) lied about the runtime (`create_remote_notification_method`
		// returns a Promise) and (b) tripped `create_throwing_rpc_call`'s
		// generic constraint at every consumer call site. Notifications
		// must emit the same Promise<Result<...>> shape as request_response.
		const imports = new ImportBuilder();
		const sig = api_signature(create_rn('frontend'), imports);
		assert.ok(sig.startsWith('thing_created: ('));
		assert.ok(sig.includes("input: ActionCallInputs['thing_created']"));
		assert.ok(sig.includes('options?: RpcClientCallOptions'));
		assert.ok(
			sig.includes(
				"Promise<Result<{value: ActionOutputs['thing_created']}, {error: JsonrpcErrorObject}>>"
			)
		);
		// Must NOT regress to the old void shape.
		assert.ok(!/=>\s*void\s*;?$/.test(sig), `notification regressed to void: ${sig}`);
	});

	test('async local_call — Promise<Result<...>> with options arg', () => {
		const imports = new ImportBuilder();
		const sig = api_signature(create_lc('frontend', true), imports);
		assert.ok(sig.includes('options?: RpcClientCallOptions'));
		assert.ok(
			sig.includes(
				"Promise<Result<{value: ActionOutputs['toggle_menu']}, {error: JsonrpcErrorObject}>>"
			)
		);
	});

	test('sync local_call — direct value return, no options arg (default)', () => {
		// Sync + sync_returns_value=true (default) means the line emits only
		// `ActionOutputs['method']` — no Result wrap, no options arg. The leaf
		// must register only `ActionOutputs`; `RpcClientCallOptions`, `Result`,
		// and `JsonrpcErrorObject` would otherwise be dead imports.
		const imports = new ImportBuilder();
		const sig = api_signature(create_lc('frontend', false), imports);
		assert.ok(!sig.includes('options?: RpcClientCallOptions'));
		assert.ok(!sig.includes('Promise<'));
		assert.ok(sig.includes("ActionOutputs['toggle_menu']"));
		const built = imports.build();
		assert.ok(built.includes('ActionOutputs'));
		assert.ok(!built.includes('RpcClientCallOptions'));
		assert.ok(!built.includes('Result'));
		assert.ok(!built.includes('JsonrpcErrorObject'));
	});

	test('sync local_call — Result wrap when sync_returns_value: false', () => {
		const imports = new ImportBuilder();
		const sig = api_signature(create_lc('frontend', false), imports, {
			sync_returns_value: false
		});
		assert.ok(!sig.includes('options?: RpcClientCallOptions'));
		assert.ok(!sig.includes('Promise<'));
		assert.ok(
			sig.includes("Result<{value: ActionOutputs['toggle_menu']}, {error: JsonrpcErrorObject}>")
		);
		const built = imports.build();
		assert.ok(built.includes('Result'));
		assert.ok(built.includes('JsonrpcErrorObject'));
		// Sync returns no transport options.
		assert.ok(!built.includes('RpcClientCallOptions'));
	});

	test('null-input spec skips ActionCallInputs import', () => {
		// Spec with `input: literal(null)` emits `input?: void` and references no
		// ActionCallInputs slot — registering the import would produce a dead
		// `import type {ActionCallInputs}` on a consumer that has only null-input
		// methods.
		const imports = new ImportBuilder();
		const sig = api_signature(create_lc('frontend', false), imports);
		assert.ok(sig.includes('input?: void'));
		const built = imports.build();
		assert.ok(!built.includes('ActionCallInputs'));
	});

	// --- optional-input detection ---
	//
	// Probes both `undefined` (catches `optional(...)` wrappers) and `{}`
	// (catches all-optional-fields strict objects, the canonical
	// `object({acting: ActingActor})` audit-actor shape). Either passing flips
	// the emitted parameter to `input?:` so the caller can omit the argument
	// at the typed surface. Mirrors the dispatcher's HTTP convention
	// (`raw_params ?? {}` for non-void schemas), so the codegen tracks runtime
	// semantics.

	test('all-optional-fields strict object emits input?: (acting-only audit-actor shape)', () => {
		// Regression case for the audit-actor migration. Listing-style action
		// specs replaced a void input with `object({acting: ActingActor})` —
		// `acting` is an optional `Uuid`, so the strict object itself accepts
		// `{}` but not `undefined`. The earlier `undefined`-only probe missed
		// this and emitted `input:` (required), breaking nullary call sites in
		// tx's `AdminRpcApi`.
		const imports = new ImportBuilder();
		const spec: ActionSpecUnion = {
			method: 'admin_account_list',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'required', actor: 'none' },
			side_effects: false,
			input: object({ acting: optional(string) }),
			output: object({ accounts: array(string) }),
			async: true,
			description: 'List all accounts.'
		};
		const sig = api_signature(spec, imports);
		assert.ok(
			sig.includes("input?: ActionCallInputs['admin_account_list']"),
			`expected optional input, got: ${sig}`
		);
	});

	test('all-nullish-fields strict object emits input?: (audit-log filter shape)', () => {
		// `object({a: optional(nullable(string)), b: optional(nullable(number))})`
		// is the audit-log / role_grant-history filter shape. Every field is
		// nullish, so `{}` parses cleanly. Same ergonomic flip as the
		// acting-only case above.
		const imports = new ImportBuilder();
		const spec: ActionSpecUnion = {
			method: 'audit_log_list',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'required', actor: 'none' },
			side_effects: false,
			input: object({
				event_type: optional(nullable(string)),
				limit: optional(nullable(number))
			}),
			output: object({ events: array(string) }),
			async: true,
			description: 'List audit log events.'
		};
		const sig = api_signature(spec, imports);
		assert.ok(
			sig.includes("input?: ActionCallInputs['audit_log_list']"),
			`expected optional input, got: ${sig}`
		);
	});

	test('strict object with required field stays required (mixed required + optional)', () => {
		// Regression guard: the relaxation must not flip schemas that require
		// at least one field. `object({account_id: ..., acting: ...})`
		// is the admin_session_revoke_all shape — `account_id` is required, so
		// `{}` does not parse, and the typed surface must keep `input:`.
		const imports = new ImportBuilder();
		const spec: ActionSpecUnion = {
			method: 'admin_session_revoke_all',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'required', actor: 'none' },
			side_effects: true,
			input: object({
				account_id: string,
				acting: optional(string)
			}),
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Revoke all sessions for an account.'
		};
		const sig = api_signature(spec, imports);
		assert.ok(
			sig.includes("input: ActionCallInputs['admin_session_revoke_all']"),
			`expected required input, got: ${sig}`
		);
		// Belt-and-suspenders — must NOT emit the optional shape.
		assert.ok(
			!sig.includes("input?: ActionCallInputs['admin_session_revoke_all']"),
			`expected required input, got optional: ${sig}`
		);
	});

	test('optional(object(...)) wrapper still emits input?: (existing probe)', () => {
		// The pre-relaxation probe (`undefined` only) caught wrapper
		// shapes; this test pins that the OR-extended probe still does.
		const imports = new ImportBuilder();
		const spec: ActionSpecUnion = {
			method: 'wrapped_input',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'required', actor: 'none' },
			side_effects: false,
			input: optional(object({ account_id: string })),
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Wrapped optional input.'
		};
		const sig = api_signature(spec, imports);
		assert.ok(
			sig.includes("input?: ActionCallInputs['wrapped_input']"),
			`expected optional input, got: ${sig}`
		);
	});

	test('custom collections_path threads through', () => {
		const imports = new ImportBuilder();
		api_signature(create_rr('frontend'), imports, {
			collections_path: './my_collections.ts'
		});
		const built = imports.build();
		assert.ok(built.includes("from './my_collections.ts'"));
	});
});

// --- generate_phase_handlers ---

describe('generate_phase_handlers', () => {
	test('returns empty string for empty phases', () => {
		const imports = new ImportBuilder();
		// frontend local_call on backend executor → no phases. Wrappers
		// compose with `.filter(Boolean)`, so emitting '' drops the row from
		// the typed handler map (rather than emitting a useless `?: never`
		// for a method that doesn't belong on this side).
		const result = generate_phase_handlers(create_lc('frontend'), 'backend', imports);
		assert.strictEqual(result, '');
		assert.ok(!imports.has_imports());
	});

	test('generates handler definitions for frontend executor', () => {
		const imports = new ImportBuilder();
		const result = generate_phase_handlers(create_rr('frontend'), 'frontend', imports);
		assert.ok(result.startsWith('thing_create?: {'));
		assert.ok(result.includes('send_request'));
		assert.ok(result.includes('receive_response'));
		assert.ok(result.includes('ActionEvent'));
		// No environment type in generated output
		assert.ok(!result.includes('Frontend'));
		// Verify imports were added
		const built = imports.build();
		assert.ok(built.includes('ActionEvent'));
		assert.ok(!built.includes('Frontend'));
		assert.ok(built.includes('@fuzdev/fuz_app/actions/action_event.ts'));
	});

	test('generates handler definitions for backend executor', () => {
		const imports = new ImportBuilder();
		const result = generate_phase_handlers(create_rr('frontend'), 'backend', imports);
		assert.ok(result.includes('receive_request'));
		assert.ok(result.includes('send_response'));
		// No environment type in generated output
		assert.ok(!result.includes('Backend'));
		// Verify imports were added
		const built = imports.build();
		assert.ok(built.includes('@fuzdev/fuz_app/actions/action_event.ts'));
		assert.ok(!built.includes('Backend'));
	});

	test('local_call frontend executor generates execute handler', () => {
		const imports = new ImportBuilder();
		const result = generate_phase_handlers(create_lc('frontend'), 'frontend', imports);
		assert.ok(result.includes('execute'));
		assert.ok(result.includes('toggle_menu'));
	});
});

// --- get_handler_return_type ---

describe('get_handler_return_type', () => {
	test('receive_request returns ActionOutputs union type', () => {
		const imports = new ImportBuilder();
		const result = get_handler_return_type(
			create_rr('frontend'),
			'receive_request',
			imports,
			'./action_collections.ts'
		);
		assert.ok(result.includes("ActionOutputs['thing_create']"));
		assert.ok(result.includes('Promise'));
	});

	test('receive_request adds ActionOutputs import', () => {
		const imports = new ImportBuilder();
		get_handler_return_type(
			create_rr('frontend'),
			'receive_request',
			imports,
			'./action_collections.ts'
		);
		assert.ok(imports.has_imports());
	});

	test('local_call execute with async returns union type', () => {
		const imports = new ImportBuilder();
		const result = get_handler_return_type(
			create_lc('frontend', true),
			'execute',
			imports,
			'./action_collections.ts'
		);
		assert.ok(result.includes("ActionOutputs['toggle_menu']"));
		assert.ok(result.includes('Promise'));
	});

	test('local_call execute without async returns direct type', () => {
		const imports = new ImportBuilder();
		const result = get_handler_return_type(
			create_lc('frontend', false),
			'execute',
			imports,
			'./action_collections.ts'
		);
		assert.ok(result.includes("ActionOutputs['toggle_menu']"));
		assert.ok(!result.includes('Promise'));
	});

	test('other phases return void', () => {
		const imports = new ImportBuilder();
		const result = get_handler_return_type(
			create_rr('frontend'),
			'send_request',
			imports,
			'./action_collections.ts'
		);
		assert.strictEqual(result, 'void | Promise<void>');
	});
});

// --- High-level codegen helpers ---------------------------------------------

/**
 * Fixture spec set spanning every discriminator the high-level helpers branch
 * on: kind × initiator × (sync/async) — keeps the helper tests independent
 * of any one consumer's spec list while still exercising every code path.
 */
const fixture_specs: ReadonlyArray<ActionSpecUnion> = [
	{
		method: 'heartbeat',
		kind: 'request_response',
		initiator: 'both',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: object({}),
		output: object({}),
		async: true,
		description: 'Liveness probe.'
	},
	{
		method: 'cancel',
		kind: 'remote_notification',
		initiator: 'frontend',
		auth: null,
		side_effects: true,
		input: object({ request_id: union([string, number]) }),
		output: fuz_void,
		async: true,
		description: 'Cancel a pending request.'
	},
	{
		method: 'thing_create',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: true,
		input: object({ name: string }),
		output: object({ id: string }),
		async: true,
		description: 'Create a thing.'
	},
	{
		method: 'thing_changed',
		kind: 'remote_notification',
		initiator: 'backend',
		auth: null,
		side_effects: true,
		input: object({ id: string }),
		output: fuz_void,
		async: true,
		description: 'A thing changed on the server.'
	},
	{
		method: 'menu_toggle',
		kind: 'local_call',
		initiator: 'frontend',
		auth: null,
		side_effects: false,
		input: literal(null),
		output: literal(null),
		async: false,
		description: 'Toggle the main menu.'
	}
];

describe('PROTOCOL_ACTION_METHODS', () => {
	test('is the readonly tuple of fuz_app protocol actions', () => {
		assert.deepStrictEqual([...PROTOCOL_ACTION_METHODS], ['heartbeat', 'cancel', 'peer/ping']);
	});

	// Drift guard: the static method-name set (drives the codegen filter, the
	// `ProtocolActionMethod` literal type, and the WS-endpoint surface invariant)
	// must match the runtime `protocol_action_specs` bundle (drives the binary's
	// manifest-exclusion filter). Adding a protocol action to one and not the
	// other would silently break the cross-impl manifest parity / codegen.
	test('matches the runtime protocol_action_specs bundle (no drift)', () => {
		assert.deepStrictEqual(
			[...PROTOCOL_ACTION_METHODS].sort(),
			protocol_action_specs.map((spec) => spec.method).sort()
		);
	});
});

describe('is_protocol_action_method', () => {
	test('matches every member of PROTOCOL_ACTION_METHODS', () => {
		for (const method of PROTOCOL_ACTION_METHODS) {
			assert.ok(is_protocol_action_method(method));
		}
	});

	test('rejects non-protocol-action method names', () => {
		assert.ok(!is_protocol_action_method('thing_create'));
		assert.ok(!is_protocol_action_method(''));
		assert.ok(!is_protocol_action_method('Heartbeat')); // case-sensitive
	});

	test('reads cleanly as a predicate without `as never` casts', () => {
		// Pin against regression to the `as never` workaround pattern. The
		// helpers default-exclude protocol actions, so this predicate is now
		// primarily for consumer code paths that handle a spec list directly.
		const protocol_specs = fixture_specs.filter((s) => is_protocol_action_method(s.method));
		const consumer_specs = fixture_specs.filter((s) => !is_protocol_action_method(s.method));
		assert.deepStrictEqual(protocol_specs.map((s) => s.method).sort(), ['cancel', 'heartbeat']);
		assert.ok(consumer_specs.every((s) => !is_protocol_action_method(s.method)));
	});
});

describe('generate_action_method_enums', () => {
	test('emits all nine enums by default', () => {
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(fixture_specs, imports);
		// Each enum const + matching `type` alias, one per `ActionMethodEnumKind`.
		for (const name of [
			'ActionMethod',
			'RequestResponseActionMethod',
			'RemoteNotificationActionMethod',
			'LocalCallActionMethod',
			'FrontendActionMethod',
			'BackendActionMethod',
			'BackendRequestResponseMethod'
		]) {
			assert.ok(result.includes(`export const ${name} = literals([`), `missing const ${name}`);
			assert.ok(
				result.includes(`export type ${name} = Infer<typeof ${name}>;`),
				`missing type ${name}`
			);
		}
		// FrontendRequestResponseMethod and BroadcastActionMethod are kind-narrow;
		// fixture_specs has no backend-initiated request_response and the only
		// backend-initiated remote_notification is `thing_changed` — so the
		// broadcast enum exists but FrontendRequestResponseMethod is empty
		// (skipped). Pin both behaviors.
		assert.ok(result.includes('export const BroadcastActionMethod = literals(['));
		assert.ok(!result.includes('export const FrontendRequestResponseMethod'));
		// Registers the fuz_schema import on the builder, and nothing else.
		const built = imports.build();
		assert.strictEqual(built, "import {literals, type Infer} from '@fuzdev/fuz_schema/schema.ts';");
	});

	test('BackendRequestResponseMethod selects request_response specs the backend handles', () => {
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(fixture_specs, imports, {
			emit: new Set(['backend_handled'])
		});
		const section = result.slice(
			result.indexOf('export const BackendRequestResponseMethod'),
			result.indexOf('export type BackendRequestResponseMethod')
		);
		// thing_create: request_response + initiator: 'frontend' → backend handles.
		assert.ok(section.includes("'thing_create'"));
		// thing_changed: remote_notification → not in this set.
		assert.ok(!section.includes("'thing_changed'"));
		// menu_toggle: local_call → not in this set.
		assert.ok(!section.includes("'menu_toggle'"));
	});

	test('BroadcastActionMethod excludes streams targets', () => {
		// Pin the new filter: the parent action declaring `streams: '<method>'`
		// causes the named method to be excluded from the broadcast set.
		const specs: ReadonlyArray<ActionSpecUnion> = [
			{
				method: 'completion_create',
				kind: 'request_response',
				initiator: 'frontend',
				auth: { account: 'required', actor: 'none' },
				side_effects: true,
				input: object({}),
				output: object({}),
				async: true,
				description: 'create',
				streams: 'completion_progress'
			},
			{
				method: 'completion_progress',
				kind: 'remote_notification',
				initiator: 'backend',
				auth: null,
				side_effects: true,
				input: object({}),
				output: fuz_void,
				async: true,
				description: 'progress'
			},
			{
				method: 'filer_change',
				kind: 'remote_notification',
				initiator: 'backend',
				auth: null,
				side_effects: true,
				input: object({}),
				output: fuz_void,
				async: true,
				description: 'change'
			}
		];
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(specs, imports, {
			emit: new Set(['broadcast'])
		});
		assert.ok(result.includes("'filer_change'"));
		assert.ok(!result.includes("'completion_progress'"));
	});

	test('correctly partitions methods by kind (protocol actions filtered by default)', () => {
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(fixture_specs, imports);

		// `RequestResponseActionMethod` contains thing_create only — heartbeat
		// (protocol action) is filtered out by default.
		const rr_section = result.slice(
			result.indexOf('export const RequestResponseActionMethod'),
			result.indexOf('export type RequestResponseActionMethod')
		);
		assert.ok(rr_section.includes("'thing_create'"));
		assert.ok(!rr_section.includes("'heartbeat'"));
		assert.ok(!rr_section.includes("'cancel'"));
		assert.ok(!rr_section.includes("'menu_toggle'"));

		// `RemoteNotificationActionMethod` contains thing_changed only —
		// cancel (protocol action) is filtered out by default.
		const rn_section = result.slice(
			result.indexOf('export const RemoteNotificationActionMethod'),
			result.indexOf('export type RemoteNotificationActionMethod')
		);
		assert.ok(rn_section.includes("'thing_changed'"));
		assert.ok(!rn_section.includes("'cancel'"));
		assert.ok(!rn_section.includes("'thing_create'"));
	});

	test('include_protocol_actions: true retains heartbeat + cancel', () => {
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(fixture_specs, imports, {
			include_protocol_actions: true
		});
		const rr_section = result.slice(
			result.indexOf('export const RequestResponseActionMethod'),
			result.indexOf('export type RequestResponseActionMethod')
		);
		assert.ok(rr_section.includes("'heartbeat'"));
		assert.ok(rr_section.includes("'thing_create'"));
		const rn_section = result.slice(
			result.indexOf('export const RemoteNotificationActionMethod'),
			result.indexOf('export type RemoteNotificationActionMethod')
		);
		assert.ok(rn_section.includes("'cancel'"));
		assert.ok(rn_section.includes("'thing_changed'"));
	});

	test('emit option restricts to a subset', () => {
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(fixture_specs, imports, {
			emit: new Set(['all', 'request_response'])
		});
		assert.ok(result.includes('export const ActionMethod'));
		assert.ok(result.includes('export const RequestResponseActionMethod'));
		assert.ok(!result.includes('export const RemoteNotificationActionMethod'));
		assert.ok(!result.includes('export const FrontendActionMethod'));
		assert.ok(!result.includes('export const BackendActionMethod'));
	});

	test('skips empty kinds rather than emitting `literals([])`', () => {
		// Spec set with no local_call + no remote_notification → those enums
		// would be `literals([])`, which types as `never`.
		const only_rr: ReadonlyArray<ActionSpecUnion> = [create_rr('frontend')];
		const imports = new ImportBuilder();
		const result = generate_action_method_enums(only_rr, imports);

		assert.ok(result.includes('export const ActionMethod'));
		assert.ok(result.includes('export const RequestResponseActionMethod'));
		assert.ok(!result.includes('export const RemoteNotificationActionMethod'));
		assert.ok(!result.includes('export const LocalCallActionMethod'));
		// No `literals([\n\n])` artifact anywhere.
		assert.ok(!/literals\(\[\s*\]\)/.test(result));
	});

	test('empty specs emits nothing and adds no import', () => {
		// Defensive: every block ends up empty → helper returns '' and skips
		// the fuz_schema import so callers do not emit a dead import line.
		const imports = new ImportBuilder();
		const result = generate_action_method_enums([], imports);
		assert.strictEqual(result, '');
		assert.ok(!imports.has_imports());
	});
});

describe('generate_typed_action_event_alias', () => {
	test('emits the fixed-shape alias and registers all imports', () => {
		const imports = new ImportBuilder();
		const result = generate_typed_action_event_alias(imports);

		assert.ok(result.includes('type TypedActionEvent<'));
		assert.ok(result.includes('TMethod extends ActionMethod'));
		assert.ok(result.includes('TPhase extends ActionEventPhase'));
		assert.ok(result.includes('TStep extends ActionEventStep'));
		assert.ok(result.includes('& {readonly data: ActionEventDatas[TMethod]};'));

		const built = imports.build();
		assert.ok(built.includes('@fuzdev/fuz_app/actions/action_event.ts'));
		assert.ok(built.includes('@fuzdev/fuz_app/actions/action_spec.ts'));
		assert.ok(built.includes('@fuzdev/fuz_app/actions/action_event_types.ts'));
		assert.ok(built.includes('./action_collections.ts'));
		assert.ok(built.includes('./action_metatypes.ts'));
		assert.ok(built.includes('ActionMethod'));
	});

	test('honors collections_path and metatypes_path overrides', () => {
		const imports = new ImportBuilder();
		generate_typed_action_event_alias(imports, {
			collections_path: '../gen/collections.ts',
			metatypes_path: '../gen/metatypes.ts'
		});
		const built = imports.build();
		assert.ok(built.includes("from '../gen/collections.ts'"));
		assert.ok(built.includes("from '../gen/metatypes.ts'"));
		assert.ok(!built.includes("from './action_collections.ts'"));
		assert.ok(!built.includes("from './action_metatypes.ts'"));
	});
});

describe('generate_action_specs_record', () => {
	test('emits ActionSpecs const + type + action_specs array (protocol actions filtered)', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record(fixture_specs, imports);

		assert.ok(result.includes('export const ActionSpecs: ActionSpecs = {'));
		assert.ok(result.includes('export type ActionSpecs = {'));
		assert.ok(
			result.includes(
				'export const action_specs: Array<ActionSpecUnion> = Object.values(ActionSpecs);'
			)
		);
		// Per-spec value entries — protocol actions (heartbeat, cancel) excluded by default.
		assert.ok(result.includes('thing_create: specs.thing_create_action_spec,'));
		assert.ok(result.includes('thing_changed: specs.thing_changed_action_spec,'));
		assert.ok(result.includes('menu_toggle: specs.menu_toggle_action_spec,'));
		assert.ok(!result.includes('heartbeat: specs.heartbeat_action_spec,'));
		assert.ok(!result.includes('cancel: specs.cancel_action_spec,'));
		// Per-spec type entries.
		assert.ok(result.includes('\treadonly thing_create: typeof specs.thing_create_action_spec;'));
		// Imports the `* as specs` namespace + ActionSpecUnion type.
		const built = imports.build();
		assert.ok(built.includes("import * as specs from './action_specs.ts';"));
		assert.ok(built.includes('ActionSpecUnion'));
	});

	test('declares the const as its type, so its declaration never spells out the specs', () => {
		for (const specs of [fixture_specs, []]) {
			const imports = new ImportBuilder();
			const block = generate_action_specs_record(specs, imports);
			// an unannotated const fails `isolatedDeclarations`, and under `declaration: true`
			// its inferred type is written out in full, TS7056 for a long enough spec list
			const { outputText, diagnostics } = ts.transpileDeclaration(
				`${imports.build()}\n\n${block}\n`,
				{ reportDiagnostics: true }
			);
			assert.deepEqual(
				diagnostics?.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
				[]
			);
			assert.include(outputText, 'export declare const ActionSpecs: ActionSpecs;');
		}
		const result = generate_action_specs_record(fixture_specs, new ImportBuilder());
		assert.notInclude(result, 'as const');
		// readonly as the `as const` literal it replaces was
		const members = result
			.slice(result.indexOf('export type ActionSpecs = {'))
			.split('\n')
			.filter((line) => line.startsWith('\t'));
		assert.ok(members.length > 0);
		for (const line of members) assert.ok(line.startsWith('\treadonly '), line);
	});

	test('keeps `Object.values(ActionSpecs)` typed, so `action_specs` checks every spec', () => {
		// over an interface, which has no implicit index signature, `Object.values` is `any[]`
		// and a spec of an invalid `kind` would compile into `action_specs`
		const spec = fixture_specs.find((s) => s.method === 'thing_create');
		assert.ok(spec);
		const { method } = spec;
		const check = (kind: string): Array<string> => {
			const block = generate_action_specs_record([spec], new ImportBuilder(), {
				qualify_spec: (s) => `local_${s.method}`
			});
			const source = `type ActionSpecUnion = {
	method: string;
	kind: 'request_response' | 'remote_notification' | 'local_call';
};
const local_${method} = {method: '${method}', kind: '${kind}'} as const;

${block}
`;
			const file_name = '/action_specs_probe.ts';
			const options: ts.CompilerOptions = {
				strict: true,
				noEmit: true,
				target: ts.ScriptTarget.ES2022,
				lib: ['lib.es2022.d.ts']
			};
			const host = ts.createCompilerHost(options);
			const get_source_file = host.getSourceFile.bind(host);
			host.getSourceFile = (name, version, ...rest) =>
				name === file_name
					? ts.createSourceFile(name, source, version)
					: get_source_file(name, version, ...rest);
			const file_exists = host.fileExists.bind(host);
			host.fileExists = (name) => name === file_name || file_exists(name);
			const program = ts.createProgram([file_name], options, host);
			return ts
				.getPreEmitDiagnostics(program, program.getSourceFile(file_name))
				.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
		};
		assert.deepEqual(check('request_response'), []);
		const diagnostics = check('not_a_kind');
		assert.strictEqual(diagnostics.length, 1, diagnostics.join('\n'));
		assert.include(diagnostics[0], `'"not_a_kind"' is not assignable`);
	});

	test('include_protocol_actions: true retains heartbeat + cancel', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record(fixture_specs, imports, {
			include_protocol_actions: true
		});
		assert.ok(result.includes('heartbeat: specs.heartbeat_action_spec,'));
		assert.ok(result.includes('cancel: specs.cancel_action_spec,'));
	});

	test('honors specs_module override', () => {
		const imports = new ImportBuilder();
		// Pick a non-protocol-action spec — protocol actions are filtered by default and
		// would short-circuit the helper before the `* as specs` import is added.
		const consumer_specs = fixture_specs.filter((s) => !is_protocol_action_method(s.method));
		generate_action_specs_record(consumer_specs.slice(0, 1), imports, {
			specs_module: '../shared/action_specs.ts'
		});
		assert.ok(imports.build().includes("import * as specs from '../shared/action_specs.ts';"));
	});
});

describe('generate_action_inputs_outputs', () => {
	test('emits the input, call-input and output interfaces, no runtime consts; protocol actions filtered', () => {
		const imports = new ImportBuilder();
		const result = generate_action_inputs_outputs(fixture_specs, imports);

		assert.ok(result.includes('export interface ActionInputs {'));
		assert.ok(result.includes('export interface ActionCallInputs {'));
		assert.ok(result.includes('export interface ActionOutputs {'));
		// types only: a const's inferred type is written out whole in a declaration file
		assert.ok(!result.includes('export const'));

		// `Infer` interface entries — protocol actions filtered out by default.
		assert.ok(result.includes('thing_create: Infer<typeof specs.thing_create_action_spec.input>;'));
		assert.ok(!result.includes('heartbeat: Infer<typeof specs.heartbeat_action_spec.input>;'));

		// `ActionCallInputs` types each input as the caller passes it.
		assert.ok(result.includes('export interface ActionCallInputs {'));
		assert.ok(
			result.includes('thing_create: InferInput<typeof specs.thing_create_action_spec.input>;')
		);
		assert.ok(!result.includes('heartbeat: InferInput<typeof specs.heartbeat_action_spec.input>;'));

		// Registers the `Infer` + `InferInput` + namespace imports.
		const built = imports.build();
		assert.ok(
			built.includes("import type {Infer, InferInput} from '@fuzdev/fuz_schema/schema.ts';")
		);
		assert.ok(built.includes("import * as specs from './action_specs.ts';"));
	});

	test('include_protocol_actions: true retains heartbeat + cancel', () => {
		const imports = new ImportBuilder();
		const result = generate_action_inputs_outputs(fixture_specs, imports, {
			include_protocol_actions: true
		});
		assert.ok(result.includes('heartbeat: Infer<typeof specs.heartbeat_action_spec.input>;'));
		assert.ok(result.includes('cancel: Infer<typeof specs.cancel_action_spec.input>;'));
	});
});

describe('generate_action_event_datas', () => {
	test('selects per-kind data type and parametrizes correctly (protocol actions filtered)', () => {
		const imports = new ImportBuilder();
		const result = generate_action_event_datas(fixture_specs, imports);

		assert.ok(result.includes('export interface ActionEventDatas {'));

		// request_response → 3-arg variant. thing_create stays; heartbeat (protocol action) filtered.
		assert.ok(
			result.includes(
				"thing_create: ActionEventRequestResponseData<'thing_create', ActionInputs['thing_create'], ActionOutputs['thing_create']>;"
			)
		);
		assert.ok(!result.includes("'heartbeat',"));
		assert.ok(!result.includes('heartbeat: ActionEvent'));

		// remote_notification → 2-arg variant (no output). cancel (protocol action) filtered.
		assert.ok(
			result.includes(
				"thing_changed: ActionEventRemoteNotificationData<'thing_changed', ActionInputs['thing_changed']>;"
			)
		);
		assert.ok(!result.includes('cancel: ActionEvent'));

		// local_call → 3-arg variant.
		assert.ok(
			result.includes(
				"menu_toggle: ActionEventLocalCallData<'menu_toggle', ActionInputs['menu_toggle'], ActionOutputs['menu_toggle']>;"
			)
		);

		// Imports the three data types (deduped by ImportBuilder).
		const built = imports.build();
		assert.ok(built.includes('ActionEventRequestResponseData'));
		assert.ok(built.includes('ActionEventRemoteNotificationData'));
		assert.ok(built.includes('ActionEventLocalCallData'));
	});

	test('default (same_file: true) does not import ActionInputs/ActionOutputs', () => {
		// Same-file convention: when ActionEventDatas is emitted into the same
		// module as ActionInputs/ActionOutputs (the zzz pattern), no import is
		// needed because they are in scope locally.
		const imports = new ImportBuilder();
		generate_action_event_datas(fixture_specs, imports);
		const built = imports.build();
		assert.ok(!built.includes('ActionInputs'));
		assert.ok(!built.includes('ActionOutputs'));
	});

	test('same_file: false adds ActionInputs/ActionOutputs imports from collections_path', () => {
		const imports = new ImportBuilder();
		generate_action_event_datas(fixture_specs, imports, {
			same_file: false,
			collections_path: '../gen/collections.ts'
		});
		const built = imports.build();
		assert.ok(built.includes("from '../gen/collections.ts'"));
		assert.ok(built.includes('ActionInputs'));
		assert.ok(built.includes('ActionOutputs'));
	});

	test('same_file: false defaults collections_path to ./action_collections.ts', () => {
		const imports = new ImportBuilder();
		generate_action_event_datas(fixture_specs, imports, { same_file: false });
		const built = imports.build();
		assert.ok(built.includes("from './action_collections.ts'"));
		assert.ok(built.includes('ActionInputs'));
		assert.ok(built.includes('ActionOutputs'));
	});

	test('collections_path alone (same_file omitted) is a no-op', () => {
		// Regression pin for the new semantic: same_file controls whether the
		// import happens; collections_path is just the path. Setting
		// collections_path with same_file omitted (default true) must NOT add
		// the import — replaces the prior surprising omit-vs-default behavior
		// where passing the literal default added an import that omitting
		// suppressed.
		const imports = new ImportBuilder();
		generate_action_event_datas(fixture_specs, imports, {
			collections_path: '../gen/collections.ts'
		});
		const built = imports.build();
		assert.ok(!built.includes('ActionInputs'));
		assert.ok(!built.includes('ActionOutputs'));
	});
});

describe('generate_frontend_actions_api', () => {
	test('emits FrontendActionsApi with one method signature per spec; protocol actions filtered by default', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api(fixture_specs, imports);

		// Fixed interface name — symmetric counterpart of BackendActionsApi.
		assert.ok(result.includes('export interface FrontendActionsApi {'));
		assert.ok(!result.includes('export interface ActionsApi'));
		// request_response: signature with options + Promise<Result>.
		assert.ok(
			result.includes(
				"thing_create: (input: ActionCallInputs['thing_create'], options?: RpcClientCallOptions)"
			)
		);
		// sync local_call: direct return, no options.
		assert.ok(result.includes("menu_toggle: (input?: void) => ActionOutputs['menu_toggle'];"));
		// Composables filtered out by default.
		assert.ok(!result.includes('heartbeat:'));
		assert.ok(!result.includes('cancel:'));
		// Required imports.
		const built = imports.build();
		assert.ok(built.includes('Result'));
		assert.ok(built.includes('JsonrpcErrorObject'));
		assert.ok(built.includes('RpcClientCallOptions'));
		assert.ok(built.includes('ActionCallInputs'));
		assert.ok(built.includes('ActionOutputs'));
	});

	test('include_protocol_actions: true retains heartbeat + cancel', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api(fixture_specs, imports, {
			include_protocol_actions: true
		});
		// heartbeat's input is `void`, which takes `undefined`, so the emitted
		// parameter is `input?:` — the protocol-action fixture's canonical "no
		// meaningful input" case
		assert.ok(
			result.includes(
				"heartbeat: (input?: ActionCallInputs['heartbeat'], options?: RpcClientCallOptions)"
			)
		);
		assert.ok(result.includes('cancel:'));
	});

	test('method_filter runs on top of the protocol-action filter', () => {
		// Verifies composition: protocol actions removed first, then method_filter
		// narrows the consumer-owned remainder.
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api(fixture_specs, imports, {
			method_filter: (s) => s.kind === 'request_response'
		});
		assert.ok(result.includes('thing_create:'));
		assert.ok(!result.includes('heartbeat:')); // protocol-action filter
		assert.ok(!result.includes('cancel:'));
		assert.ok(!result.includes('menu_toggle:')); // method_filter
		assert.ok(!result.includes('thing_changed:'));
	});
});

describe('generate_frontend_action_handlers', () => {
	test('emits FrontendActionHandlers with per-spec phase blocks', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_action_handlers(fixture_specs, imports);

		assert.ok(result.includes('export interface FrontendActionHandlers {'));
		// frontend executor on a 'frontend' rr spec → send_request, receive_response, send_error, receive_error.
		assert.ok(result.includes('thing_create?: {'));
		assert.ok(result.includes('send_request?:'));
		assert.ok(result.includes('receive_response?:'));
		// frontend executor on a 'backend' rn spec → receive only.
		assert.ok(result.includes('thing_changed?: {'));
		assert.ok(result.includes('receive?:'));
		// Wraps with the TypedActionEvent action_event_type — does NOT register the
		// default ActionEvent import.
		assert.ok(result.includes('TypedActionEvent<'));
		const built = imports.build();
		assert.ok(!built.includes('import type {ActionEvent}'));
	});

	test('honors collections_path option for the ActionOutputs side-effect import', () => {
		const imports = new ImportBuilder();
		generate_frontend_action_handlers(fixture_specs, imports, {
			collections_path: '../gen/action_collections.ts'
		});
		assert.ok(imports.build().includes("from '../gen/action_collections.ts'"));
	});
});

describe('generate_backend_actions_api', () => {
	test('filters to backend-initiated remote_notification specs', () => {
		const imports = new ImportBuilder();
		const result = generate_backend_actions_api(fixture_specs, imports);

		assert.ok(result.includes('export interface BackendActionsApi {'));
		// thing_changed (remote_notification, backend initiator) is in.
		assert.ok(
			result.includes("thing_changed: (input: ActionCallInputs['thing_changed']) => Promise<void>;")
		);
		// cancel (remote_notification, frontend initiator) is OUT.
		assert.ok(!result.includes('cancel:'));
		// thing_create (request_response) is OUT.
		assert.ok(!result.includes('thing_create:'));
		// menu_toggle (local_call) is OUT.
		assert.ok(!result.includes('menu_toggle:'));

		// Emits the broadcast_action_specs runtime array alongside the interface.
		assert.ok(
			result.includes('export const broadcast_action_specs: ReadonlyArray<ActionSpecUnion> = [')
		);
		assert.ok(result.includes('specs.thing_changed_action_spec,'));
		assert.ok(!result.includes('specs.cancel_action_spec,'));

		// Adds the namespace + collections + ActionSpecUnion imports automatically.
		const built = imports.build();
		assert.ok(built.includes("import * as specs from './action_specs.ts';"));
		assert.ok(built.includes("from './action_collections.ts'"));
		assert.ok(built.includes('ActionCallInputs'));
		assert.ok(built.includes('ActionSpecUnion'));
	});

	test('returns empty interface body and array when no specs match; skips dead imports', () => {
		const imports = new ImportBuilder();
		const only_rr: ReadonlyArray<ActionSpecUnion> = [create_rr('frontend')];
		const result = generate_backend_actions_api(only_rr, imports);

		assert.ok(result.includes('export interface BackendActionsApi {}'));
		assert.ok(
			result.includes('export const broadcast_action_specs: ReadonlyArray<ActionSpecUnion> = [];')
		);
		// Dead-import skip: only `ActionSpecUnion` is referenced; `* as specs`
		// and `ActionInputs` would have nothing to reference.
		const built = imports.build();
		assert.ok(built.includes('ActionSpecUnion'));
		assert.ok(!built.includes('* as specs'));
		assert.ok(!built.includes('ActionInputs'));
	});

	test('honors specs_module and collections_path overrides', () => {
		const imports = new ImportBuilder();
		generate_backend_actions_api(fixture_specs, imports, {
			specs_module: '../shared/action_specs.ts',
			collections_path: '../gen/collections.ts'
		});
		const built = imports.build();
		assert.ok(built.includes("import * as specs from '../shared/action_specs.ts';"));
		assert.ok(built.includes("from '../gen/collections.ts'"));
	});
});

// --- qualify_spec — multi-source consumer support ---------------------------
//
// Multi-source consumers (tx, visiones) stitch local specs together with
// upstream `all_*_action_specs` arrays from fuz_app. Each spec resolves to
// a different namespace at codegen time, so the helpers' default
// `* as specs` import doesn't cover every method. `qualify_spec?` lets the
// consumer return a per-spec qualified identifier and manage its own
// namespace imports; the helper skips the default `* as specs` import.

describe('qualify_spec', () => {
	// tx-style mapping: thing_* lives locally, the rest comes from a shared
	// upstream namespace. Returns the bare spec identifier; the helpers
	// append `.input` / `.output` themselves where applicable.
	const ns_for = (method: string): string =>
		method.startsWith('thing') || method === 'menu_toggle' ? 'local_specs' : 'shared_specs';
	const qualify_spec = (s: ActionSpecUnion): string =>
		`${ns_for(s.method)}.${s.method}_action_spec`;

	test('generate_action_specs_record uses qualified identifiers and skips * as specs', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record(fixture_specs, imports, { qualify_spec });

		assert.ok(result.includes('thing_create: local_specs.thing_create_action_spec,'));
		assert.ok(result.includes('thing_changed: local_specs.thing_changed_action_spec,'));
		assert.ok(result.includes('menu_toggle: local_specs.menu_toggle_action_spec,'));
		assert.ok(result.includes('typeof local_specs.thing_create_action_spec;'));
		// Default `specs.${method}_action_spec` form must not leak through —
		// anchor on the leading tab + method to avoid `local_specs.foo`
		// matching as a superset of `specs.foo`.
		assert.ok(!result.includes('\tthing_create: specs.thing_create_action_spec,'));

		const built = imports.build();
		// No `* as specs` import — consumer manages namespace imports.
		assert.ok(!built.includes('* as specs'));
		// ActionSpecUnion type still imported for the array signature.
		assert.ok(built.includes('ActionSpecUnion'));
	});

	test('generate_action_specs_record ignores specs_module when qualify_spec is set', () => {
		const imports = new ImportBuilder();
		generate_action_specs_record(fixture_specs, imports, {
			qualify_spec,
			specs_module: '../shared/action_specs.ts'
		});
		const built = imports.build();
		assert.ok(!built.includes('../shared/action_specs.ts'));
		assert.ok(!built.includes('* as specs'));
	});

	test('generate_action_inputs_outputs uses qualified .input/.output identifiers', () => {
		const imports = new ImportBuilder();
		const result = generate_action_inputs_outputs(fixture_specs, imports, { qualify_spec });

		assert.ok(
			result.includes('thing_create: Infer<typeof local_specs.thing_create_action_spec.input>;')
		);
		assert.ok(
			result.includes('thing_create: Infer<typeof local_specs.thing_create_action_spec.output>;')
		);
		// Default form must not leak
		assert.ok(!result.includes('typeof specs.thing_create_action_spec'));

		const built = imports.build();
		assert.ok(!built.includes('* as specs'));
		// `Infer` + `InferInput` still imported.
		assert.ok(
			built.includes("import type {Infer, InferInput} from '@fuzdev/fuz_schema/schema.ts';")
		);
	});

	test('generate_backend_actions_api uses qualified spec references in array', () => {
		const imports = new ImportBuilder();
		const result = generate_backend_actions_api(fixture_specs, imports, { qualify_spec });

		// thing_changed is the only backend-initiated remote_notification in
		// the fixture; it must be qualified with local_specs.
		assert.ok(result.includes('\tlocal_specs.thing_changed_action_spec,'));
		// Default form must not leak — anchor on the leading tab.
		assert.ok(!result.includes('\tspecs.thing_changed_action_spec,'));

		const built = imports.build();
		assert.ok(!built.includes('* as specs'));
		// ActionCallInputs + ActionSpecUnion still imported.
		assert.ok(built.includes('ActionCallInputs'));
		assert.ok(built.includes('ActionSpecUnion'));
	});

	test('multi-namespace lookup — different specs route to different namespaces', () => {
		// Verifies the callback can switch on per-spec data (not just method),
		// matching tx's `method_to_ns` lookup pattern.
		const mixed_qualify = (s: ActionSpecUnion): string =>
			s.kind === 'local_call'
				? `client_specs.${s.method}_action_spec`
				: `wire_specs.${s.method}_action_spec`;
		const imports = new ImportBuilder();
		const result = generate_action_specs_record(fixture_specs, imports, {
			qualify_spec: mixed_qualify
		});
		assert.ok(result.includes('thing_create: wire_specs.thing_create_action_spec,'));
		assert.ok(result.includes('menu_toggle: client_specs.menu_toggle_action_spec,'));
	});
});

// --- spec qualification — the default-vs-callback resolver -----------------
//
// Every multi-source-aware helper resolves its per-spec identifier the same
// way; exercised here through `generate_action_specs_record`.

describe('spec qualification', () => {
	const spec = create_rr('both');

	test('no options — default specs module + default qualifier shape', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([spec], imports);
		assert.ok(result.includes('thing_create: specs.thing_create_action_spec,'));
		assert.ok(imports.build().includes("import * as specs from './action_specs.ts';"));
	});

	test('specs_module override — registers from the overridden path', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([spec], imports, {
			specs_module: '../shared/action_specs.ts'
		});
		assert.ok(result.includes('thing_create: specs.thing_create_action_spec,'));
		assert.ok(imports.build().includes("import * as specs from '../shared/action_specs.ts';"));
	});

	test('qualify_spec callback — used verbatim, no specs import added', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([spec], imports, {
			qualify_spec: (s) => `custom_ns.${s.method}_action_spec`
		});
		assert.ok(result.includes('thing_create: custom_ns.thing_create_action_spec,'));
		assert.ok(!imports.build().includes('* as specs'));
	});

	test('qualify_spec wins over specs_module — caller owns namespace setup', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([spec], imports, {
			qualify_spec: (s) => `wire.${s.method}_action_spec`,
			specs_module: '../shared/action_specs.ts'
		});
		assert.ok(result.includes('thing_create: wire.thing_create_action_spec,'));
		const built = imports.build();
		assert.ok(!built.includes('* as specs'));
		assert.ok(!built.includes('action_specs.ts'));
	});
});

// --- empty-input behavior across helpers -------------------------------------
//
// Every spec-iterating helper short-circuits on an empty filtered list,
// emits a clean `{}` body, and skips imports that would have nothing to
// reference. Pin the contract here so future refactors do not regress.

describe('empty-input behavior', () => {
	test('generate_action_specs_record — empty body, skips `* as specs` import', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([], imports);
		assert.ok(result.includes('export const ActionSpecs: ActionSpecs = {};'));
		assert.ok(result.includes('export type ActionSpecs = {};'));
		assert.ok(
			result.includes('export const action_specs: Array<ActionSpecUnion> = Object.values(')
		);
		const built = imports.build();
		assert.ok(built.includes('ActionSpecUnion')); // referenced in the array type
		assert.ok(!built.includes('* as specs'));
	});

	test('generate_action_inputs_outputs — empty bodies, skips the Infer + specs imports', () => {
		const imports = new ImportBuilder();
		const result = generate_action_inputs_outputs([], imports);
		assert.ok(result.includes('export interface ActionInputs {}'));
		assert.ok(result.includes('export interface ActionOutputs {}'));
		assert.ok(!result.includes('export const'));
		assert.ok(!imports.has_imports());
	});

	test('generate_action_event_datas — empty body, skips imports even with same_file: false', () => {
		const imports = new ImportBuilder();
		const result = generate_action_event_datas([], imports, {
			same_file: false,
			collections_path: './action_collections.ts'
		});
		assert.ok(result.includes('export interface ActionEventDatas {}'));
		// `same_file: false` would normally add the import, but the body is
		// empty so the short-circuit fires before any import logic runs.
		assert.ok(!imports.has_imports());
	});

	test('generate_frontend_actions_api — empty body, skips every import', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api([], imports);
		assert.ok(result.includes('export interface FrontendActionsApi {}'));
		assert.ok(!imports.has_imports());
	});

	test('generate_frontend_actions_api — method_filter producing empty also skips imports', () => {
		// Composables are filtered by default; `method_filter` rejects everything
		// else → filtered is empty → no imports emitted.
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api(fixture_specs, imports, {
			method_filter: () => false
		});
		assert.ok(result.includes('export interface FrontendActionsApi {}'));
		assert.ok(!imports.has_imports());
	});

	test('generate_frontend_action_handlers — empty body, no dangling semicolon', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_action_handlers([], imports);
		assert.ok(result.includes('export interface FrontendActionHandlers {}'));
		// Regression pin: the prior implementation emitted `{\n;\n}` here.
		assert.ok(!/\{\s*;\s*\}/.test(result));
		assert.ok(!imports.has_imports());
	});

	test('generate_frontend_action_handlers — no spec with a frontend phase, no dangling semicolon', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_action_handlers([create_lc('backend')], imports);
		assert.ok(result.includes('export interface FrontendActionHandlers {}'), result);
		assert.ok(!imports.has_imports());
	});

	test('all-protocol-action spec list filters down to empty (default behavior)', () => {
		// Spec list with only protocol actions → filtered is empty → empty body
		// without the consumer needing to pre-filter.
		const all_protocol_specs: ReadonlyArray<ActionSpecUnion> = fixture_specs.filter((s) =>
			is_protocol_action_method(s.method)
		);
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api(all_protocol_specs, imports);
		assert.ok(result.includes('export interface FrontendActionsApi {}'));
		assert.ok(!imports.has_imports());
	});
});

// --- streams_target exclusion in generate_backend_actions_api ----------------

describe('generate_backend_actions_api — streams target exclusion', () => {
	test("excludes remote_notification methods named by another spec's streams field", () => {
		// Mirror zzz's request-scoped progress shape: completion_create is the
		// parent request_response action; completion_progress is the named
		// streams target invoked via ctx.notify inside the handler. Broadcast
		// API never calls completion_progress directly — exclude it.
		const specs: ReadonlyArray<ActionSpecUnion> = [
			{
				method: 'completion_create',
				kind: 'request_response',
				initiator: 'frontend',
				auth: { account: 'required', actor: 'none' },
				side_effects: true,
				input: object({}),
				output: object({}),
				async: true,
				description: 'create',
				streams: 'completion_progress'
			},
			{
				method: 'completion_progress',
				kind: 'remote_notification',
				initiator: 'backend',
				auth: null,
				side_effects: true,
				input: object({}),
				output: fuz_void,
				async: true,
				description: 'progress'
			},
			{
				method: 'filer_change',
				kind: 'remote_notification',
				initiator: 'backend',
				auth: null,
				side_effects: true,
				input: object({}),
				output: fuz_void,
				async: true,
				description: 'change'
			}
		];
		const imports = new ImportBuilder();
		const result = generate_backend_actions_api(specs, imports);

		// filer_change is a real broadcast — included.
		assert.ok(
			result.includes("filer_change: (input: ActionCallInputs['filer_change']) => Promise<void>;")
		);
		assert.ok(result.includes('specs.filer_change_action_spec,'));
		// completion_progress is a streams target — excluded from both interface and array.
		assert.ok(!result.includes('completion_progress:'));
		assert.ok(!result.includes('completion_progress_action_spec'));
	});
});

// --- compose_gen_file --------------------------------------------------------

describe('compose_gen_file', () => {
	test('assembles banner + imports + blocks into a file body', () => {
		const imports = new ImportBuilder();
		imports.add('node:path', 'join');
		const result = compose_gen_file({
			origin_path: 'src/lib/foo.gen.ts',
			imports,
			blocks: ['export const x = 1;', 'export const y = 2;']
		});

		// Banner appears at top + bottom.
		const banner_count = result.split('generated by src/lib/foo.gen.ts').length - 1;
		assert.strictEqual(banner_count, 2);
		// Imports rendered.
		assert.ok(result.includes("import {join} from 'node:path';"));
		// Blocks joined with double newlines.
		assert.ok(result.includes('export const x = 1;'));
		assert.ok(result.includes('export const y = 2;'));
	});

	test('filters empty blocks (no stray double-blank from short-circuited helpers)', () => {
		const imports = new ImportBuilder();
		const result = compose_gen_file({
			origin_path: 'src/foo.gen.ts',
			imports,
			blocks: ['block one', '', 'block two', '']
		});
		// No four-consecutive-newlines artifact from empty blocks joining.
		assert.ok(!result.includes('\n\n\n\n'));
		assert.ok(result.includes('block one'));
		assert.ok(result.includes('block two'));
	});

	test('handles empty blocks array', () => {
		const imports = new ImportBuilder();
		const result = compose_gen_file({
			origin_path: 'src/empty.gen.ts',
			imports,
			blocks: []
		});
		// Banner still present even with no blocks.
		assert.ok(result.includes('generated by src/empty.gen.ts'));
	});
});

// --- create_namespace_qualifier ---------------------------------------------

describe('create_namespace_qualifier', () => {
	test('registers `* as ns` imports and returns a qualifier callback', () => {
		const local_specs = [
			{ ...create_rr('frontend'), method: 'tx_thing' }
		] as ReadonlyArray<ActionSpecUnion>;
		const upstream_specs = [
			{ ...create_rr('frontend'), method: 'admin_account_list' }
		] as ReadonlyArray<ActionSpecUnion>;

		const imports = new ImportBuilder();
		const { qualify_spec, all_specs } = create_namespace_qualifier(
			[
				{ ns: 'tx_specs', module: './action_specs.ts', specs: local_specs },
				{
					ns: 'admin_specs',
					module: '@fuzdev/fuz_app/auth/admin_action_specs.ts',
					specs: upstream_specs
				}
			],
			imports
		);

		// Imports registered with the right aliases.
		const built = imports.build();
		assert.ok(built.includes("import * as tx_specs from './action_specs.ts';"));
		assert.ok(
			built.includes("import * as admin_specs from '@fuzdev/fuz_app/auth/admin_action_specs.ts';")
		);

		// Qualifier returns the right namespaced identifier per spec.
		assert.strictEqual(qualify_spec(local_specs[0]!), 'tx_specs.tx_thing_action_spec');
		assert.strictEqual(
			qualify_spec(upstream_specs[0]!),
			'admin_specs.admin_account_list_action_spec'
		);

		// all_specs concatenates every source in declared order.
		assert.deepStrictEqual(
			all_specs.map((s) => s.method),
			['tx_thing', 'admin_account_list']
		);
	});

	test('throws on duplicate method across sources', () => {
		const a = [{ ...create_rr('frontend'), method: 'collide' }] as ReadonlyArray<ActionSpecUnion>;
		const b = [{ ...create_rr('frontend'), method: 'collide' }] as ReadonlyArray<ActionSpecUnion>;
		const imports = new ImportBuilder();
		assert.throws(
			() =>
				create_namespace_qualifier(
					[
						{ ns: 'a_specs', module: './a.ts', specs: a },
						{ ns: 'b_specs', module: './b.ts', specs: b }
					],
					imports
				),
			/duplicate action method across sources: collide/
		);
	});

	test('qualify_spec throws on unregistered method', () => {
		const imports = new ImportBuilder();
		const { qualify_spec } = create_namespace_qualifier(
			[
				{
					ns: 'ns_specs',
					module: './specs.ts',
					specs: [create_rr('frontend')] as ReadonlyArray<ActionSpecUnion>
				}
			],
			imports
		);
		const stranger = { ...create_rr('frontend'), method: 'unregistered' };
		assert.throws(() => qualify_spec(stranger), /unknown action method passed to qualify_spec/);
	});

	test("fuz_app's notification specs resolve under the names it emits", () => {
		const modules: Record<string, Record<string, unknown>> = {
			room_specs: room_specs_module,
			role_grant_notifications: role_grant_notifications_module
		};
		const { qualify_spec, all_specs } = create_namespace_qualifier(
			[
				{
					ns: 'room_specs',
					module: '@fuzdev/fuz_app/actions/room_action_specs.ts',
					specs: room_specs_module.all_room_specs
				},
				{
					ns: 'role_grant_notifications',
					module: '@fuzdev/fuz_app/auth/role_grant_offer_notifications.ts',
					specs: role_grant_notifications_module.role_grant_offer_notification_action_specs
				}
			],
			new ImportBuilder()
		);
		assert.ok(all_specs.some((spec) => spec.kind === 'remote_notification'));
		for (const spec of all_specs) {
			const [ns, name] = qualify_spec(spec).split('.') as [string, string];
			assert.strictEqual(modules[ns]![name], spec, qualify_spec(spec));
		}
	});
});

// --- non-identifier method names (slash) ------------------------------------
//
// Regression coverage for the `peer/ping` protocol action and any future
// method whose name isn't a bare JS identifier: emitted property keys must be
// quoted and derived spec identifiers sanitized (`peer/ping` →
// `peer_ping_action_spec`), while indexed-access lookups keep the raw method
// string (`ActionInputs['peer/ping']`). Before this, codegen emitted
// `peer/ping: specs.peer/ping_action_spec` — invalid TS on both the key and
// the identifier.

describe('non-identifier method names (slash)', () => {
	const slash_spec: ActionSpecUnion = {
		method: 'peer/echo',
		kind: 'request_response',
		initiator: 'frontend',
		auth: { account: 'required', actor: 'none' },
		side_effects: false,
		input: object({ nonce: string }),
		output: object({ nonce: string }),
		async: true,
		description: 'Echo a nonce.'
	};

	test('generate_action_specs_record quotes the key and sanitizes the identifier', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record([slash_spec], imports);
		assert.ok(result.includes("'peer/echo': specs.peer_echo_action_spec,"));
		assert.ok(result.includes("'peer/echo': typeof specs.peer_echo_action_spec;"));
		// No invalid `/`-bearing identifier leaks through.
		assert.ok(!result.includes('peer/echo_action_spec'));
	});

	test('generate_action_inputs_outputs quotes keys and sanitizes identifiers', () => {
		const imports = new ImportBuilder();
		const result = generate_action_inputs_outputs([slash_spec], imports);
		assert.ok(result.includes("'peer/echo': Infer<typeof specs.peer_echo_action_spec.input>;"));
		assert.ok(result.includes("'peer/echo': Infer<typeof specs.peer_echo_action_spec.output>;"));
		assert.ok(!result.includes('peer/echo_action_spec'));
	});

	test('generate_frontend_actions_api quotes the key, raw method in indexed access', () => {
		const imports = new ImportBuilder();
		const result = generate_frontend_actions_api([slash_spec], imports);
		assert.ok(
			result.includes(
				"'peer/echo': (input: ActionCallInputs['peer/echo'], options?: RpcClientCallOptions)"
			)
		);
	});

	test('generate_action_event_datas quotes the key, raw method in type args', () => {
		const imports = new ImportBuilder();
		const result = generate_action_event_datas([slash_spec], imports);
		assert.ok(
			result.includes(
				"'peer/echo': ActionEventRequestResponseData<'peer/echo', ActionInputs['peer/echo'], ActionOutputs['peer/echo']>;"
			)
		);
	});

	test('real peer/ping protocol action emits valid TS when included', () => {
		const imports = new ImportBuilder();
		const result = generate_action_specs_record(protocol_action_specs, imports, {
			include_protocol_actions: true
		});
		assert.ok(result.includes("'peer/ping': specs.peer_ping_action_spec,"));
		assert.ok(!result.includes('peer/ping_action_spec'));
	});

	test('create_namespace_qualifier sanitizes the derived identifier', () => {
		const imports = new ImportBuilder();
		const { qualify_spec } = create_namespace_qualifier(
			[{ ns: 'talk_specs', module: './action_specs.ts', specs: [slash_spec] }],
			imports
		);
		assert.strictEqual(qualify_spec(slash_spec), 'talk_specs.peer_echo_action_spec');
	});
});
