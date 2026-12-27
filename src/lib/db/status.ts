/**
 * Database status for CLI and dev workflows, read with no app server running:
 * connectivity, table row counts, and migration state. `query_db_status` returns
 * it as data, `format_db_status` renders the report, and `display_db_url` the URL
 * for its header.
 *
 * Migrations are checked as `run_migrations` checks them, by name and then by
 * checksum, so a history the runner would refuse reports a `divergence` even where
 * the counts match.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';

import type { Db } from './db.ts';
import {
	find_checksum_mismatches,
	query_schema_version_has_checksum,
	type ChecksumMismatch,
	type MigrationNamespace
} from './migrate.ts';

/**
 * A divergence between the recorded migration tracker and the code's list.
 *
 * Each kind is a state `run_migrations` refuses to boot against, with a
 * `MigrationError` whose message says how to repair it.
 *
 * Twin of the Rust `fuz_db` `Divergence` enum, whose `BinaryOlder` holds the
 * unknown names in place of the `applied` count.
 */
export type Divergence =
	| {
			/** An applied name doesn't match the code's name at `position`. */
			kind: 'name_mismatch';
			/** Index of the first mismatch, from 0, with the tracker in sequence order. */
			position: number;
			/** The name recorded in the tracker at `position`. */
			applied: string;
			/** The name the code declares at `position`. */
			expected: string;
	  }
	| {
			/**
			 * The tracker records more migrations than the code declares: the
			 * binary is older, or the code's list was shortened.
			 */
			kind: 'binary_older';
			/** Count recorded in the tracker. */
			applied: number;
			/** Count the code declares. */
			declared: number;
	  }
	/** The first entry whose recorded checksum differs from the code's, in an append-only namespace. */
	| ({ kind: 'checksum_mismatch' } & ChecksumMismatch);

export interface MigrationStatus {
	namespace: string;
	/** Names of migrations recorded in the tracker, sequence-ascending. */
	applied_names: Array<string>;
	/**
	 * The code's names past the count applied. After a `name_mismatch`, a name that
	 * never ran can be missing here.
	 */
	pending_names: Array<string>;
	/**
	 * Whether `applied_names` is the full code array with no divergence. An
	 * `edited` entry doesn't clear it.
	 */
	up_to_date: boolean;
	/**
	 * The first applied/code divergence. Absent when the applied names are a clean
	 * prefix of the code's list and no append-only entry was edited.
	 */
	divergence?: Divergence;
	/**
	 * Every entry whose recorded checksum differs from the code's, in an editable
	 * namespace. The runner warns about each and boots, though the database may not
	 * have the shape the code expects. Empty for an append-only namespace, whose
	 * first is its `divergence`, and for one that diverges by count or name.
	 */
	edited: Array<ChecksumMismatch>;
}

export interface TableStatus {
	name: string;
	row_count: number;
}

export interface DbStatus {
	/** Whether the database answered. When it didn't, the lists are empty. */
	connected: boolean;
	/** Why the database couldn't be reached. Set only then. */
	error?: string;
	/** The length of `tables`. */
	table_count: number;
	/** The `public` schema's tables and views, by name. */
	tables: Array<TableStatus>;
	/** One for each namespace asked about, in order. */
	migrations: Array<MigrationStatus>;
}

const has_table = async (db: Db, table_name: string): Promise<boolean> => {
	const row = await db.query_one<{ exists: boolean }>(
		`SELECT EXISTS (
			SELECT 1 FROM information_schema.tables
			WHERE table_schema = 'public' AND table_name = $1
		) as exists`,
		[table_name]
	);
	return row?.exists ?? false;
};

/**
 * Classify one namespace's tracker rows against the code's list.
 *
 * The order is the runner's (`run_migrations`): the count, then the names by
 * position, then the checksums. A change to either has to be made to both, or the
 * report calls a database up to date that the runner refuses.
 *
 * @param applied_rows - the tracker's rows for `ns`, sequence-ascending, empty when
 *   there is no tracker
 */
const migration_status = (
	ns: MigrationNamespace,
	applied_rows: ReadonlyArray<{ name: string; checksum: string | null }>
): MigrationStatus => {
	const applied_names = applied_rows.map((r) => r.name);
	const code_names = ns.migrations.map((m) => m.name);
	const declared = code_names.length;
	const applied = applied_names.length;

	let divergence: Divergence | undefined;
	let edited: Array<ChecksumMismatch> = [];
	if (applied > declared) {
		divergence = { kind: 'binary_older', applied, declared };
	} else {
		const position = applied_names.findIndex((name, i) => name !== code_names[i]);
		if (position !== -1) {
			divergence = {
				kind: 'name_mismatch',
				position,
				applied: applied_names[position]!,
				expected: code_names[position]!
			};
		} else {
			const mismatches = find_checksum_mismatches(ns, applied_rows);
			if (ns.editable) edited = mismatches;
			else if (mismatches[0]) divergence = { kind: 'checksum_mismatch', ...mismatches[0] };
		}
	}

	return {
		namespace: ns.namespace,
		applied_names,
		pending_names: code_names.slice(Math.min(applied, declared)),
		up_to_date: applied === declared && divergence === undefined,
		...(divergence ? { divergence } : {}),
		edited
	};
};

/**
 * Query a database's connectivity, tables, and migration state, for a CLI
 * `db:status` command.
 *
 * It modifies nothing: a tracker created without the `checksum` column stays without
 * it, and reads as holding no checksums. A database with no tracker reads as having
 * applied nothing. Each table's rows are counted with a full `COUNT(*)`.
 *
 * @param namespaces - the namespaces to report on; without it, `migrations` is empty
 * @returns the status, with `connected: false` and `error` when the first query fails
 * @throws Error the driver's, when a later query fails, such as a count of a table
 *   dropped since it was listed
 */
export const query_db_status = async (
	db: Db,
	namespaces?: ReadonlyArray<MigrationNamespace>
): Promise<DbStatus> => {
	// check connectivity
	try {
		await db.query('SELECT 1');
	} catch (err) {
		return {
			connected: false,
			error: to_error_message(err),
			table_count: 0,
			tables: [],
			migrations: []
		};
	}

	// list tables with row counts
	const table_rows = await db.query<{ table_name: string }>(
		`SELECT table_name FROM information_schema.tables
		 WHERE table_schema = 'public'
		 ORDER BY table_name`
	);

	const tables: Array<TableStatus> = [];
	for (const { table_name } of table_rows) {
		// a table's name can hold a double quote, and one the catalog or an earlier
		// `search_path` schema has too would be read there without the schema
		const result = await db.query_one<{ count: string }>(
			`SELECT COUNT(*) as count FROM public."${table_name.replaceAll('"', '""')}"`
		);
		tables.push({
			name: table_name,
			row_count: result ? parseInt(result.count, 10) : 0
		});
	}

	// check migration state
	const migrations: Array<MigrationStatus> = [];
	if (namespaces?.length) {
		const sv_exists = await has_table(db, 'schema_version');
		const checksum_sql =
			sv_exists && (await query_schema_version_has_checksum(db)) ? 'checksum' : 'NULL AS checksum';
		for (const ns of namespaces) {
			const applied_rows = sv_exists
				? await db.query<{ name: string; checksum: string | null }>(
						`SELECT name, ${checksum_sql} FROM schema_version
						 WHERE namespace = $1
						 ORDER BY sequence ASC`,
						[ns.namespace]
					)
				: [];
			migrations.push(migration_status(ns, applied_rows));
		}
	}

	return {
		connected: true,
		table_count: tables.length,
		tables,
		migrations
	};
};

/** Render a `ChecksumMismatch` as its detail line. Twin of the Rust `ChecksumMismatch` `Display`. */
const format_checksum_mismatch = (m: ChecksumMismatch): string =>
	`position ${m.position}: \`${m.name}\` is recorded with checksum ${m.applied}, code has ${m.expected}`;

/**
 * Render a `Divergence` as the operator-facing detail line. Twin of the Rust
 * `Divergence` `Display`.
 */
const format_divergence = (divergence: Divergence): string => {
	switch (divergence.kind) {
		case 'name_mismatch':
			return `position ${divergence.position}: database has \`${divergence.applied}\`, code has \`${divergence.expected}\``;
		case 'binary_older':
			return `database has ${divergence.applied} applied but code declares ${divergence.declared} (binary older than database)`;
		case 'checksum_mismatch':
			return format_checksum_mismatch(divergence);
	}
};

/**
 * The code's declared migration count, the report's denominator. A binary-older
 * history has it in its divergence, since its tracker holds more rows than the code
 * declares.
 */
const declared_count = (m: MigrationStatus): number =>
	m.divergence?.kind === 'binary_older'
		? m.divergence.declared
		: m.applied_names.length + m.pending_names.length;

/**
 * Format a `DbStatus` as the body of the human-facing operator report.
 *
 * A `tables:` count with one aligned `name  N rows` line per table, then a
 * `migrations:` header (always printed, even with no namespaces) and one
 * aligned line per namespace: its state (`up-to-date`, `PENDING <n>`, or
 * `DIVERGED`), `applied/declared`, and the latest applied name (`(none)` when
 * nothing is applied). A diverged namespace adds a `diverged:` line. Any other adds
 * an `edited:` line for each of its `edited` entries, then a `pending:` line naming
 * the tail when there is one. A failed connection renders the single
 * line `connection: FAILED (<error>)`. Every line ends in a newline.
 *
 * The `database status` and `url:` header is the calling script's to print, since a
 * `DbStatus` holds no URL. Twin of the Rust `fuz_db`'s `format_db_status`: keep the
 * two byte-identical for a connected status.
 */
export const format_db_status = (status: DbStatus): string => {
	if (!status.connected) {
		return `  connection: FAILED${status.error ? ` (${status.error})` : ''}\n`;
	}

	const lines: Array<string> = [`  tables: ${status.table_count}`];

	const table_width = Math.max(0, ...status.tables.map((t) => t.name.length));
	for (const t of status.tables) {
		lines.push(`    ${t.name.padEnd(table_width)}  ${t.row_count} rows`);
	}

	lines.push('');
	lines.push('  migrations:');

	const ns_width = Math.max(0, ...status.migrations.map((m) => m.namespace.length));
	const detail_indent = `    ${''.padEnd(ns_width)}    `;
	for (const m of status.migrations) {
		const state = m.divergence
			? 'DIVERGED'
			: m.up_to_date
				? 'up-to-date'
				: `PENDING ${m.pending_names.length}`;
		const latest = m.applied_names.at(-1) ?? '(none)';
		lines.push(
			`    ${m.namespace.padEnd(ns_width)}  ${state.padEnd(12)} ${m.applied_names.length}/${declared_count(m)}  latest: ${latest}`
		);
		if (m.divergence) {
			lines.push(`${detail_indent}diverged: ${format_divergence(m.divergence)}`);
			continue;
		}
		for (const mismatch of m.edited) {
			lines.push(`${detail_indent}edited: ${format_checksum_mismatch(mismatch)}`);
		}
		if (m.pending_names.length > 0) {
			lines.push(`${detail_indent}pending: ${m.pending_names.join(', ')}`);
		}
	}

	return lines.join('\n') + '\n';
};

/** Printed in place of a database URL `display_db_url` won't render. */
const UNPARSEABLE_DB_URL = '(not a URL; hidden)';

/** The port printed when the URL names none. */
// TODO node-postgres dials `PGPORT` there when it is set
const DEFAULT_PG_PORT = '5432';

const MALFORMED_ESCAPE = /%(?![0-9A-Fa-f]{2})/;
const HOSTNAME = /^[A-Za-z0-9._-]+$/;
const SOCKET_DIR = /^\/[A-Za-z0-9._/-]*$/;
const MISPARSED_USER = /[?=&/#]/;
const PORT = /^\d{1,5}$/;

/**
 * A host as `display_db_url` prints it, or `null` when it isn't an IP literal,
 * a hostname, or a socket directory. An IPv6 literal serializes through
 * `new URL`, which canonicalizes it.
 */
const display_host = (host: string): string | null => {
	if (SOCKET_DIR.test(host)) return host.replaceAll('/', '%2F');
	if (HOSTNAME.test(host)) return host;
	if (!host.includes(':')) return null;
	try {
		return new URL(`http://[${host}]`).hostname;
	} catch {
		return null;
	}
};

/**
 * Render a database URL for printing, as `postgres://[user@]host:port[/dbname]`,
 * without its password, query, or fragment.
 *
 * As in node-postgres, a `user`, `host`, or `port` query parameter overrides the
 * URL's own, and a `dbname` one is ignored. The scheme prints as `postgres://`
 * for `postgresql://` too. A URL with no port prints `5432`, even where `PGPORT` sends
 * node-postgres to another.
 *
 * The user and database name print percent-encoded, so neither can put a control
 * character in the terminal or an `@` that poses as the separator. An IPv6 host
 * prints canonically, in brackets. A Unix-socket directory prints with each `/` as
 * `%2F`. A `file://` (PGlite) or `memory://` (pglet) URL prints as scheme,
 * host, and path.
 *
 * The whole line is `(not a URL; hidden)` when:
 *
 * - `new URL` rejects the input, or its scheme is none of those above
 * - a percent-escape is malformed (`%ZZ`), or the user, host, or database name
 *   doesn't decode
 * - there is no host, or it is neither an IP literal, a hostname of
 *   `A-Z a-z 0-9 . _ -`, nor a socket directory of those characters and `/`
 * - the port isn't a number up to 65535
 * - the user holds `?`, `=`, `&`, `/`, or `#`, or an unencoded `@` follows the host
 *   and port. A password with an unencoded `/`, `?`, or `#` leaves such an `@`
 *   (`user:12/rest@host`)
 *
 * Twin of the Rust `fuz_db` CLI's `display_db_url`, which reads the URL as
 * tokio-postgres does, so the two can differ: a `dbname=` parameter names the
 * database there.
 */
export const display_db_url = (url: string): string => {
	if (MALFORMED_ESCAPE.test(url)) return UNPARSEABLE_DB_URL;
	try {
		const parsed = new URL(url);
		if (parsed.protocol === 'file:' || parsed.protocol === 'memory:') {
			return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
		}
		if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
			return UNPARSEABLE_DB_URL;
		}
		// a password with an unencoded `/`, `?`, or `#` leaves the separator here
		if ((parsed.pathname + parsed.search + parsed.hash).includes('@')) return UNPARSEABLE_DB_URL;
		// the last of a repeated parameter, as node-postgres reads it
		const get_param = (name: string): string | undefined => parsed.searchParams.getAll(name).at(-1);
		const user = get_param('user') || decodeURIComponent(parsed.username);
		const param_host = get_param('host');
		const host = display_host(
			param_host || decodeURIComponent(parsed.hostname.replace(/^\[(.*)\]$/, '$1'))
		);
		const port = get_param('port') || parsed.port || DEFAULT_PG_PORT;
		// pg-connection-string moves an encoded socket host into the path when a
		// query `host=` replaces it
		const pathname =
			param_host && /^%2f/i.test(parsed.hostname)
				? `/${parsed.hostname}${parsed.pathname}`
				: parsed.pathname;
		const dbname = decodeURI(pathname.slice(1));
		if (host === null || MISPARSED_USER.test(user) || !PORT.test(port) || Number(port) > 65535) {
			return UNPARSEABLE_DB_URL;
		}
		let shown = 'postgres://';
		if (user) shown += `${encodeURIComponent(user)}@`;
		shown += `${host}:${port}`;
		if (dbname) shown += `/${encodeURIComponent(dbname)}`;
		return shown;
	} catch {
		// `new URL`, a decode, or an encode of a lone surrogate threw
		return UNPARSEABLE_DB_URL;
	}
};
