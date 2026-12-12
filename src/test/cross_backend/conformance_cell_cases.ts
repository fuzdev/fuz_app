/**
 * Conformance cases for the cell verbs — live-mounted on the spine RPC path
 * and kept off the declared surface, so the table resolves them through
 * `live_rpc_endpoints`.
 *
 * These are the cell refusals a single request reaches with no cell in place:
 *
 * - **shape refusals with a reason** — `kind` inside `data` on create
 *   (`cell_kind_in_data`), `cell_get` naming neither `id` nor `path`
 *   (`cell_get_requires_id_or_path`), and `cell_field_list` /
 *   `cell_item_list` naming neither or both of their endpoints (the
 *   `*_requires_*` reasons). Each is `invalid_params` (400) carrying the reason
 *   the spec module declares for it.
 * - **grant miss** — revoking a grant id that names no grant is 404
 *   `cell_grant_not_found`, for an admin and a non-admin alike.
 * - **`cell_list` pagination bounds** — `limit` below 1, past
 *   `CELL_LIST_LIMIT_MAX`, or non-integer, and an `offset` negative or past
 *   `Number.MAX_SAFE_INTEGER`, are `invalid_params` (400); `limit` at the max
 *   is admitted. The refusal pins `status` only, like the admin lists' bounds
 *   rows.
 * - **schema refusals come first** — a bad page refuses ahead of the
 *   handler's reasoned checks: anonymous `cell_list` naming `created_by` with
 *   `limit: 0`, and a relation list with a bad endpoint pair and `limit: 0`,
 *   are the reason-less 400 the schema step answers, not the handler's reason
 *   (pinned across spines by the differential); so is anonymous `cell_list`
 *   naming a `shared_with` other than `'me'`, and an `order_by` /
 *   `order_direction` outside its enum is refused rather than defaulted.
 * - **closed input values** — a grant principal's `role` off the name
 *   grammar, and a `cell_list` `review_state` filter outside `CellReviewState`,
 *   are the reason-less 400 the schema step answers; an unregistered role on
 *   the grammar reaches the handler, which masks a missing cell as 404; an
 *   anonymous caller is the 401 whatever the role, ahead of the input. An
 *   actor principal naming no actor on no cell is the cell's 404: the manage
 *   gate answers before the live-actor check.
 * - **prototype keys** — an own `__proto__` key in cell `data`, `policy`, or a
 *   clone patch, at any depth, or at the top of `cell_list`'s params, is the
 *   dispatcher's `params_proto_key` refusal (400), ahead of every schema.
 * - **integral spellings** — `limit` / `offset` read `5.0`, `1e1` and `-0` as
 *   the integers they spell and refuse a fraction, sent through `params_json`
 *   so the spelling survives.
 *
 * Refusals that need a cell in place — a taken item position, reviewing a
 * non-contribution, the IDOR masks — stay in the imperative cell suites.
 *
 * Each `note` cites the spec module that states its property.
 *
 * @module
 */

import {
	CELL_LIST_LIMIT_MAX,
	ERROR_CELL_GET_REQUIRES_ID_OR_PATH,
	ERROR_CELL_KIND_IN_DATA,
	ERROR_CELL_NOT_FOUND
} from '#lib/auth/cell_action_specs.ts';
import { ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET } from '#lib/auth/cell_field_action_specs.ts';
import { ERROR_CELL_GRANT_NOT_FOUND } from '#lib/auth/cell_grant_action_specs.ts';
import { ERROR_CELL_ITEM_LIST_REQUIRES_PARENT_OR_CHILD } from '#lib/auth/cell_item_action_specs.ts';
import { NAME_LENGTH_MAX } from '#lib/auth/name_schema.ts';
import { ERROR_AUTHENTICATION_REQUIRED, ERROR_PARAMS_PROTO_KEY } from '#lib/http/error_schemas.ts';
import type { ConformanceCase } from '#lib/testing/cross_backend/conformance_case.ts';

/** A well-formed UUID that names no cell or grant. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const shape_cases: Array<ConformanceCase> = [
	{
		name: 'fresh non-admin → cell_create with kind inside data → 400 cell_kind_in_data',
		request: {
			method: 'cell_create',
			as: 'fresh_non_admin',
			params: { kind: 'note', data: { kind: 'note' } }
		},
		expect: { status: 400, error_reason: ERROR_CELL_KIND_IN_DATA },
		note: 'auth/cell_action_specs.ts `ERROR_CELL_KIND_IN_DATA` — `kind` is the top-level column, never a `data` key'
	},
	{
		name: 'keeper → cell_get with neither id nor path → 400 cell_get_requires_id_or_path',
		request: { method: 'cell_get', as: 'keeper', params: {} },
		expect: { status: 400, error_reason: ERROR_CELL_GET_REQUIRES_ID_OR_PATH },
		note: 'auth/cell_action_specs.ts `ERROR_CELL_GET_REQUIRES_ID_OR_PATH`'
	},
	...(
		[
			['neither', {}],
			['both', { source_id: NIL_UUID, target_id: NIL_UUID }]
		] as const
	).map(([label, params]): ConformanceCase => ({
		name: `keeper → cell_field_list naming ${label} endpoint → 400 cell_field_list_requires_source_or_target`,
		request: { method: 'cell_field_list', as: 'keeper', params },
		expect: { status: 400, error_reason: ERROR_CELL_FIELD_LIST_REQUIRES_SOURCE_OR_TARGET },
		note: 'auth/cell_field_action_specs.ts — exactly one of `source_id` / `target_id`'
	})),
	...(
		[
			['neither', {}],
			['both', { parent_id: NIL_UUID, child_id: NIL_UUID }]
		] as const
	).map(([label, params]): ConformanceCase => ({
		name: `keeper → cell_item_list naming ${label} endpoint → 400 cell_item_list_requires_parent_or_child`,
		request: { method: 'cell_item_list', as: 'keeper', params },
		expect: { status: 400, error_reason: ERROR_CELL_ITEM_LIST_REQUIRES_PARENT_OR_CHILD },
		note: 'auth/cell_item_action_specs.ts — exactly one of `parent_id` / `child_id`'
	}))
];

const grant_cases: Array<ConformanceCase> = (['keeper', 'fresh_non_admin'] as const).map(
	(as): ConformanceCase => ({
		name: `${as === 'keeper' ? 'admin' : 'fresh non-admin'} → cell_grant_revoke {grant_id: NIL} → 404 cell_grant_not_found`,
		request: { method: 'cell_grant_revoke', as, params: { grant_id: NIL_UUID } },
		expect: { status: 404, error_reason: ERROR_CELL_GRANT_NOT_FOUND },
		note: 'auth/cell_grant_action_specs.ts `ERROR_CELL_GRANT_NOT_FOUND` — a grant miss'
	})
);

const pagination_note =
	'auth/cell_action_specs.ts `CellListInput` — `limit` is bounded to [1, `CELL_LIST_LIMIT_MAX`] and `offset` to >= 0, so an out-of-range page is refused, not clamped';

const refused_page = (label: string, params: Record<string, unknown>): ConformanceCase => ({
	name: `keeper → cell_list ${label} → 400`,
	request: { method: 'cell_list', as: 'keeper', params },
	expect: { status: 400, error_reason: null },
	note: pagination_note
});

const pagination_cases: Array<ConformanceCase> = [
	refused_page('{limit: 0}', { limit: 0 }),
	refused_page('{limit: max + 1}', { limit: CELL_LIST_LIMIT_MAX + 1 }),
	refused_page('{limit: 1.5}', { limit: 1.5 }),
	refused_page('{offset: -1}', { offset: -1 }),
	refused_page('{offset: 1e16}', { offset: 1e16 }),
	{
		name: 'keeper → cell_list {limit: max} → 200',
		request: { method: 'cell_list', as: 'keeper', params: { limit: CELL_LIST_LIMIT_MAX } },
		expect: { status: 200 },
		note: `${pagination_note}; the max itself is a valid page`
	}
];

const schema_first_note =
	'the TS schema refuses a bad page before the handler runs, so the handler’s reason never answers';

const schema_first_cases: Array<ConformanceCase> = [
	{
		name: 'anonymous → cell_list {created_by: NIL, limit: 0} → 400',
		request: { method: 'cell_list', as: 'anonymous', params: { created_by: NIL_UUID, limit: 0 } },
		expect: { status: 400, error_reason: null },
		note: `${pagination_note}; ${schema_first_note} (not cell_list_created_by_requires_auth)`
	},
	{
		name: "anonymous → cell_list {shared_with: 'bogus'} → 400",
		request: { method: 'cell_list', as: 'anonymous', params: { shared_with: 'bogus' } },
		expect: { status: 400, error_reason: null },
		note: `auth/cell_action_specs.ts \`CellListInput\` — \`shared_with\` is \`literal('me')\`; ${schema_first_note} (not cell_list_shared_with_requires_auth)`
	},
	...(['order_by', 'order_direction'] as const).map((key): ConformanceCase => ({
		name: `keeper → cell_list {${key}: 'bogus'} → 400`,
		request: { method: 'cell_list', as: 'keeper', params: { [key]: 'bogus' } },
		expect: { status: 400, error_reason: null },
		note: `auth/cell_action_specs.ts \`CellListInput\` — \`${key}\` is a \`literals\`, so another value is refused, not defaulted`
	})),
	{
		name: 'keeper → cell_field_list naming neither endpoint, {limit: 0} → 400',
		request: { method: 'cell_field_list', as: 'keeper', params: { limit: 0 } },
		expect: { status: 400, error_reason: null },
		note: `auth/cell_relation_list_limit.ts — ${schema_first_note}`
	},
	{
		name: 'keeper → cell_item_list naming both endpoints, {limit: 0} → 400',
		request: {
			method: 'cell_item_list',
			as: 'keeper',
			params: { parent_id: NIL_UUID, child_id: NIL_UUID, limit: 0 }
		},
		expect: { status: 400, error_reason: null },
		note: `auth/cell_relation_list_limit.ts — ${schema_first_note}`
	}
];

const grant_role_note =
	'auth/cell_grant_action_specs.ts `CellGrantPrincipalInput` — a role-shaped principal’s `role` is a `RoleName`, so a string off the name grammar is the reason-less schema refusal, ahead of the manage-tier 404 mask; a name on the grammar reaches the handler';

const review_state_filter_note =
	'auth/cell_action_specs.ts `CellListInput` — the `review_state` filter is a `CellReviewState`, so another value is the reason-less schema refusal rather than a filter matching nothing';

/** A role-shaped `cell_grant_create` on a cell that doesn't exist. */
const grant_role_params = (role: string) => ({
	cell_id: NIL_UUID,
	level: 'viewer',
	principal: { kind: 'role', role }
});

const input_cases: Array<ConformanceCase> = [
	...(
		[
			['off the name grammar', 'Not_A_Role'],
			['past NAME_LENGTH_MAX', 'a'.repeat(NAME_LENGTH_MAX + 1)],
			['empty', ''],
			['with a space', 'a b']
		] as const
	).map(([label, role]): ConformanceCase => ({
		name: `keeper → cell_grant_create with a role ${label} → 400`,
		request: { method: 'cell_grant_create', as: 'keeper', params: grant_role_params(role) },
		expect: { status: 400, error_reason: null },
		note: grant_role_note
	})),
	{
		name: 'keeper → cell_grant_create with an unregistered role on the grammar, NIL cell → 404 cell_not_found',
		request: { method: 'cell_grant_create', as: 'keeper', params: grant_role_params('nobody') },
		expect: { status: 404, error_reason: ERROR_CELL_NOT_FOUND },
		note: grant_role_note
	},
	{
		name: 'keeper → cell_grant_create with an unregistered role at NAME_LENGTH_MAX, NIL cell → 404 cell_not_found',
		request: {
			method: 'cell_grant_create',
			as: 'keeper',
			params: grant_role_params('a'.repeat(NAME_LENGTH_MAX))
		},
		expect: { status: 404, error_reason: ERROR_CELL_NOT_FOUND },
		note: grant_role_note
	},
	{
		name: 'keeper → cell_grant_create, NIL actor, NIL cell → 404 cell_not_found',
		request: {
			method: 'cell_grant_create',
			as: 'keeper',
			params: {
				cell_id: NIL_UUID,
				level: 'viewer',
				principal: { kind: 'actor', actor_id: NIL_UUID }
			}
		},
		expect: { status: 404, error_reason: ERROR_CELL_NOT_FOUND },
		note: 'auth/cell_grant_actions.ts `create_cell_grant_actions` — the manage gate answers before the live-actor check, so a missing cell masks a missing actor'
	},
	{
		name: 'anonymous → cell_grant_create with a role off the name grammar → 401',
		request: {
			method: 'cell_grant_create',
			as: 'anonymous',
			params: grant_role_params('Not_A_Role')
		},
		expect: { status: 401, error_reason: ERROR_AUTHENTICATION_REQUIRED },
		note: `${grant_role_note}; authentication answers before the input is decoded`
	},
	...(['bogus', 'Pending', '', null, 1] as const).map((review_state): ConformanceCase => {
		const shown = typeof review_state === 'string' ? `'${review_state}'` : String(review_state);
		return {
			name: `keeper → cell_list {review_state: ${shown}} → 400`,
			request: { method: 'cell_list', as: 'keeper', params: { review_state } },
			expect: { status: 400, error_reason: null },
			note: review_state_filter_note
		};
	}),
	{
		name: "keeper → cell_list {review_state: 'pending'} → 200",
		request: { method: 'cell_list', as: 'keeper', params: { review_state: 'pending' } },
		expect: { status: 200 },
		note: review_state_filter_note
	}
];

const proto_note =
	'actions/perform_action.ts step 5 — an own `__proto__` key anywhere in params is refused before the input schema, so cell `data` and `policy` never store one';

/** A case whose params are `json`, parsed so an own `__proto__` stays a key. */
const proto_case = (
	name: string,
	method: string,
	as: 'keeper' | 'anonymous',
	json: string,
	verb?: 'GET'
): ConformanceCase => ({
	name: `${as} → ${method}${verb ? ' via GET' : ''} ${name} → 400 params_proto_key`,
	request: { method, as, params: JSON.parse(json), ...(verb && { verb }) },
	expect: { status: 400, error_reason: ERROR_PARAMS_PROTO_KEY },
	note: proto_note
});

const proto_cases: Array<ConformanceCase> = [
	proto_case(
		'with data.__proto__',
		'cell_create',
		'keeper',
		'{"kind":"note","data":{"__proto__":{"x":1},"label":"l"}}'
	),
	proto_case(
		'with __proto__ deep in data',
		'cell_create',
		'keeper',
		'{"kind":"note","data":{"a":{"b":[{"__proto__":{}}]}}}'
	),
	proto_case(
		'with policy.__proto__',
		'cell_create',
		'keeper',
		'{"kind":"note","data":{},"policy":{"__proto__":{}}}'
	),
	proto_case(
		'with data.__proto__',
		'cell_update',
		'keeper',
		`{"cell_id":"${NIL_UUID}","data":{"__proto__":{"x":1}}}`
	),
	proto_case(
		'with with_data_patch.__proto__',
		'cell_clone',
		'keeper',
		`{"source_id":"${NIL_UUID}","with_data_patch":{"__proto__":{"x":1}}}`
	),
	proto_case(
		'with policy.__proto__',
		'cell_policy_set',
		'keeper',
		`{"cell_id":"${NIL_UUID}","policy":{"__proto__":{}}}`
	),
	proto_case('with a top-level __proto__', 'cell_list', 'anonymous', '{"__proto__":{}}'),
	proto_case('with a top-level __proto__', 'cell_list', 'anonymous', '{"__proto__":{}}', 'GET'),
	proto_case('with a top-level __proto__', 'cell_list', 'keeper', '{"__proto__":{}}', 'GET')
];

const integral_note =
	'An `integer` reads any integral spelling — `5.0`, `1e1`, `-0` — and refuses a fraction; the Rust fields decode through `fuz_http::deserialize_wire_int`. `params_json` keeps the spelling `JSON.stringify` would normalize';

/** A case whose params go out as `json`, verbatim. */
const spelled_case = (
	as: 'keeper' | 'anonymous',
	method: string,
	json: string,
	expect: ConformanceCase['expect'],
	verb?: 'GET'
): ConformanceCase => ({
	name: `${as} → ${method}${verb ? ' via GET' : ''} ${json} → ${expect.status}`,
	request: { method, as, params_json: json, ...(verb && { verb }) },
	expect,
	note: integral_note
});

const integral_cases: Array<ConformanceCase> = [
	spelled_case('anonymous', 'cell_list', '{"limit":5.0}', { status: 200 }),
	spelled_case('anonymous', 'cell_list', '{"limit":5.0}', { status: 200 }, 'GET'),
	spelled_case('keeper', 'cell_list', '{"limit":5.0,"offset":1e1}', { status: 200 }),
	spelled_case('keeper', 'cell_list', '{"limit":1e1}', { status: 200 }),
	spelled_case('keeper', 'cell_list', '{"offset":-0}', { status: 200 }),
	spelled_case('keeper', 'cell_list', '{"limit":-0}', { status: 400, error_reason: null }),
	spelled_case('keeper', 'cell_list', '{"limit":5.5}', { status: 400, error_reason: null }),
	spelled_case('keeper', 'cell_list', '{"offset":9007199254740992}', {
		status: 400,
		error_reason: null
	}),
	// JS-canonical fractions serde_json's default float parse rounds onto an
	// integer: TS refuses, Rust admits unless `float_roundtrip` is on
	spelled_case('keeper', 'cell_list', '{"limit":0.9999999999999999}', {
		status: 400,
		error_reason: null
	}),
	spelled_case('keeper', 'cell_list', '{"offset":4503599627370495.5}', {
		status: 400,
		error_reason: null
	}),
	// a NIL endpoint names no cell, so an admitted page answers the miss — a
	// refused limit would be the 400 ahead of it
	spelled_case('keeper', 'cell_item_list', `{"parent_id":"${NIL_UUID}","limit":5.0}`, {
		status: 404,
		error_reason: ERROR_CELL_NOT_FOUND
	}),
	spelled_case('keeper', 'cell_item_list', `{"parent_id":"${NIL_UUID}","limit":5.5}`, {
		status: 400,
		error_reason: null
	}),
	spelled_case('keeper', 'cell_field_list', `{"source_id":"${NIL_UUID}","limit":5.0}`, {
		status: 404,
		error_reason: ERROR_CELL_NOT_FOUND
	}),
	spelled_case('keeper', 'cell_field_list', `{"source_id":"${NIL_UUID}","limit":5.5}`, {
		status: 400,
		error_reason: null
	})
];

export const conformance_cell_cases: ReadonlyArray<ConformanceCase> = [
	...shape_cases,
	...grant_cases,
	...pagination_cases,
	...schema_first_cases,
	...input_cases,
	...proto_cases,
	...integral_cases
];
