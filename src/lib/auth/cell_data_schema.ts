/**
 * Generic cell-data base schema.
 *
 * The wire-side shape every cell consumer can read without per-kind
 * knowledge: a permissive bag with two universally-relevant typed
 * fields. A per-kind schema spreads its `def`
 * (`loose_object({...CellData.def, ...})`).
 *
 * Loose object (`@fuzdev/fuz_schema`'s `loose_object`): arbitrary additional
 * fields pass through unvalidated, preserving the "unknown kinds ship without
 * RPC churn" property. Per-kind
 * shape enforcement is opt-in via the `validate_data` deps slot — see
 * `auth/cell_actions.ts`.
 *
 * **Discipline**: a field joins `CellData` only when at least two
 * consumers in different domains read it generically. `label` (list/index
 * rendering) and `summary` (card subtitle + share-target description) meet
 * this bar. Future candidates require evidence of generic usage — otherwise
 * they stay per-kind.
 *
 * **`kind` is not in here, and is rejected if present.** Like `visibility`,
 * a cell's `kind` is a top-level column (`cell.kind` on `CellJson` /
 * `CellRow`), not content metadata — it is the capability / identity axis a
 * creation authorizer gates on, write-once at birth. A stray `kind` key
 * inside `data` is a fail-loud `ERROR_CELL_KIND_IN_DATA` at the create /
 * update / clone-patch boundary (single source of truth). Access control
 * (`cell.visibility`) is likewise a peer column, enforced by the view rule
 * reading the column directly (no JSON dive).
 *
 * **An own `__proto__` key never reaches this schema.** The dispatcher
 * refuses params holding one at any depth (`ERROR_PARAMS_PROTO_KEY`), so
 * stored `data` carries none — the loose object would drop a top-level one
 * silently and keep a nested one.
 *
 * @module
 */

import { loose_object, optional, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import type { Json } from '@fuzdev/fuz_util/json.ts';

/**
 * Base cell-data shape. All fields optional; loose mode admits arbitrary
 * additional keys so apps can attach metadata or stage new kinds without
 * touching the wire schema. `kind` lives on the top-level `cell.kind`
 * column, not here (see the module doc).
 */
export const CellData = loose_object({
	label: optional(string),
	summary: optional(string)
});
export type CellData = Infer<typeof CellData>;

/**
 * `data` as the `Json` the JSONB column takes. A validated `CellData` is JSON
 * at runtime; its inferred type isn't assignable only because `optional`
 * fields read `T | undefined`.
 */
export const cell_data_to_json = (data: CellData): Json => data as unknown as Json;
