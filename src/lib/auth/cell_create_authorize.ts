/**
 * The create authorizer — the consumer's rule for who may create what, as a
 * root or under a parent. Twin of the Rust `fuz_cell_actions` create
 * authorizer.
 *
 * @module
 */

import type { ActionContext } from '../actions/action_types.ts';
import type { Uuid } from '../primitive_schemas.ts';
import type { RequestActorContext } from './request_context.ts';
import type { CellData } from './cell_data_schema.ts';

/**
 * Input to `CellCreateAuthorize.authorize` — the TS twin of the Rust
 * `CellCreateAuthorizeInput`. **Parent-aware**: it carries the directory
 * context (`parent_id`, the parent's `kind`, the handler-resolved `root_id`),
 * so the authorizer checks the edge without a read of its own.
 */
export interface CellCreateAuthorizeInput {
	/** The cell's `kind` (the top-level `cell.kind` value); `null` for a typeless cell. */
	kind: string | null;
	/** The cell `data` the create writes (kind-free — a `kind` key is rejected upstream). For content-aware rules (e.g. a pre-screen). */
	data: CellData;
	/** The immediate container. `null` = a root; otherwise a cell created under that parent. */
	parent_id: Uuid | null;
	/** The immediate container's `kind` column, read by the handler with the parent — so an authorizer checks the parent → child edge (which kinds may sit under which) without a read of its own. `null` for a root and for a typeless parent. */
	parent_kind: string | null;
	/** The governing root of the directory subtree (`parent.root_id ?? parent.id`). `null` for a root. A missing or soft-deleted root answers `cell_not_found` before the authorizer runs. */
	root_id: Uuid | null;
}

/**
 * An authorizer's decision — the TS twin of the Rust `CellCreateVerdict`.
 * `{allow: false}` denies: the handler surfaces a 403 `cell_create_forbidden`
 * for a viewable parent or a root creation.
 */
export interface CellCreateVerdict {
	allow: boolean;
}

/**
 * Opt-in, parent-aware create authorizer — the TS twin of the Rust
 * `CellCreateAuthorize` trait. Omitted = open create.
 *
 * `authorize` gates both roots (`parent_id = null`) and cells created under a
 * parent, and every cell `cell_clone` writes (as a parentless create of the
 * source's kind); it answers "may *this actor* create *this kind* here?". It
 * runs after `validate_data` and after the handler resolves the parent (an
 * unviewable parent or a missing or soft-deleted root already 404-masks
 * before this runs). `ctx` is the request's: every caller has side effects,
 * so `ctx.db` is the request transaction, and an impl needing more than the
 * input (a content pre-screen, say) reads through it. **Read-only** — the
 * authorizer decides, it never writes; a write would commit or roll back with
 * the request, and nothing enforces this but the impl.
 */
export interface CellCreateAuthorize {
	authorize: (
		auth: RequestActorContext,
		input: CellCreateAuthorizeInput,
		ctx: ActionContext
	) => CellCreateVerdict | Promise<CellCreateVerdict>;
}
