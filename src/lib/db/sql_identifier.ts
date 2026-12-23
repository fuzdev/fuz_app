/**
 * Validates an identifier that has to be interpolated into SQL. PostgreSQL
 * parameterizes values only, so a table or column name, or an alias, can't be a
 * `$1`.
 *
 * @module
 */

/**
 * Matches a name of ASCII letters, digits, and underscores that doesn't start with
 * a digit. Such a name is safe to interpolate, but may not work unquoted: `select`
 * is a reserved word, and PostgreSQL folds `User` to `user`.
 */
export const VALID_SQL_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Return `name` when it matches `VALID_SQL_IDENTIFIER`. Call it before
 * interpolating a name into SQL.
 *
 * @throws Error when it doesn't match, the empty string included
 */
export const assert_valid_sql_identifier = (name: string): string => {
	if (!VALID_SQL_IDENTIFIER.test(name)) {
		throw new Error(`Invalid SQL identifier: ${name}`);
	}
	return name;
};
