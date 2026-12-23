/**
 * The `limit` and `with_cells` inputs that the two relation lists, `cell_field_list`
 * and `cell_member_list`, share in both directions.
 *
 * A page is up to `limit` edges whose other end the caller can view. Both lists are
 * public reads, and anyone can pad a public cell's inbound links, so an omitted
 * `limit` is the default page, never unbounded.
 *
 * Twin of the Rust spine's `CELL_RELATION_LIST_LIMIT_MAX` and
 * `CELL_RELATION_LIST_LIMIT_DEFAULT`.
 *
 * @module
 */

import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	boolean,
	integer,
	max_value,
	min_value,
	number,
	optional,
	pipe
} from '@fuzdev/fuz_schema/schema.ts';

/** The most edges a relation-list page asks for. More is refused. */
export const CELL_RELATION_LIST_LIMIT_MAX = 500;

/** The page size of a relation list that omits `limit`. */
export const CELL_RELATION_LIST_LIMIT_DEFAULT = 50;

export const CellRelationListLimit = meta(
	optional(pipe(number, integer, min_value(1), max_value(CELL_RELATION_LIST_LIMIT_MAX))),
	{
		description: `The most edges a page holds, each one whose other end the caller can view — forward and reverse alike: default ${CELL_RELATION_LIST_LIMIT_DEFAULT}, max ${CELL_RELATION_LIST_LIMIT_MAX}.`
	}
);

/**
 * Error reason — a relation list asked `with_cells` beside a `limit` past
 * `CELL_LIST_LIMIT_MAX`, the most cells one `cell_list` answers.
 */
export const ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT =
	'cell_relation_list_with_cells_limit' as const;

/**
 * The `with_cells` input of `cell_field_list` and `cell_member_list`. The `cells` it
 * adds can lack a far end that was deleted or hidden since the page's edges were read
 * (`query_far_end_cells_json`).
 */
export const CellRelationListWithCells = meta(optional(boolean), {
	description:
		"Also answer `cells`: each distinct far end of the page's edges once, as the caller may see it; `limit` is then at most `cell_list`'s cap. Default false."
});
