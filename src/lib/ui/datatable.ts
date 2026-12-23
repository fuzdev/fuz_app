/**
 * Types and constants for the `Datatable` component.
 *
 * @module
 */

/** Default minimum column width in pixels. */
export const DATATABLE_MIN_COLUMN_WIDTH = 50;

/** Default initial column width in pixels. */
export const DATATABLE_COLUMN_WIDTH_DEFAULT = 120;

export interface DatatableColumn<T = unknown> {
	/** The row property the column shows. It is the column's identity too: no two can share one. */
	key: string & keyof T;
	label: string;
	/**
	 * The column's width in pixels until it is resized, raised to `min_width` when smaller.
	 *
	 * @default DATATABLE_COLUMN_WIDTH_DEFAULT
	 */
	width?: number;
	/**
	 * The narrowest the column gets, in pixels.
	 *
	 * @default DATATABLE_MIN_COLUMN_WIDTH
	 */
	min_width?: number;
	/**
	 * Formats a cell's value, in place of `format_value`. Unused when the `Datatable` gets a
	 * `cell` snippet.
	 */
	format?: (value: T[keyof T], row: T) => string;
}
