/**
 * The `self_service_role_set` action's spec, schemas, and error reasons.
 *
 * Client-safe: the handler and its query imports are in
 * `auth/self_service_role_actions.ts`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import { boolean, literal, object, type Infer } from '@fuzdev/fuz_schema/schema.ts';

import type { RequestResponseActionSpec } from '../actions/action_spec.ts';
import { ActingActor } from '../primitive_schemas.ts';
import { RoleName } from './role_schema.ts';

/** Error reason: the role is outside the deployment's eligible set (`SelfServiceRoleActionsOptions.eligible_roles`). */
export const ERROR_ROLE_NOT_SELF_SERVICE_ELIGIBLE = 'role_not_self_service_eligible' as const;

/**
 * Error reason: the caller asked to enable a role an admin revoked from the
 * account, and no one outside the account has granted it since
 * (`query_account_global_role_revoke_stands`).
 */
export const ERROR_ROLE_SELF_SERVICE_REVOKED = 'role_self_service_revoked' as const;

export const SelfServiceRoleSetInput = object({
	role: meta(RoleName, { description: 'Role to toggle. Must be in the configured allowlist.' }),
	enabled: meta(boolean, {
		description:
			'Desired post-call state. `true` grants if not held; `false` revokes if held. Idempotent in both directions.'
	}),
	acting: ActingActor
});
export type SelfServiceRoleSetInput = Infer<typeof SelfServiceRoleSetInput>;

/**
 * Output for `self_service_role_set`. `enabled` repeats the input, and `changed` is
 * `false` when the call wrote nothing.
 *
 * Both rest on the grants loaded before the call's transaction, so they can be wrong
 * when two calls race: two enables can both answer `changed: true` for the one grant,
 * and a disable can answer `enabled: false` over a grant an enable has just made.
 */
export const SelfServiceRoleSetOutput = object({
	ok: literal(true),
	enabled: boolean,
	changed: boolean
});
export type SelfServiceRoleSetOutput = Infer<typeof SelfServiceRoleSetOutput>;

/**
 * Toggles one of the caller's own global roles. The rules are in
 * `auth/self_service_role_actions.ts`.
 *
 * `rate_limit: 'account'` bounds the audit rows a caller can write by flapping the role:
 * each change, and each refusal of an admin-revoked role, writes at least one.
 *
 * Session-only, so a leaked API token can't use it to grant its account a role
 * (`docs/security.md` §Credential-channel gating).
 */
export const self_service_role_set_action_spec = {
	method: 'self_service_role_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: SelfServiceRoleSetInput,
	output: SelfServiceRoleSetOutput,
	async: true,
	description:
		'Toggle a self-service role. Idempotent in both directions — `changed: false` when post-call state already matched the request.',
	rate_limit: 'account'
} satisfies RequestResponseActionSpec;

/** The self-service role action specs, for codegen and frontend registries. */
export const all_self_service_role_action_specs: ReadonlyArray<RequestResponseActionSpec> = [
	self_service_role_set_action_spec
];
