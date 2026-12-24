/**
 * The libpq side of a Postgres `DATABASE_URL`: what `createdb` and `dropdb` need to
 * reach its server, and the URL with another database or with its password redacted.
 *
 * A URL is parsed with `new URL`, which refuses some that libpq takes, such as
 * `postgres://u:p@/db?host=/run/postgresql`. Those throw a `TypeError` that
 * leaves the URL out, except in `parse_db_name`, which returns `null`.
 *
 * URL rewrites edit the raw query pairs, never `URLSearchParams`, which
 * reserializes every value form-encoded: a space becomes `+`, which libpq reads
 * as a literal plus (`options=-c%20search_path%3Dapp` would arrive broken).
 *
 * @module
 */

import { is_pg_database_url } from './create_db.ts';

/**
 * `new URL`, whose own error carries the whole URL, password included.
 *
 * @throws TypeError when `url` doesn't parse, with an error that leaves the URL out
 */
const parse_database_url = (url: string): URL => {
	if (!URL.canParse(url)) throw new TypeError('Invalid URL');
	return new URL(url);
};

/** A raw query pair's key, percent-decoded as libpq decodes it, or `null` for a malformed escape. */
const to_query_key = (pair: string): string | null => {
	try {
		return decodeURIComponent(pair.split('=', 1)[0]!);
	} catch {
		return null;
	}
};

/** The raw pairs of a URL's query (`url.search` without its `?`), empty pairs dropped. */
const to_query_pairs = (url: URL): Array<string> =>
	url.search
		.slice(1)
		.split('&')
		.filter((pair) => pair !== '');

/**
 * Rewrite a URL's query pair by pair, leaving every pair the rewrite keeps
 * byte for byte as it was. Empty pairs (`&&`) are dropped.
 *
 * @param rewrite - takes each raw pair and its decoded key, `null` for a key with a
 *   malformed escape, and returns the pair's replacement, or `null` to drop it
 * @mutates url - replaces its `search`
 */
export const rewrite_query_pairs = (
	url: URL,
	rewrite: (pair: string, key: string | null) => string | null
): void => {
	if (!url.search) return;
	const pairs: Array<string> = [];
	for (const pair of to_query_pairs(url)) {
		const next = rewrite(pair, to_query_key(pair));
		if (next !== null) pairs.push(next);
	}
	url.search = pairs.join('&');
};

/**
 * The database name of a `postgres://` or `postgresql://` URL, percent-decoded.
 *
 * `null` for another scheme, a URL that doesn't parse, one that names no database,
 * and a name with a malformed percent-escape.
 */
export const parse_db_name = (url: string): string | null => {
	if (!is_pg_database_url(url) || !URL.canParse(url)) return null;
	try {
		return decodeURIComponent(new URL(url).pathname.slice(1)) || null;
	} catch {
		return null; // a malformed percent-escape
	}
};

/**
 * The maintenance database a client program connects to in order to create or
 * drop `database`: `postgres`, or `template1` when `database` is `postgres`
 * itself, since a database can't be dropped over a connection to it.
 */
export const to_maintenance_database_name = (database: string): string =>
	database === 'postgres' ? 'template1' : 'postgres';

/**
 * The URL a client program connects through to create or drop `database`:
 * `server_url` with the database in its path replaced by the maintenance database
 * (`to_maintenance_database_name`).
 *
 * The password in the userinfo and the `password` query parameter are removed,
 * since any local user can read a program's argv from the process list. The
 * program gets it in its environment instead (`to_postgres_password_env`). Any
 * fragment is dropped. Other query parameters are kept.
 *
 * @param server_url - a `postgres://` URL on the target server
 * @param database - the database being created or dropped
 * @throws TypeError when `server_url` doesn't parse
 */
export const to_maintenance_database_url = (server_url: string, database: string): string => {
	const url = parse_database_url(server_url);
	url.pathname = `/${to_maintenance_database_name(database)}`;
	url.password = '';
	// libpq reads a fragment as part of the database name
	url.hash = '';
	rewrite_query_pairs(url, (pair, key) => (key === 'password' ? null : pair));
	return url.href;
};

/**
 * The environment that hands a client program the password `database_url`
 * carries: `{PGPASSWORD}`, or `{}` when it has none or an empty one. libpq reads
 * `PGPASSWORD` ahead of `~/.pgpass`. A `password` query parameter wins over the
 * userinfo's, as in libpq, and the last of several wins.
 *
 * @param database_url - a `postgres://` URL
 * @returns the environment to add, or `null` when the password has a malformed percent-escape
 * @throws TypeError when `database_url` doesn't parse
 */
export const to_postgres_password_env = (database_url: string): Record<string, string> | null => {
	const url = parse_database_url(database_url);
	let raw: string | null = null;
	for (const pair of to_query_pairs(url)) {
		if (to_query_key(pair) !== 'password') continue;
		const eq = pair.indexOf('=');
		raw = eq === -1 ? '' : pair.slice(eq + 1);
	}
	raw ??= url.password;
	if (raw === '') return {};
	try {
		return { PGPASSWORD: decodeURIComponent(raw) };
	} catch {
		return null;
	}
};

/**
 * Whether `createdb`'s stderr says that `database` already exists. The text is the
 * server's, in its `lc_messages`, so only an English message is recognized.
 */
export const is_createdb_already_exists = (stderr: string, database: string): boolean =>
	stderr.includes(`database "${database}" already exists`);

/**
 * The argv for `createdb` to create `database`, never prompting for a password.
 * Without `server_url`, the libpq environment names the server.
 *
 * The URL's password is left out: pass it in the program's environment
 * (`to_postgres_password_env`).
 *
 * @param server_url - a `postgres://` URL on the target server
 * @throws TypeError when `server_url` doesn't parse
 */
export const to_createdb_args = (database: string, server_url?: string): Array<string> => [
	'--no-password',
	...(server_url === undefined
		? []
		: [`--maintenance-db=${to_maintenance_database_url(server_url, database)}`]),
	// so a name beginning with `-` stays an operand
	'--',
	database
];

/**
 * The argv for `dropdb` to drop `database` if it exists, never prompting for a
 * password.
 *
 * The URL's password is left out: pass it in the program's environment
 * (`to_postgres_password_env`).
 *
 * @param server_url - a `postgres://` URL on the target server
 * @throws TypeError when `server_url` doesn't parse
 */
export const to_dropdb_args = (database: string, server_url: string): Array<string> => [
	'--if-exists',
	'--no-password',
	`--maintenance-db=${to_maintenance_database_url(server_url, database)}`,
	'--',
	database
];

/**
 * `database_url` with the database in its path replaced by `database`, and the
 * rest kept: a connection to another database on the same server, as the same role.
 *
 * A name with a `#` or `?` is escaped in the URL, and `pg` doesn't unescape it, so
 * it connects to a database named with the `%23` or `%3F`.
 *
 * @param database_url - a `postgres://` URL on the target server
 * @param database - the name itself, not percent-encoded
 * @throws TypeError when `database_url` doesn't parse
 */
export const with_database_name = (database_url: string, database: string): string => {
	const url = parse_database_url(database_url);
	// the setter takes a `%` as an escape's start
	url.pathname = `/${database.replaceAll('%', '%25')}`;
	return url.href;
};

/** What `redact_database_url` returns for a URL it hides, as `display_db_url` (`db/status.ts`) prints it. */
const HIDDEN_DATABASE_URL = '(not a URL; hidden)';

/**
 * A database URL for a message, with the password in its userinfo and its
 * `password` and `sslpassword` query parameters each replaced by `REDACTED`.
 *
 * It is `(not a URL; hidden)` for a URL with a fragment, or with an unencoded `@`
 * after its host and port, since either can be left by a password whose `/`, `?`,
 * or `#` isn't encoded. A URL whose database name or query parameter holds an `@` of
 * its own, such as `user=me@example.com`, is hidden too: write it as `%40` to have the
 * URL shown.
 *
 * @param database_url - a `postgres://` URL
 * @throws TypeError when `database_url` doesn't parse
 */
export const redact_database_url = (database_url: string): string => {
	const url = parse_database_url(database_url);
	if (url.hash || (url.pathname + url.search).includes('@')) return HIDDEN_DATABASE_URL;
	if (url.password) url.password = 'REDACTED';
	// the raw pairs, so every other parameter prints as written
	rewrite_query_pairs(url, (pair, key) =>
		key === 'password' || key === 'sslpassword' ? `${key}=REDACTED` : pair
	);
	return url.href;
};
