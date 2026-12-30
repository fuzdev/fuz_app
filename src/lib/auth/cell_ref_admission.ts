/**
 * Possession-gated cell ref admission — the gate `cell_create`, `cell_update`,
 * and `cell_clone` run on the fact refs their `data` introduces.
 *
 * Fact serving admits a read of a hash through any cell the reader can view
 * whose `refs` carry it, and refs derive from `data` alone
 * (`derive_cell_refs`). Without this gate anyone who can write a cell could
 * name any hash they had seen (in a URL, a header, an audit row) and serve its
 * bytes through their own cell — to the world, if the cell is public — and
 * read a fact's existence off the serve answer. So a write by anyone but a
 * global admin may introduce only refs to facts its acting actor **holds**: a
 * `fact_holder` row, recorded on every put that names the actor, identical
 * bytes put by a second actor included.
 *
 * Twin of the Rust `fuz_cell_actions` `cell_ref_admission` module.
 *
 * @module
 */

import type { Json } from '@fuzdev/fuz_util/json.ts';

import { jsonrpc_errors } from '../http/jsonrpc_errors.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import type { Uuid } from '../primitive_schemas.ts';
import { derive_cell_refs } from '../db/cell_queries.ts';
import { query_fact_lock_key_share } from '../db/fact_queries.ts';
import {
	query_fact_holder_table_exists,
	query_fact_holder_unheld
} from '../db/fact_holder_queries.ts';
import { has_scoped_role, type RequestActorContext } from './request_context.ts';
import { ROLE_ADMIN } from './role_schema.ts';
import { ERROR_CELL_REF_NOT_HELD } from './cell_action_specs.ts';

/** The refusal message, the same text as the Rust spine's. */
export const CELL_REF_NOT_HELD_MESSAGE = 'cell data references a fact the caller does not hold';

/**
 * Refuse a write whose `data` introduces a fact ref the caller does not hold.
 *
 * A ref is new when `base` doesn't carry it, so a write keeps the refs someone else
 * introduced, and cloning a viewable cell keeps its refs: the bytes were already
 * readable through that cell. The answer comes from holder rows alone, so an unheld
 * hash reads the same whether or not a fact is stored under it.
 *
 * A global admin is not gated, and a scoped admin is. A database without the fact
 * chain (a consumer that mounts the cell verbs but no fact store) has no holders, so
 * every new ref from anyone but a global admin is refused there.
 *
 * Run it last before the row is written: after the 404 masks, the per-kind
 * validator, and the create authorizer.
 *
 * Each new ref's `fact` row, where one exists, is locked before possession is read
 * and until the write commits, for a global admin too. Without the lock, a write
 * could admit a ref to a fact the orphan sweep was deleting
 * (`query_orphan_facts_delete` has the protocol). A ref in `base` isn't locked: on
 * `cell_update` the cell's own committed row keeps the fact referenced, and on
 * `cell_clone`, which reads its source unlocked, a ref the source drops and the
 * sweep deletes mid-clone is left open.
 *
 * @param deps - query deps on the write's transaction
 * @param base - the refs the write already carries: `null` on `cell_create`, the cell's current refs on `cell_update`, the source row's on each row `cell_clone` writes
 * @throws ThrownJsonrpcError 403 `forbidden` with reason `cell_ref_not_held` when a new ref is unheld
 */
export const require_new_refs_held = async (
	deps: QueryDeps,
	auth: RequestActorContext,
	base: ReadonlyArray<string> | null,
	data: Json
): Promise<void> => {
	await admit_new_refs(
		deps,
		has_scoped_role(auth, ROLE_ADMIN, null) ? null : auth.actor.id,
		base,
		data
	);
};

/**
 * Lock the new refs' facts, then check `holder` holds each — or, for a `null`
 * holder (a global admin), only lock.
 */
const admit_new_refs = async (
	deps: QueryDeps,
	holder: Uuid | null,
	base: ReadonlyArray<string> | null,
	data: Json
): Promise<void> => {
	const refs = derive_cell_refs(data);
	if (refs === null) return;
	const new_refs = base === null ? refs : refs.filter((r) => !base.includes(r));
	if (new_refs.length === 0) return;
	// first, since naming a missing table would abort the transaction
	if (!(await query_fact_holder_table_exists(deps))) {
		if (holder === null) return;
		throw not_held();
	}
	await query_fact_lock_key_share(deps, new_refs);
	if (holder === null) return;
	if ((await query_fact_holder_unheld(deps, holder, new_refs)).length > 0) throw not_held();
};

const not_held = () =>
	jsonrpc_errors.forbidden(CELL_REF_NOT_HELD_MESSAGE, { reason: ERROR_CELL_REF_NOT_HELD });
