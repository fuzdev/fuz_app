/**
 * The base shape of a cell's `data`, which a consumer can read without knowing the
 * cell's kind. A per-kind schema spreads its `def`
 * (`loose_object({...CellData.def, ...})`), and is enforced only by the consumer's
 * `validate_data` (`CellActionDeps`).
 *
 * **Discipline**: a field joins `CellData` only when at least two
 * consumers in different domains read it generically, as `label` (list and index
 * rendering) and `summary` (card subtitle and share-target description) are.
 * Otherwise it stays per-kind.
 *
 * @module
 */

import { loose_object, optional, string, type Infer } from '@fuzdev/fuz_schema/schema.ts';
import type { Json } from '@fuzdev/fuz_util/json.ts';

/**
 * Base cell `data`. The schema passes any other key through unvalidated. The verbs
 * refuse some that it admits:
 *
 * - `kind`, a top-level column (`CellJson`), so there is one source of truth
 *   (`ERROR_CELL_KIND_IN_DATA`)
 * - an own `__proto__` key, or a key or string holding U+0000, at any depth, which the
 *   dispatcher refuses in all params (`ERROR_PARAMS_PROTO_KEY`, `ERROR_PARAMS_NUL`)
 */
export const CellData = loose_object({
	label: optional(string),
	summary: optional(string)
});
export type CellData = Infer<typeof CellData>;

/**
 * `data` as the `Json` the JSONB column takes, unchecked. A `CellData` that came off
 * the wire is JSON, though its type allows a value of any type under an extra key.
 */
export const cell_data_to_json = (data: CellData): Json => data as unknown as Json;
