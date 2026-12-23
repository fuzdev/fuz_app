/**
 * The row a query must return, such as from an `INSERT ... RETURNING`, typed without
 * `undefined`.
 *
 * @param context - named in the error's message, as `INSERT INTO cell`
 * @throws Error if `row` is `undefined`
 */
export const assert_row = <T>(row: T | undefined, context?: string): T => {
	if (row === undefined) {
		throw new Error(
			context
				? `Expected row from ${context}, but got undefined`
				: 'Expected INSERT RETURNING to produce a row, but got undefined'
		);
	}
	return row;
};
