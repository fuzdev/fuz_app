/**
 * Helpers for a consumer's `*.gen.ts` files. Each `generate_*` returns text and
 * registers imports on an `ImportBuilder`, and `compose_gen_file` joins them into a
 * file.
 *
 * The options they share:
 * - `specs_module` (default `'./action_specs.ts'`) — the module imported as
 *   `* as specs`. A spec is written as `specs.<method>_action_spec`, and `peer/ping`
 *   as `specs.peer_ping_action_spec`.
 * - `qualify_spec` — the expression that names a spec's export, for specs from several
 *   modules (`create_namespace_qualifier` makes one). Given it, `specs_module` is
 *   ignored and no namespace import is added.
 * - `collections_path` (default `'./action_collections.ts'`) and `metatypes_path`
 *   (default `'./action_metatypes.ts'`) — the generated files that hold the input,
 *   output and event data types, and `ActionMethod`.
 * - `include_protocol_actions` (default `false`) — keeps the `PROTOCOL_ACTION_METHODS`.
 *
 * @module
 */

import { UnreachableError } from '@fuzdev/fuz_util/error.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import { is_empty_input_handler_guarded } from '../schema_meta.ts';
import { is_null_schema, is_void_schema } from '../http/schema_helpers.ts';
import { assert_validation_schema } from '../schema_issues.ts';

import type { ActionSpecUnion, ActionEventPhase } from './action_spec.ts';
import { ActionRegistry } from './action_registry.ts';

/**
 * The methods of fuz_app's protocol actions (`protocol_actions` in
 * `actions/protocol.ts`). Each `generate_*` helper that takes a list of specs leaves
 * these out unless its `include_protocol_actions` is set.
 */
export const PROTOCOL_ACTION_METHODS = ['heartbeat', 'cancel', 'peer/ping'] as const;

export type ProtocolActionMethod = (typeof PROTOCOL_ACTION_METHODS)[number];

const PROTOCOL_METHOD_SET: ReadonlySet<string> = new Set(PROTOCOL_ACTION_METHODS);

export const is_protocol_action_method = (method: string): method is ProtocolActionMethod =>
	PROTOCOL_METHOD_SET.has(method);

interface ImportItem {
	name: string;
	kind: 'type' | 'value' | 'namespace';
}

/**
 * Collects a generated file's imports and writes them as statements.
 *
 * Modules come in the order first added. A module's names share one statement,
 * values before types and sorted within each, and it is an `import type` when all of
 * them are types. A namespace import gets a statement of its own.
 *
 * @example
 * ```typescript
 * const imports = new ImportBuilder();
 * imports.add_types('./types.ts', 'Foo', 'Bar');
 * imports.add('./utils.ts', 'helper');
 * imports.add_type('./utils.ts', 'HelperOptions');
 * imports.add('./action_specs.ts', '* as specs');
 *
 * // Generates:
 * // import type {Bar, Foo} from './types.ts';
 * // import {helper, type HelperOptions} from './utils.ts';
 * // import * as specs from './action_specs.ts';
 * ```
 */
export class ImportBuilder {
	imports: Map<string, Map<string, ImportItem>> = new Map();

	/**
	 * Add a value import, or a namespace import when `what` is `* as ns`. An empty
	 * `what` is ignored.
	 */
	add(from: string, what: string): this {
		if (what.startsWith('* as ')) {
			return this.#add_import(from, what, 'namespace');
		}
		return this.#add_import(from, what, 'value');
	}

	/** Add a type-only import. A name also added as a value stays a value. */
	add_type(from: string, what: string): this {
		return this.#add_import(from, what, 'type');
	}

	add_many(from: string, ...items: Array<string>): this {
		for (const item of items) {
			this.add(from, item);
		}
		return this;
	}

	add_types(from: string, ...items: Array<string>): this {
		for (const item of items) {
			this.add_type(from, item);
		}
		return this;
	}

	#add_import(from: string, name: string, kind: 'type' | 'value' | 'namespace'): this {
		// Skip empty imports
		if (!name || (kind !== 'namespace' && name === '')) {
			return this;
		}

		if (!this.imports.has(from)) {
			this.imports.set(from, new Map());
		}

		const module_imports = this.imports.get(from)!;
		const existing = module_imports.get(name);

		// If already imported as a value, don't downgrade to type
		if (existing?.kind === 'value' && kind === 'type') {
			return this;
		}

		module_imports.set(name, { name, kind });
		return this;
	}

	/** The import statements, one to a line, or `''` when there are none. */
	build(): string {
		return this.#generate_import_statements().join('\n');
	}

	has_imports(): boolean {
		return this.imports.size > 0;
	}

	/** The number of modules imported from, not of names. */
	get import_count(): number {
		return this.imports.size;
	}

	/** Build the same statement list as `build` without joining — for inspection in tests. */
	preview(): Array<string> {
		return this.#generate_import_statements();
	}

	clear(): this {
		this.imports.clear();
		return this;
	}

	#generate_import_statements(): Array<string> {
		const statements: Array<string> = [];

		for (const [from, module_imports] of this.imports) {
			const named: Array<ImportItem> = [];

			// A namespace import can't share a statement with named ones
			for (const item of module_imports.values()) {
				if (item.kind === 'namespace') {
					statements.push(`import ${item.name} from '${from}';`);
				} else {
					named.push(item);
				}
			}
			if (named.length === 0) continue;

			// Values first, then types, alphabetically within each
			named.sort((a, b) => {
				if (a.kind !== b.kind) return a.kind === 'value' ? -1 : 1;
				return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
			});

			if (named.every((item) => item.kind === 'type')) {
				statements.push(
					`import type {${named.map((item) => item.name).join(', ')}} from '${from}';`
				);
			} else {
				const names = named.map((item) => (item.kind === 'type' ? `type ${item.name}` : item.name));
				statements.push(`import {${names.join(', ')}} from '${from}';`);
			}
		}

		return statements;
	}
}

/**
 * The phases `executor` gets typed handlers for, by the spec's kind and initiator.
 * Empty for a `local_call` only the other side initiates.
 */
export const get_executor_phases = (
	spec: ActionSpecUnion,
	executor: 'frontend' | 'backend'
): Array<ActionEventPhase> => {
	const { kind, initiator } = spec;
	const phases: Array<ActionEventPhase> = [];

	switch (kind) {
		case 'request_response': {
			// Executor can send/receive based on initiator
			const can_send = initiator === executor || initiator === 'both';
			const can_receive = initiator === 'both' || initiator !== executor;

			switch (executor) {
				case 'frontend':
					if (can_send) {
						phases.push('send_request', 'receive_response');
						// Add error phases for send/receive
						phases.push('send_error', 'receive_error');
					}
					// TODO a frontend that only receives gets no `send_error` here, though
					// `ActionDispatcher` runs a handler for it
					if (can_receive) phases.push('receive_request', 'send_response');
					break;
				case 'backend':
					if (can_send) {
						phases.push('send_request', 'receive_response');
						// Add error phases for send/receive
						phases.push('send_error', 'receive_error');
					}
					if (can_receive) {
						phases.push('receive_request', 'send_response');
						// Backend's receive branch needs `send_error` for the failure
						// path on incoming requests; only push when the send branch
						// hasn't already added it (`initiator: 'both'`).
						if (!can_send) phases.push('send_error');
					}
					break;
				default:
					throw new UnreachableError(executor);
			}
			break;
		}

		case 'remote_notification': {
			const can_send = initiator === executor || initiator === 'both';
			const can_receive = initiator === 'both' || initiator !== executor;

			if (can_send) phases.push('send');
			if (can_receive) phases.push('receive');
			break;
		}

		case 'local_call': {
			const can_execute = initiator === executor || initiator === 'both';
			if (can_execute) phases.push('execute');
			break;
		}

		default:
			throw new UnreachableError(kind);
	}

	return phases;
};

const DEFAULT_COLLECTIONS_PATH = './action_collections.ts';

const DEFAULT_SPECS_MODULE = './action_specs.ts';

const DEFAULT_METATYPES_PATH = './action_metatypes.ts';

/**
 * The return type to write for a phase's handler: `ActionOutputs['<method>']` in
 * `receive_request` and `execute`, whose import it registers from `collections_path`,
 * and `void` in the rest. Each is also allowed as a promise, except in a sync
 * `local_call`.
 */
export const get_handler_return_type = (
	spec: ActionSpecUnion,
	phase: ActionEventPhase,
	imports: ImportBuilder,
	collections_path: string = DEFAULT_COLLECTIONS_PATH
): string => {
	// For request_response receive_request, handler returns the output
	if (spec.kind === 'request_response' && phase === 'receive_request') {
		imports.add_type(collections_path, 'ActionOutputs');
		const base_type = `ActionOutputs['${spec.method}']`;
		// Request/response actions are always async
		return `${base_type} | Promise<${base_type}>`;
	}

	// For local_call execute, handler returns the output
	if (spec.kind === 'local_call' && phase === 'execute') {
		imports.add_type(collections_path, 'ActionOutputs');
		const base_type = `ActionOutputs['${spec.method}']`;
		return spec.async ? `${base_type} | Promise<${base_type}>` : base_type;
	}

	// All other phases return void
	return 'void | Promise<void>';
};

/**
 * Emit a spec's member of a handler map: `method?: {…}`, with an optional handler for
 * each phase of `get_executor_phases`. Returns `''` when there are none.
 *
 * @param options.action_event_type - the type each handler's argument is written
 *   as, taking `<method, phase, 'handling'>`. Only the default, `ActionEvent`, is
 *   imported: a type of your own has to be in the file's scope
 */
export const generate_phase_handlers = (
	spec: ActionSpecUnion,
	executor: 'frontend' | 'backend',
	imports: ImportBuilder,
	options?: { action_event_type?: string; collections_path?: string }
): string => {
	const { method } = spec;
	const phases = get_executor_phases(spec, executor);

	if (phases.length === 0) {
		return '';
	}

	const action_event_type = options?.action_event_type ?? 'ActionEvent';
	const collections_path = options?.collections_path ?? DEFAULT_COLLECTIONS_PATH;

	if (action_event_type === 'ActionEvent') {
		imports.add_type('@fuzdev/fuz_app/actions/action_event.ts', 'ActionEvent');
	}

	const phase_handlers = phases
		.map((phase: ActionEventPhase) => {
			const return_type = get_handler_return_type(spec, phase, imports, collections_path);
			return `${phase}?: (
			action_event: ${action_event_type}<'${method}', '${phase}', 'handling'>
		) => ${return_type}`;
		})
		.join(';\n\t\t');

	return `${to_action_property_key(method)}?: {\n\t\t${phase_handlers};\n\t}`;
};

/** "DO NOT EDIT" banner naming the gen producer. */
const create_banner = (origin_path: string): string =>
	`generated by ${origin_path} - DO NOT EDIT OR RISK LOST DATA`;

/**
 * Derive the exported spec identifier for a method. Method names that aren't
 * legal JS identifiers — e.g. the `/` in the `peer/ping` protocol action — have
 * each run of illegal characters collapsed to a single `_`, so `peer/ping`
 * resolves to `peer_ping_action_spec` (the export in `actions/peer_ping.ts`).
 * Already-valid names pass through unchanged.
 */
const to_action_spec_identifier = (method: string): string =>
	`${method.replace(/[^A-Za-z0-9_$]+/g, '_')}_action_spec`;

/**
 * Render a method name as an object/interface property key — bare when it's a
 * valid JS identifier, single-quoted otherwise. Method names like `peer/ping`
 * aren't legal as bare keys, so quoting keeps the emitted `ActionSpecs` /
 * `ActionInputs` / `FrontendActionsApi` members valid TypeScript. Pairs with
 * the bracketed indexed-access form (`ActionInputs['peer/ping']`) used for
 * value/type lookups, which already accepts the raw method string.
 */
const to_action_property_key = (method: string): string =>
	/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(method) ? method : `'${method}'`;

/**
 * Whether codegen types an action's input as optional (`input?:`), null schemas
 * aside: it accepts `undefined`, or accepts `{}` (what a receiver reads absent params
 * as, `to_input_params`) and is not marked `empty_input_handler_guarded`.
 */
// TODO an input that accepts `{}` and not `undefined` is typed optional, but the client
// of `create_rpc_client` parses an omitted one as `undefined` and refuses it
export const action_input_is_optional = (spec: Pick<ActionSpecUnion, 'input'>): boolean => {
	if (parse(spec.input, undefined).ok) return true;
	if (is_empty_input_handler_guarded(spec.input)) return false;
	return parse(spec.input, {}).ok;
};

/**
 * Throw unless a spec's input or output is a `@fuzdev/fuz_schema` schema,
 * naming the method and the slot — codegen reads specs nothing has
 * registered, so it checks them itself.
 */
const assert_spec_schema = (spec: ActionSpecUnion, which: 'input' | 'output'): void => {
	assert_validation_schema(spec[which], `action '${spec.method}' ${which}`);
};

/**
 * One method line of `FrontendActionsApi`, registering only the imports it uses.
 *
 * - **Input** is typed by `ActionCallInputs`, what the caller passes before the
 *   parse, so a defaulted field is optional at the call while the handler reads it
 *   filled in (`ActionInputs`). `action_input_is_optional` decides `input?:`. A void
 *   or null input is `input?: void`.
 * - **Options** (`RpcClientCallOptions`) are on every method but a sync
 *   `local_call`, which has no transport to select and can't be interrupted.
 * - **Return** is `Promise<Result<{value}, {error}>>` for an async method, a
 *   notification included, whose error is a failed send. A sync `local_call` returns
 *   its value, or a `Result` with `sync_returns_value: false`.
 *
 * @throws Error naming the method when the input is no schema
 */
const generate_actions_api_method_signature = (
	spec: ActionSpecUnion,
	imports: ImportBuilder,
	options?: { sync_returns_value?: boolean; collections_path?: string }
): string => {
	const sync_returns_value = options?.sync_returns_value ?? true;
	const collections_path = options?.collections_path ?? DEFAULT_COLLECTIONS_PATH;
	assert_spec_schema(spec, 'input');
	const has_input = !is_null_schema(spec.input) && !is_void_schema(spec.input);
	const input_optional = has_input && action_input_is_optional(spec);
	const input_param = has_input
		? `input${input_optional ? '?' : ''}: ActionCallInputs['${spec.method}']`
		: 'input?: void';
	if (has_input) imports.add_type(collections_path, 'ActionCallInputs');
	imports.add_type(collections_path, 'ActionOutputs');

	const is_async =
		spec.kind === 'request_response' || spec.kind === 'remote_notification' || spec.async;
	const options_param = is_async ? ', options?: RpcClientCallOptions' : '';
	if (is_async) {
		imports.add_type('@fuzdev/fuz_app/actions/rpc_client.ts', 'RpcClientCallOptions');
	}

	const result_return = `Result<{value: ActionOutputs['${
		spec.method
	}']}, {error: JsonrpcErrorObject}>`;
	const return_type = is_async
		? `Promise<${result_return}>`
		: sync_returns_value
			? `ActionOutputs['${spec.method}']`
			: result_return;
	const wraps_in_result = is_async || !sync_returns_value;
	if (wraps_in_result) {
		imports.add_type('@fuzdev/fuz_util/result.ts', 'Result');
		imports.add_type('@fuzdev/fuz_app/http/jsonrpc.ts', 'JsonrpcErrorObject');
	}

	return `${to_action_property_key(spec.method)}: (${input_param}${options_param}) => ${return_type};`;
};

// --------------------------------------------------------------------------
// High-level codegen helpers — compose the lower-level primitives above into
// the literal blocks consumer `*.gen.ts` producers emit.
// --------------------------------------------------------------------------

/**
 * Format a `@fuzdev/fuz_schema` `literals([...])` runtime const + matching
 * `Infer` type alias. Caller is responsible for ensuring `methods` is
 * non-empty and registering the `literals` and `Infer` imports on the
 * `ImportBuilder`.
 */
const format_method_enum_block = (
	name: string,
	jsdoc: string,
	methods: ReadonlyArray<string>
): string => {
	const lines = methods.map((m) => `\t'${m}',`).join('\n');
	return `/**
 * ${jsdoc}
 */
export const ${name} = literals([
${lines}
]);
export type ${name} = Infer<typeof ${name}>;`;
};

/** Discriminator for `generate_action_method_enums` — which method-set enums to emit. */
export type ActionMethodEnumKind =
	| 'all'
	| 'request_response'
	| 'remote_notification'
	| 'local_call'
	| 'frontend'
	| 'backend'
	| 'frontend_handled'
	| 'backend_handled'
	| 'broadcast';

/** Default emit set — every enum kind. */
const action_method_enum_kinds_all: ReadonlySet<ActionMethodEnumKind> = new Set([
	'all',
	'request_response',
	'remote_notification',
	'local_call',
	'frontend',
	'backend',
	'frontend_handled',
	'backend_handled',
	'broadcast'
]);

/**
 * Leave out the protocol actions unless the consumer opts back in. They ship from
 * fuz_app and join a consumer's `actions` at registration (`protocol_actions` in
 * `actions/protocol.ts`), so its own typed surfaces don't name them by default.
 */
const filter_protocol_actions = (
	specs: ReadonlyArray<ActionSpecUnion>,
	include_protocol_actions: boolean | undefined
): ReadonlyArray<ActionSpecUnion> =>
	include_protocol_actions ? specs : specs.filter((s) => !is_protocol_action_method(s.method));

/**
 * The function that names a spec's export in generated code: `qualify_spec` when
 * given, whose caller owns the imports, else `specs.<method>_action_spec`, after
 * registering `* as specs` from `specs_module` on `imports`.
 */
const resolve_spec_qualifier = (
	imports: ImportBuilder,
	options?: {
		specs_module?: string;
		qualify_spec?: (spec: ActionSpecUnion) => string;
	}
): ((spec: ActionSpecUnion) => string) => {
	if (options?.qualify_spec) return options.qualify_spec;
	const specs_module = options?.specs_module ?? DEFAULT_SPECS_MODULE;
	imports.add(specs_module, '* as specs');
	return (s) => `specs.${to_action_spec_identifier(s.method)}`;
};

/**
 * Emit a `@fuzdev/fuz_schema` `literals([...])` of method names for each kind, with an
 * `Infer` type of the same name. In the order of `ActionMethodEnumKind`:
 * `ActionMethod`, `RequestResponseActionMethod`, `RemoteNotificationActionMethod`,
 * `LocalCallActionMethod`, `FrontendActionMethod`, `BackendActionMethod`,
 * `FrontendRequestResponseMethod`, `BackendRequestResponseMethod`,
 * `BroadcastActionMethod`.
 *
 * A kind with no methods is skipped, and the result is `''` when every one is. The
 * module comment of `actions/action_registry.ts` says which specs each set holds.
 *
 * @param options.emit - subset of enums to emit; defaults to every kind
 */
export const generate_action_method_enums = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: { emit?: ReadonlySet<ActionMethodEnumKind>; include_protocol_actions?: boolean }
): string => {
	const emit = options?.emit ?? action_method_enum_kinds_all;
	const filtered = filter_protocol_actions(specs, options?.include_protocol_actions);
	const registry = new ActionRegistry([...filtered]);

	const blocks: Array<string> = [];
	const emit_block = (
		kind: ActionMethodEnumKind,
		name: string,
		methods: ReadonlyArray<string>,
		jsdoc: string
	): void => {
		if (!emit.has(kind)) return;
		// skip empty kinds: an enum of no methods types as `never`, which no
		// consumer wants. Consumers that need a kind to exist should check their
		// spec set, not the helper
		if (methods.length === 0) return;
		blocks.push(format_method_enum_block(name, jsdoc, methods));
	};

	emit_block(
		'all',
		'ActionMethod',
		registry.methods,
		'All action method names. Request/response actions have two types per method.'
	);
	emit_block(
		'request_response',
		'RequestResponseActionMethod',
		registry.request_response_methods,
		'Names of all request_response actions.'
	);
	emit_block(
		'remote_notification',
		'RemoteNotificationActionMethod',
		registry.remote_notification_methods,
		'Names of all remote_notification actions.'
	);
	emit_block(
		'local_call',
		'LocalCallActionMethod',
		registry.local_call_methods,
		'Names of all local_call actions.'
	);
	// Loose: by kind alone, so more than `FrontendActionsApi` has methods for.
	emit_block(
		'frontend',
		'FrontendActionMethod',
		registry.methods_relevant_to_frontend,
		'Names of all actions in the typed FrontendActionsApi surface — every spec the frontend may encounter (call, receive, or execute locally).'
	);
	emit_block(
		'backend',
		'BackendActionMethod',
		registry.methods_relevant_to_backend,
		'Names of all actions the backend may encounter — request_response and remote_notification (local_call is frontend-only).'
	);
	// Narrow: request_response actions this side handles (receives).
	emit_block(
		'frontend_handled',
		'FrontendRequestResponseMethod',
		registry.frontend_handled_methods,
		'Names of request_response actions the frontend handles (initiator excludes frontend).'
	);
	emit_block(
		'backend_handled',
		'BackendRequestResponseMethod',
		registry.backend_handled_methods,
		'Names of request_response actions the backend handles (initiator excludes backend).'
	);
	// Broadcast: backend-initiated remote_notification, excluding `streams` targets.
	emit_block(
		'broadcast',
		'BroadcastActionMethod',
		registry.broadcast_methods,
		"Names of remote_notification actions exposed by the broadcast API (backend-initiated, excluding request-scoped progress notifications named by another action's `streams`)."
	);

	if (blocks.length === 0) return '';
	imports.add('@fuzdev/fuz_schema/schema.ts', 'literals');
	imports.add_type('@fuzdev/fuz_schema/schema.ts', 'Infer');
	return blocks.join('\n\n');
};

/**
 * Emit the `TypedActionEvent` alias: `ActionEvent` with its `data` narrowed by the
 * consumer's `ActionEventDatas`. It isn't exported, so emit it into the same file as
 * `generate_frontend_action_handlers`, whose output names it.
 *
 * It imports `ActionMethod` from `metatypes_path` (`generate_action_method_enums`)
 * and `ActionEventDatas` from `collections_path` (`generate_action_event_datas`).
 */
export const generate_typed_action_event_alias = (
	imports: ImportBuilder,
	options?: { collections_path?: string; metatypes_path?: string }
): string => {
	const collections_path = options?.collections_path ?? DEFAULT_COLLECTIONS_PATH;
	const metatypes_path = options?.metatypes_path ?? DEFAULT_METATYPES_PATH;
	imports.add_type('@fuzdev/fuz_app/actions/action_event.ts', 'ActionEvent');
	imports.add_type('@fuzdev/fuz_app/actions/action_spec.ts', 'ActionEventPhase');
	imports.add_type('@fuzdev/fuz_app/actions/action_event_types.ts', 'ActionEventStep');
	imports.add_type(collections_path, 'ActionEventDatas');
	imports.add_type(metatypes_path, 'ActionMethod');
	return `/** ActionEvent narrowed with the generated ActionEventDatas for typed input/output. */
type TypedActionEvent<
	TMethod extends ActionMethod,
	TPhase extends ActionEventPhase,
	TStep extends ActionEventStep,
> = ActionEvent<TMethod, TPhase, TStep> & {readonly data: ActionEventDatas[TMethod]};`;
};

/**
 * Emit the `ActionSpecs` runtime const and type, keyed by method, and the
 * `action_specs: Array<ActionSpecUnion>` value bundling every spec.
 */
export const generate_action_specs_record = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: {
		specs_module?: string;
		qualify_spec?: (spec: ActionSpecUnion) => string;
		include_protocol_actions?: boolean;
	}
): string => {
	const filtered = filter_protocol_actions(specs, options?.include_protocol_actions);
	imports.add_type('@fuzdev/fuz_app/actions/action_spec.ts', 'ActionSpecUnion');

	if (filtered.length === 0) {
		// Empty spec list — emit minimal valid output and skip the `* as specs`
		// import that would have nothing to reference.
		return `/**
 * Action specifications indexed by method name.
 * These represent the complete action spec definitions.
 */
export const ActionSpecs: ActionSpecs = {};
export type ActionSpecs = {};

export const action_specs: Array<ActionSpecUnion> = Object.values(ActionSpecs);`;
	}

	const qualify = resolve_spec_qualifier(imports, options);

	// The const is annotated with the type, whose members are `readonly` like an
	// `as const` literal's. Inferred, its type is every spec's schema types
	// written out, and a consumer compiled with `declaration: true` hits TS7056
	// once its spec list is long enough; declared, it serializes as the type's
	// name. The type is an alias and not an interface: an alias has an implicit
	// index signature, so `Object.values(ActionSpecs)` stays typed by the specs
	// and `action_specs` checks each against `ActionSpecUnion`, where over an
	// interface it is `any[]`.

	const value_lines = filtered
		.map((s) => `\t${to_action_property_key(s.method)}: ${qualify(s)},`)
		.join('\n');
	const type_lines = filtered
		.map((s) => `\treadonly ${to_action_property_key(s.method)}: typeof ${qualify(s)};`)
		.join('\n');

	return `/**
 * Action specifications indexed by method name.
 * These represent the complete action spec definitions.
 */
export const ActionSpecs: ActionSpecs = {
${value_lines}
};
export type ActionSpecs = {
${type_lines}
};

export const action_specs: Array<ActionSpecUnion> = Object.values(ActionSpecs);`;
};

/**
 * Emit the `ActionInputs`, `ActionCallInputs` and `ActionOutputs` interfaces, keyed
 * by method. They are types only: the schemas are read off the specs (`ActionSpecs`).
 *
 * The two sides of a call see different types for one input schema, so the
 * interfaces split by side:
 *
 * - `ActionInputs` types each input as its schema's output (`Infer`) — the
 *   parsed value a handler, an action event, or a notification receiver reads,
 *   with defaults filled and transforms applied.
 * - `ActionCallInputs` types each input as its schema's input (`InferInput`)
 *   — what a caller passes, before the parse: a `with_default` field is
 *   optional there and required in `ActionInputs`. The call surfaces
 *   (`FrontendActionsApi`, `BackendActionsApi`) read it.
 * - `ActionOutputs` types each output as its schema's output, what a caller
 *   receives.
 *
 * @throws Error naming the method when an input or output is no schema
 */
export const generate_action_inputs_outputs = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: {
		specs_module?: string;
		qualify_spec?: (spec: ActionSpecUnion) => string;
		include_protocol_actions?: boolean;
	}
): string => {
	const filtered = filter_protocol_actions(specs, options?.include_protocol_actions);

	if (filtered.length === 0) {
		// Empty spec list — emit minimal valid output and skip the `Infer` /
		// `* as specs` imports that would have nothing to reference.
		return `/**
 * Action inputs indexed by method name, as parsed: each input schema's output
 * type, e.g. JSON-RPC request/notification params and local call arguments.
 */
export interface ActionInputs {}

/**
 * Action inputs as a caller passes them, indexed by method name:
 * each input schema's input type, before the parse.
 */
export interface ActionCallInputs {}

/**
 * Action outputs indexed by method name: each output schema's output type,
 * e.g. JSON-RPC response results and local call return values.
 */
export interface ActionOutputs {}`;
	}

	for (const s of filtered) {
		assert_spec_schema(s, 'input');
		assert_spec_schema(s, 'output');
	}
	imports.add_types('@fuzdev/fuz_schema/schema.ts', 'Infer', 'InferInput');
	const qualify = resolve_spec_qualifier(imports, options);

	const inputs_type = filtered
		.map((s) => `\t${to_action_property_key(s.method)}: Infer<typeof ${qualify(s)}.input>;`)
		.join('\n');
	const call_inputs_type = filtered
		.map((s) => `\t${to_action_property_key(s.method)}: InferInput<typeof ${qualify(s)}.input>;`)
		.join('\n');
	const outputs_type = filtered
		.map((s) => `\t${to_action_property_key(s.method)}: Infer<typeof ${qualify(s)}.output>;`)
		.join('\n');

	return `/**
 * Action inputs indexed by method name, as parsed: each input schema's output
 * type, e.g. JSON-RPC request/notification params and local call arguments.
 */
export interface ActionInputs {
${inputs_type}
}

/**
 * Action inputs as a caller passes them, indexed by method name:
 * each input schema's input type, before the parse.
 */
export interface ActionCallInputs {
${call_inputs_type}
}

/**
 * Action outputs indexed by method name: each output schema's output type,
 * e.g. JSON-RPC response results and local call return values.
 */
export interface ActionOutputs {
${outputs_type}
}`;
};

/**
 * Emit the `ActionEventDatas` interface — one `ActionEvent*Data` variant per
 * method, parameterized by the spec's kind:
 * - `request_response` → `ActionEventRequestResponseData<method, input, output>`
 * - `remote_notification` → `ActionEventRemoteNotificationData<method, input>`
 * - `local_call` → `ActionEventLocalCallData<method, input, output>`
 *
 * @param options.same_file - whether `ActionInputs` and `ActionOutputs` are in the
 *   file this is emitted into. When `true` (default) they aren't imported; when
 *   `false` they are, from `collections_path`
 */
export const generate_action_event_datas = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: { same_file?: boolean; collections_path?: string; include_protocol_actions?: boolean }
): string => {
	const filtered = filter_protocol_actions(specs, options?.include_protocol_actions);

	if (filtered.length === 0) {
		// Empty spec list — emit `interface ActionEventDatas {}` and skip
		// the optional collections-path import that would be unused.
		return `/**
 * Action event data types indexed by method name.
 * These represent the full discriminated union of all possible states
 * for each action's event data, properly typed with inputs and outputs.
 */
export interface ActionEventDatas {}`;
	}

	const same_file = options?.same_file ?? true;
	if (!same_file) {
		const collections_path = options?.collections_path ?? DEFAULT_COLLECTIONS_PATH;
		imports.add_types(collections_path, 'ActionInputs', 'ActionOutputs');
	}
	const lines = filtered.map((spec) => {
		const data_type =
			spec.kind === 'request_response'
				? 'ActionEventRequestResponseData'
				: spec.kind === 'remote_notification'
					? 'ActionEventRemoteNotificationData'
					: 'ActionEventLocalCallData';
		imports.add_type('@fuzdev/fuz_app/actions/action_event_data.ts', data_type);
		const type_args =
			spec.kind === 'remote_notification'
				? `<'${spec.method}', ActionInputs['${spec.method}']>`
				: `<'${spec.method}', ActionInputs['${spec.method}'], ActionOutputs['${spec.method}']>`;
		return `\t${to_action_property_key(spec.method)}: ${data_type}${type_args};`;
	});

	return `/**
 * Action event data types indexed by method name.
 * These represent the full discriminated union of all possible states
 * for each action's event data, properly typed with inputs and outputs.
 */
export interface ActionEventDatas {
${lines.join('\n')}
}`;
};

/**
 * Emit the `FrontendActionsApi` interface: a method for each spec the frontend can
 * initiate. An async one, a notification included, returns a promise of a `Result` and
 * takes `RpcClientCallOptions`.
 *
 * @param options.method_filter - keeps the specs it returns `true` for, among those
 *   left once the backend's and the protocol actions are out
 * @param options.sync_returns_value - whether a sync `local_call` is typed as
 *   returning its value (default `true`) or a `Result`. It changes the type alone:
 *   `create_rpc_client` returns the value and throws on failure, so `false` is for a
 *   client of your own
 * @throws Error naming the method when an input is no schema
 */
export const generate_frontend_actions_api = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: {
		method_filter?: (spec: ActionSpecUnion) => boolean;
		collections_path?: string;
		sync_returns_value?: boolean;
		include_protocol_actions?: boolean;
	}
): string => {
	const callable = filter_protocol_actions(specs, options?.include_protocol_actions).filter(
		(s) => s.initiator !== 'backend'
	);
	const filter = options?.method_filter;
	const filtered = filter ? callable.filter((s) => filter(s)) : callable;

	const interface_doc = `/**
 * Typed dispatch surface for the frontend's RPC client. Symmetric counterpart
 * of \`BackendActionsApi\`. Async methods (request_response, remote_notification,
 * async local_call) return \`Promise<Result<...>>\` and accept an optional
 * \`RpcClientCallOptions\` second arg that threads \`signal\`, \`transport_name\`,
 * and \`queue\` through to the peer. Sync local_call methods return values
 * directly.
 */`;

	if (filtered.length === 0) {
		// Empty spec list — emit `FrontendActionsApi {}` and skip every import.
		// None of the symbols would be referenced by the empty body.
		return `${interface_doc}
export interface FrontendActionsApi {}`;
	}

	const lines = filtered
		.map((spec) =>
			generate_actions_api_method_signature(spec, imports, {
				sync_returns_value: options?.sync_returns_value,
				collections_path: options?.collections_path
			})
		)
		.map((line) => `\t${line}`)
		.join('\n');

	return `${interface_doc}
export interface FrontendActionsApi {
${lines}
}`;
};

/**
 * Emit the `FrontendActionHandlers` interface: each method's optional handlers by
 * phase (`generate_phase_handlers`), without the methods that have no frontend phase.
 *
 * The handlers take a `TypedActionEvent`, which isn't imported: emit
 * `generate_typed_action_event_alias` into the same file.
 */
export const generate_frontend_action_handlers = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: { collections_path?: string; include_protocol_actions?: boolean }
): string => {
	const filtered = filter_protocol_actions(specs, options?.include_protocol_actions);
	const interface_doc = `/**
 * Frontend action handlers organized by method and phase.
 * Generated using spec.initiator to determine valid phases:
 * - initiator: 'frontend' → send/execute phases
 * - initiator: 'backend' → receive phases
 * - initiator: 'both' → all valid phases
 */`;

	const handler_options = {
		action_event_type: 'TypedActionEvent',
		collections_path: options?.collections_path
	};
	const lines = filtered
		.map((spec) => generate_phase_handlers(spec, 'frontend', imports, handler_options))
		.filter(Boolean)
		.map((block) => `\t${block}`)
		.join(';\n');

	if (!lines) {
		// No spec, or none with a frontend phase: the body template would emit a
		// dangling `;`.
		return `${interface_doc}
export interface FrontendActionHandlers {}`;
	}

	return `${interface_doc}
export interface FrontendActionHandlers {
${lines};
}`;
};

/**
 * Emit what `create_broadcast_api` takes: the `BackendActionsApi` interface for its type
 * parameter, and the `broadcast_action_specs` array for its `specs`. Each method is
 * `(input) => Promise<void>`.
 *
 * They hold the `remote_notification` specs the backend can initiate, except a
 * method another spec's `streams` names: that one is request-scoped, sent with
 * `ctx.notify` inside its parent's handler. With none left, both are emitted empty.
 */
export const generate_backend_actions_api = (
	specs: ReadonlyArray<ActionSpecUnion>,
	imports: ImportBuilder,
	options?: {
		specs_module?: string;
		collections_path?: string;
		qualify_spec?: (spec: ActionSpecUnion) => string;
		include_protocol_actions?: boolean;
	}
): string => {
	const protocol_filtered = filter_protocol_actions(specs, options?.include_protocol_actions);
	const registry = new ActionRegistry([...protocol_filtered]);
	const broadcast = registry.broadcast_specs;
	imports.add_type('@fuzdev/fuz_app/actions/action_spec.ts', 'ActionSpecUnion');

	const interface_doc = `/**
 * Typed dispatch surface for backend-initiated calls. Symmetric counterpart
 * of \`FrontendActionsApi\`. Today exposes broadcast-style \`remote_notification\`
 * methods (1→N fan-out via \`create_broadcast_api\`); request-scoped streaming
 * goes through \`ctx.notify\` inside a handler — it's socket-scoped, not a
 * broadcast. Will widen when a second backend runtime constructor (targeted
 * send, backend-initiated request_response) lands.
 */`;

	if (broadcast.length === 0) {
		// No backend-initiated remote_notifications — skip `* as specs` and
		// `ActionCallInputs` imports that would have nothing to reference.
		return `${interface_doc}
export interface BackendActionsApi {}

export const broadcast_action_specs: ReadonlyArray<ActionSpecUnion> = [];`;
	}

	const collections_path = options?.collections_path ?? DEFAULT_COLLECTIONS_PATH;
	imports.add_type(collections_path, 'ActionCallInputs');
	const qualify = resolve_spec_qualifier(imports, options);

	const interface_body =
		'\n' +
		broadcast
			.map(
				(s) =>
					`\t${to_action_property_key(s.method)}: (input: ActionCallInputs['${s.method}']) => Promise<void>;`
			)
			.join('\n') +
		'\n';
	const array_body = '\n' + broadcast.map((s) => `\t${qualify(s)},`).join('\n') + '\n';

	return `${interface_doc}
export interface BackendActionsApi {${interface_body}}

export const broadcast_action_specs: ReadonlyArray<ActionSpecUnion> = [${array_body}];`;
};

// --------------------------------------------------------------------------
// Wrapper + multi-source helper
// --------------------------------------------------------------------------

/**
 * A module of specs for `create_namespace_qualifier`, imported in the generated file as
 * `ns`. `module` has to export each of `specs` as `<method>_action_spec`, with each run
 * of characters outside `[A-Za-z0-9_$]` as one `_`.
 */
export interface SpecSource {
	ns: string;
	module: string;
	specs: ReadonlyArray<ActionSpecUnion>;
}

/**
 * Name specs from several modules in one generated file. Registers
 * `import * as ns from module` for each source on `imports`, and returns `all_specs`,
 * the sources' specs in order, with the `qualify_spec` to pass to the helpers that
 * take one.
 *
 * `qualify_spec` throws an `Error` on a method that is in no source.
 *
 * @throws Error if a method appears twice, in two sources or in one
 *
 * @example
 * ```ts
 * const sources = [
 *   {ns: 'tx_specs', module: './action_specs.ts', specs: all_zap_action_specs},
 *   {ns: 'admin_specs', module: '@fuzdev/fuz_app/auth/admin_action_specs.ts', specs: all_admin_action_specs},
 * ];
 *
 * const imports = new ImportBuilder();
 * const {qualify_spec, all_specs} = create_namespace_qualifier(sources, imports);
 * generate_action_specs_record(all_specs, imports, {qualify_spec});
 * ```
 */
export const create_namespace_qualifier = (
	sources: ReadonlyArray<SpecSource>,
	imports: ImportBuilder
): {
	qualify_spec: (spec: ActionSpecUnion) => string;
	all_specs: ReadonlyArray<ActionSpecUnion>;
} => {
	const method_to_ns = new Map<string, string>();
	const all_specs: Array<ActionSpecUnion> = [];

	for (const { ns, module, specs } of sources) {
		imports.add(module, `* as ${ns}`);
		for (const spec of specs) {
			if (method_to_ns.has(spec.method)) {
				throw new Error(
					`duplicate action method across sources: ${spec.method} (in ${method_to_ns.get(
						spec.method
					)} and ${ns})`
				);
			}
			method_to_ns.set(spec.method, ns);
			all_specs.push(spec);
		}
	}

	const qualify_spec = (spec: ActionSpecUnion): string => {
		const ns = method_to_ns.get(spec.method);
		if (!ns) {
			throw new Error(
				`unknown action method passed to qualify_spec: ${
					spec.method
				} — not in any registered source`
			);
		}
		return `${ns}.${to_action_spec_identifier(spec.method)}`;
	};

	return { qualify_spec, all_specs };
};

/**
 * Join the import statements and the blocks into a generated file's text, between
 * two "DO NOT EDIT" banners naming `origin_path`. Empty blocks are dropped.
 *
 * @example
 * ```ts
 * export const gen: Gen = ({origin_path}) => {
 *   const imports = new ImportBuilder();
 *   return compose_gen_file({
 *     origin_path,
 *     imports,
 *     blocks: [
 *       generate_action_specs_record(all_action_specs, imports),
 *       generate_action_inputs_outputs(all_action_specs, imports),
 *       generate_action_event_datas(all_action_specs, imports),
 *     ],
 *   });
 * };
 * ```
 */
export const compose_gen_file = (input: {
	origin_path: string;
	imports: ImportBuilder;
	blocks: ReadonlyArray<string>;
}): string => {
	const banner = create_banner(input.origin_path);
	const body = input.blocks.filter(Boolean).join('\n\n');
	return `
		// ${banner}

		${input.imports.build()}

		${body}

		// ${banner}
	`;
};
