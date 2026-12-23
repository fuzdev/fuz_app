/**
 * The create authorizer — the consumer's rule for who may create what, as a
 * root or under a parent. Twin of the create authorizer in the Rust
 * `fuz_cell_actions/src/cell_action_specs.rs`.
 *
 * @module
 */

import type { ActionContext } from '../actions/action_types.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { RequestActorContext } from './request_context.ts';
import type { CellData } from './cell_data_schema.ts';

/**
 * What a `CellCreateAuthorize` decides on: the new cell, and where in the directory
 * tree it goes.
 */
export interface CellCreateAuthorizeInput {
	/** The new cell's `kind`, `null` for a typeless cell. */
	kind: string | null;
	/** The `data` to be stored, for content-aware rules (e.g. a pre-screen). On a clone, the patch is merged. */
	data: CellData;
	/** The immediate container. `null` = a root; otherwise a cell created under that parent. */
	parent_id: Uuid | null;
	/** The immediate container's `kind`, so a rule on which kinds may sit under which needs no read of its own. `null` for a root and for a typeless parent. */
	parent_kind: string | null;
	/** The governing root of the directory subtree (`parent.root_id ?? parent.id`). `null` for a root. */
	root_id: Uuid | null;
}

/**
 * An authorizer's decision. `{allow: false}` answers the caller a 403
 * `cell_create_forbidden`.
 */
export interface CellCreateVerdict {
	allow: boolean;
}

/**
 * Opt-in gate on cell creation, mounted as `CellActionDeps.authorize_create`: may *this
 * actor* create *this kind* here?
 *
 * `authorize` is asked on every `cell_create`, and for every cell `cell_clone` writes,
 * as a parentless create of its original's kind. It runs after `validate_data`, and after
 * the parent is resolved: a parent the caller can't view, or a missing or deleted root,
 * has already answered 404.
 *
 * `ctx.db` is the request transaction, for a rule needing more than the input (a content
 * pre-screen, say). **Read-only** — the authorizer decides, it never writes; a write
 * would commit or roll back with the request, and nothing enforces this but the impl.
 */
export interface CellCreateAuthorize {
	authorize: (
		auth: RequestActorContext,
		input: CellCreateAuthorizeInput,
		ctx: ActionContext
	) => CellCreateVerdict | Promise<CellCreateVerdict>;
}
