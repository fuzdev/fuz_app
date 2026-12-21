/**
 * The page bound the two relation lists share — `cell_field_list` and
 * `cell_member_list`, forward and reverse alike — and their `with_cells` flag,
 * which caps `limit` at `cell_list`'s cap.
 * A page is up to `limit` edges whose other end the caller can view. Both are
 * public reads, so an omitted `limit` is the default page, never unbounded:
 * anyone can pad a public cell's inbound links.
 *
 * Twin of the Rust spine's `CELL_RELATION_LIST_LIMIT_MAX` /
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

/** Cap on a relation-list page, forward and reverse alike. */
export const CELL_RELATION_LIST_LIMIT_MAX = 500;

/** The page size a relation list that omits `limit` gets, forward and reverse alike. */
export const CELL_RELATION_LIST_LIMIT_DEFAULT = 50;

/** The `limit` input of `cell_field_list` and `cell_member_list`. */
export const CellRelationListLimit = meta(
	optional(pipe(number, integer, min_value(1), max_value(CELL_RELATION_LIST_LIMIT_MAX))),
	{
		description: `The most edges a page holds, each one whose other end the caller can view — forward and reverse alike: default ${CELL_RELATION_LIST_LIMIT_DEFAULT}, max ${CELL_RELATION_LIST_LIMIT_MAX}.`
	}
);

/**
 * Error reason — a relation list asked `with_cells` beside a `limit` past
 * `CELL_LIST_LIMIT_MAX`: its cells are at most one `cell_list` `ids` batch's
 * worth, the most cells a read answers at once.
 */
export const ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT =
	'cell_relation_list_with_cells_limit' as const;

/**
 * The `with_cells` input of `cell_field_list` and `cell_member_list`: answer the
 * page's far-end cells beside its edges, each once, as the caller may see it.
 */
export const CellRelationListWithCells = meta(optional(boolean), {
	description:
		"Also answer `cells`: each distinct far end of the page's edges once, as the caller may see it; `limit` is then at most `cell_list`'s cap. Default false."
});
