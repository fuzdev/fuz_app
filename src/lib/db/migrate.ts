/**
 * Identity-tracked database migration runner.
 *
 * Migrations are `{name, sql}` objects in ordered arrays, grouped by
 * namespace, as in the Rust spine. A `schema_version` table records one row per
 * applied migration — `(namespace, name, sequence, applied_at, checksum)` — and
 * the runner verifies at boot that the applied list is a name-prefix of the
 * code's migration array, and that each recorded checksum is the code's.
 *
 * **`name` is descriptive identity, not a version ordinal.** The runner orders
 * by the `sequence` column and matches `name` by array position — it never
 * parses the name — so `name` carries *what the migration is*
 * (`full_cell_schema`, `role_grant_offer_and_scoped_role_grants`), and the
 * redundant `_vN` ordinal is avoided (it would only duplicate `sequence`, and
 * a `cell_v0` name tempts editing "v0" in place). `name` is half the
 * `schema_version` PK (with `namespace`), so a rename is an identity change
 * every already-migrated DB sees as `name-divergence-at-N`. This is also the
 * cross-impl contract: the TS and Rust spines must record byte-identical
 * `(namespace, name, sequence, checksum)` so a consumer can swap backends over
 * one DB.
 *
 * **`checksum` is the text a row is accepted as** (`migration_checksum`): the
 * text that ran, which the runner records, or the one a person brought the
 * database to by hand (`docs/migrations.md` §Accept an edited migration). A
 * recorded checksum that differs from the code's means this build's text isn't
 * that one: the entry was edited since, or this build is the older one. An
 * append-only namespace refuses the boot (`checksum-mismatch`); one declared
 * `MigrationNamespace.editable` logs a warning for each such entry and goes on.
 * A row with no checksum passes and is never given one: `baseline` writes none,
 * nor did a runner from before the column, and nothing in the database says what
 * text it ran.
 *
 * **Schema stability is per namespace** (`docs/migrations.md` §Schema
 * stability). A namespace is append-only unless it declares itself editable.
 * `fuz_auth` and `fuz_facts` are append-only: append a new entry, never edit one
 * that has shipped. `fuz_cell` is editable: its single `full_cell_schema` entry
 * is rewritten in place. A database that must keep its data is brought to the
 * new body by hand; others drop and re-bootstrap. A consumer's own namespaces
 * choose for themselves.
 *
 * **Chain-level transactions**: All pending migrations in a namespace run in
 * a single transaction. Any failure rolls back every migration in that run —
 * no partial-state recovery. This rules out non-transactional DDL (e.g.,
 * `CREATE INDEX CONCURRENTLY`); run those out of band.
 *
 * **Chain idempotency, not migration idempotency**: the chain-tx wraps every
 * migration replayed in a single boot, so an individual migration may
 * temporarily produce intermediate state that a later migration reverses
 * (e.g. `full_auth_schema` creates an index that
 * `role_grant_offer_and_scoped_role_grants` drops; chain-tx hides this from
 * observers). What matters is that the *committed end state*
 * matches; the in-tx steps may not be individually idempotent against an
 * arbitrary mid-chain target.
 *
 * **Forward-only**: No down-migrations.
 *
 * **Advisory locking**: each namespace's chain transaction lifts the pool's
 * session timeouts (a lock wait is bounded at a minute) and then takes
 * `pg_advisory_xact_lock` on the namespace's key, so concurrent boots over
 * one database take turns: the second waits for the first's commit, then
 * reads its migrations applied. The lock is transaction-scoped because a
 * pool hands each `Db.query` whichever client is free — a session lock and
 * its unlock could land on different clients, leaving the lock held on an
 * idle one. Inside the transaction there is nothing to unlock and so nothing
 * to leak: the commit or rollback releases it. The Rust spine takes a
 * session `pg_advisory_lock` on the same `bigint` key, and the two forms
 * conflict, so a TS and a Rust boot take turns too. Without the lock the
 * `(namespace, name)` PK keeps a migration from recording twice, but two
 * chains running at once collide on their own DDL and the loser's boot
 * fails. The read after the lock sees the winner's commit only at READ
 * COMMITTED, the default: under REPEATABLE READ the transaction's snapshot
 * predates the lock's wait, so `create_app_backend` refuses a database at any
 * other default before it migrates (`ensure_read_committed`). pglet and
 * PGlite take the lock as Postgres does.
 *
 * @module
 */

import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import { hash_blake3 } from '@fuzdev/fuz_util/hash_blake3.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { Db } from './db.ts';
import { pg_error_code } from './pg_error.ts';
import { split_sql_statements } from './sql_statements.ts';

/**
 * A single migration: a stable `name` and the SQL it runs, inside the chain's
 * transaction. Twin of the Rust `fuz_db::Migration`.
 *
 * `sql` holds one statement or several (`split_sql_statements`, which refuses
 * a text it can't split), with no parameters. A statement that fails rolls
 * back the entire chain. A step that depends on what the database holds is
 * written in SQL, as a condition of the statement (`IF NOT EXISTS`,
 * `WHERE …`) or a `DO` block. It holds no transaction control (`BEGIN`,
 * `COMMIT`, `ROLLBACK`): a `COMMIT` or `ROLLBACK` would end the chain's
 * transaction, and its lock with it.
 */
export interface Migration {
	readonly name: string;
	readonly sql: string;
}

/**
 * The checksum the runner records with an applied migration: the BLAKE3 of its
 * raw `sql` as UTF-8, 64 lowercase hex, comments and whitespace included. Twin
 * of the Rust `fuz_db::migration_checksum`.
 *
 * @param sql - the migration's `sql`
 * @returns the hex digest
 */
export const migration_checksum = (sql: string): string => hash_blake3(sql);

/**
 * A named group of ordered migrations.
 *
 * A consumer builds one as a plain literal under a name of its own; the spine's
 * namespaces (`reserved_migration_namespaces`) come from
 * `create_spine_migration_namespace`. Array index = position in the chain. Whether a
 * namespace's entries may change after they ship is its own rule
 * (`docs/migrations.md` §Schema stability), declared by `editable`.
 */
export interface MigrationNamespace {
	readonly namespace: string;
	readonly migrations: ReadonlyArray<Migration>;
	/**
	 * Whether an entry may be edited in place after a database has run it. The
	 * edit doesn't reach that database, so its boot logs a warning for each edited
	 * entry instead of refusing. Omitted or `false`, the namespace is append-only.
	 */
	readonly editable?: boolean;
}

/** Result of running migrations for a single namespace. */
export interface MigrationResult {
	namespace: string;
	/** Migrations applied in this run, in sequence-ascending (execution) order. */
	applied_names: Array<string>;
}

/**
 * Tagged error vocabulary for `run_migrations` and `baseline`.
 *
 * Callers branch on `.kind` rather than matching error messages — message
 * text is for operators, not control flow.
 */
export type MigrationErrorKind =
	| 'namespace-reserved'
	| 'binary-older-than-db'
	| 'name-divergence-at-N'
	| 'checksum-mismatch'
	| 'migration-failed'
	| 'migration-lock-failed'
	| 'baseline-name-not-in-code'
	| 'baseline-name-out-of-order'
	| 'baseline-namespace-already-populated';

/** Structured context passed alongside a `MigrationError`. */
export interface MigrationErrorContext {
	namespace?: string;
	at_index?: number;
	unknown_names?: ReadonlyArray<string>;
	cause?: unknown;
}

/**
 * Tagged error thrown by `run_migrations` and `baseline`.
 *
 * Branch on `.kind`; the message carries an operator-facing remediation hint.
 */
export class MigrationError extends Error {
	readonly kind: MigrationErrorKind;
	readonly namespace?: string;
	readonly at_index?: number;
	readonly unknown_names?: ReadonlyArray<string>;

	constructor(kind: MigrationErrorKind, message: string, context?: MigrationErrorContext) {
		super(message, context?.cause !== undefined ? { cause: context.cause } : undefined);
		this.name = 'MigrationError';
		this.kind = kind;
		this.namespace = context?.namespace;
		this.at_index = context?.at_index;
		this.unknown_names = context?.unknown_names;
	}
}

/**
 * Migration namespace names reserved by the spine: auth (`fuz_auth`), cells
 * (`fuz_cell`), and facts (`fuz_facts`) — the Rust spine's
 * `RESERVED_NAMESPACES`. Only a namespace built by
 * `create_spine_migration_namespace` runs under one: `run_migrations` and
 * `baseline` refuse any other `MigrationNamespace` bearing one of these names,
 * so a consumer can't mint tracker rows that collide with a spine chain's.
 * Typed as `ReadonlyArray<string>` (not a literal tuple) so `.includes()`
 * accepts any namespace string without a cast.
 */
export const reserved_migration_namespaces: ReadonlyArray<string> = [
	'fuz_auth',
	'fuz_cell',
	'fuz_facts'
];

/** The spine namespaces whose entries are edited in place (`MigrationNamespace.editable`). */
const editable_spine_namespaces: ReadonlyArray<string> = ['fuz_cell'];

/** The namespace objects the spine built, the only ones admitted under a reserved name. */
const spine_migration_namespaces: WeakSet<MigrationNamespace> = new WeakSet();

/**
 * Build a spine module's own migration namespace (auth, cells, facts) — the
 * one form `run_migrations` and `baseline` admit under a
 * `reserved_migration_namespaces` name. Admission is by object identity, so
 * consumers splice the exported object itself (`CELL_MIGRATION_NS`), never a
 * copy; consumer code builds a plain `MigrationNamespace` literal instead. The
 * object, its list and its entries are frozen, and the mode follows from the
 * name, so a consumer can't change the mode or the chain of the namespace it
 * splices.
 *
 * @param namespace - one of `reserved_migration_namespaces`
 * @param migrations - the chain, in execution order
 * @returns the namespace, frozen and registered as the spine's
 * @throws Error when `namespace` is not a reserved name
 */
export const create_spine_migration_namespace = (
	namespace: string,
	migrations: ReadonlyArray<Migration>
): MigrationNamespace => {
	if (!reserved_migration_namespaces.includes(namespace)) {
		throw new Error(
			`migration namespace "${namespace}" is built as a spine namespace but is not a reserved spine name; build a plain MigrationNamespace instead`
		);
	}
	const ns: MigrationNamespace = Object.freeze({
		namespace,
		migrations: Object.freeze(migrations.map((m) => Object.freeze({ ...m }))),
		editable: editable_spine_namespaces.includes(namespace)
	});
	spine_migration_namespaces.add(ns);
	return ns;
};

/**
 * Refuse a namespace bearing a `reserved_migration_namespaces` name unless the
 * spine built it (`create_spine_migration_namespace`). `run_migrations` and
 * `baseline` run this before touching the database; a server assembly can
 * call it to refuse a bad chain earlier.
 *
 * @param namespaces - the chain to check
 * @throws MigrationError with `kind` `namespace-reserved`, naming the first offending namespace
 */
export const assert_migration_namespaces = (
	namespaces: ReadonlyArray<MigrationNamespace>
): void => {
	for (const ns of namespaces) {
		if (
			reserved_migration_namespaces.includes(ns.namespace) &&
			!spine_migration_namespaces.has(ns)
		) {
			throw new MigrationError(
				'namespace-reserved',
				`migration namespace "${ns.namespace}" is reserved for the spine; a consumer namespace must choose a different name. ` +
					`Hint: to run the spine's own chain, pass its exported namespace object, not a copy.`,
				{ namespace: ns.namespace }
			);
		}
	}
};

const SCHEMA_VERSION_DDL = `
CREATE TABLE IF NOT EXISTS schema_version (
  namespace  TEXT        NOT NULL,
  name       TEXT        NOT NULL,
  sequence   INTEGER     NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checksum   TEXT,
  PRIMARY KEY (namespace, name),
  UNIQUE (namespace, sequence)
)`;

/**
 * The `schema_version` DDL's outcomes when a concurrent boot created the table
 * first: `CREATE TABLE IF NOT EXISTS` checks for the table before taking any
 * lock, so two boots can both pass the check, and the loser then trips the
 * catalog's unique index (`23505`) or finds the relation (`42P07`) or a
 * constraint (`42710`) already there. The Rust runner tolerates the same codes.
 */
const SCHEMA_VERSION_DDL_RACE_CODES: ReadonlyArray<string> = ['23505', '42P07', '42710'];

/**
 * Whether the `schema_version` tracker has its `checksum` column. A tracker
 * created before the column lacks it until a runner adds it, so a reader that
 * must not write asks first.
 *
 * @nodocs
 * @param db - the database instance
 * @returns `false` when the column, or the tracker itself, is absent
 */
export const query_schema_version_has_checksum = async (db: Db): Promise<boolean> =>
	(
		await db.query(
			`SELECT 1 FROM information_schema.columns
			 WHERE table_schema = current_schema()
			   AND table_name = 'schema_version' AND column_name = 'checksum'`
		)
	).length > 0;

/**
 * Create the `schema_version` table, or add its `checksum` column to one created
 * without it. It runs before any namespace's lock, so concurrent boots run it
 * at once: the race to create the table is tolerated
 * (`SCHEMA_VERSION_DDL_RACE_CODES`), and `ADD COLUMN IF NOT EXISTS` looks for the
 * column once it holds the table's lock, so the later of two boots adds nothing.
 *
 * The `ALTER` takes the table's exclusive lock, so it runs only when the column
 * is absent, and in a transaction exempt from the pool's timeouts: another
 * boot's chain can hold the table for as long as its migrations take.
 */
const ensure_schema_version_table = async (db: Db, log: Logger | undefined): Promise<void> => {
	try {
		await db.query(SCHEMA_VERSION_DDL);
	} catch (err) {
		const code = pg_error_code(err);
		if (code === null || !SCHEMA_VERSION_DDL_RACE_CODES.includes(code)) throw err;
		log?.debug(`schema_version DDL raced (${code}); another boot won`);
	}
	if (await query_schema_version_has_checksum(db)) return;
	await db.transaction(async (tx) => {
		await lift_session_timeouts(tx);
		await tx.query('ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT');
	});
};

/** An applied entry whose recorded checksum differs from the code's. */
export interface ChecksumMismatch {
	/** The entry's position in the chain. */
	position: number;
	/** The migration's name, the same in the tracker and the code. */
	name: string;
	/** The checksum recorded in the tracker, of the text the row is accepted as. */
	applied: string;
	/** The checksum of the code's text. */
	expected: string;
}

/**
 * The applied entries whose recorded checksum differs from the code's, in chain
 * order. A row with no checksum never mismatches. The one rule both
 * `run_migrations` and `query_db_status` apply, each after the length and name
 * checks, so `applied` pairs with the code's list by position.
 *
 * @nodocs
 * @param ns - the namespace and its code-side migrations
 * @param applied - the tracker's rows for `ns`, sequence-ascending
 * @returns the mismatches, empty when none
 */
export const find_checksum_mismatches = (
	ns: MigrationNamespace,
	applied: ReadonlyArray<{ checksum: string | null }>
): Array<ChecksumMismatch> => {
	const mismatches: Array<ChecksumMismatch> = [];
	for (const [position, { checksum }] of applied.entries()) {
		const migration = ns.migrations[position];
		if (checksum === null || !migration) continue;
		const expected = migration_checksum(migration.sql);
		if (checksum !== expected) {
			mismatches.push({ position, name: migration.name, applied: checksum, expected });
		}
	}
	return mismatches;
};

/**
 * The warning `run_migrations` logs for an edited entry of an editable
 * namespace. The Rust runner logs the same text.
 */
const format_checksum_warning = (namespace: string, m: ChecksumMismatch): string =>
	`migration namespace "${namespace}": applied[${m.position}] ("${m.name}") is recorded with checksum ` +
	`${m.applied} but code[${m.position}] has ${m.expected}. The entry's text changed between ` +
	`the build that ran it here and this one, so the database may not have the shape this code ` +
	`expects. Hint: if this build is the older one, run the newer; otherwise bring the database ` +
	`to that shape by hand, then set the row's checksum to the code's; a database with nothing to keep can be dropped and re-bootstrapped instead.`;

/**
 * Compute a stable advisory lock key from a namespace string — djb2 over the
 * name's UTF-8 bytes, in int32 arithmetic.
 *
 * The Rust twin hashes the same bytes and widens the int32 to the `bigint`
 * `pg_advisory_lock(bigint)` takes; this number reaches Postgres as that same
 * `bigint`, so one namespace locks one key on both spines.
 *
 * @param namespace - the migration namespace's name
 * @returns the int32 key
 */
export const namespace_lock_key = (namespace: string): number => {
	let hash = 5381;
	for (const byte of new TextEncoder().encode(namespace)) {
		hash = ((hash << 5) + hash + byte) | 0;
	}
	return hash;
};

/**
 * How long the runner waits for a lock, its namespaces' advisory locks included:
 * another boot's migrations can take a while. Finite, so a boot behind a stuck
 * one fails rather than hangs. Rust `MIGRATION_LOCK_TIMEOUT`.
 */
const MIGRATION_LOCK_TIMEOUT_MS = 60_000;

/**
 * Exempt the open transaction `tx` from the pool's session timeouts
 * (`db/db_pg.ts`): a migration may run or wait longer than a request may.
 * `SET LOCAL`, so the settings end with the transaction, ahead of the lock.
 */
const lift_session_timeouts = async (tx: Db): Promise<void> => {
	await tx.query('SET LOCAL statement_timeout = 0');
	await tx.query('SET LOCAL idle_in_transaction_session_timeout = 0');
	await tx.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
};

/**
 * Take the namespace's advisory lock in the open transaction `tx` — held
 * until it commits or rolls back (module doc, "Advisory locking"). A failed
 * lock fails the run naming the namespace, the driver error as its `cause`
 * (a cancel, or a wait past the runner's own `lock_timeout`, keeps its SQLSTATE
 * there). Twin of the Rust `MigrationError::LockFailed`.
 *
 * @throws MigrationError with `kind` `migration-lock-failed`
 */
const lock_namespace = async (tx: Db, namespace: string): Promise<void> => {
	try {
		await tx.query('SELECT pg_advisory_xact_lock($1)', [namespace_lock_key(namespace)]);
	} catch (err) {
		throw new MigrationError(
			'migration-lock-failed',
			`Namespace "${namespace}" could not take its advisory lock: ${to_error_message(err)}. ` +
				`Hint: nothing in this namespace was applied; another boot may be migrating it, ` +
				`so check for one and the connection, then retry.`,
			{ namespace, cause: err }
		);
	}
};

/** Options for `run_migrations`. */
export interface RunMigrationsOptions {
	/**
	 * Receives the warning for each edited entry of an editable namespace, which
	 * goes to `console.warn` without it, and the debug line for a tolerated
	 * `schema_version` DDL race.
	 */
	log?: Logger;
}

/**
 * Run pending migrations for each namespace.
 *
 * For each namespace, in one chain transaction: takes the namespace's
 * advisory lock, reads applied rows ordered by `sequence`, length-checks
 * (binary-older-than-db short-circuits), name-prefix-verifies, compares the
 * recorded checksums with the code's, then runs the pending tail. Each
 * migration's row is INSERTed with `sequence = max(sequence) + 1` for the
 * namespace and its `migration_checksum`. A run with nothing pending writes
 * nothing.
 *
 * **Length check before name verify** is load-bearing: a binary-older case
 * with a rename in the overlap would otherwise fire `name-divergence-at-N`
 * first and the operator would chase a phantom source-revert before
 * discovering the binary is the real problem. The checksums come last, since
 * they pair by position, which only a matching list makes meaningful.
 *
 * **Atomicity**: any failure rolls back every migration that ran in that
 * invocation. Namespaces are independent: a later namespace's failure does
 * not roll back an earlier namespace that already committed.
 *
 * **Concurrency**: the per-namespace advisory lock serializes concurrent
 * boots, TS or Rust, over one database (module doc, "Advisory locking").
 * The `schema_version` DDL runs before it, and its race with another boot
 * is tolerated.
 *
 * @param db - the database instance
 * @param namespaces - migration namespaces, processed in the order passed
 * @param options - `log` for the edited-entry warnings and the tolerated DDL race
 * @returns one result per namespace where work happened (already-up-to-date
 *   namespaces are omitted)
 * @mutates schema_version - inserts one row per applied migration, and adds the
 *   `checksum` column to a table without it
 * @throws MigrationError with `kind` of `namespace-reserved` (before touching
 *   the database), `migration-lock-failed`, `binary-older-than-db`,
 *   `name-divergence-at-N`, `checksum-mismatch`, or `migration-failed`
 */
export const run_migrations = async (
	db: Db,
	namespaces: Array<MigrationNamespace>,
	options?: RunMigrationsOptions
): Promise<Array<MigrationResult>> => {
	assert_migration_namespaces(namespaces);
	await ensure_schema_version_table(db, options?.log);

	const results: Array<MigrationResult> = [];

	for (const ns of namespaces) {
		const { namespace, migrations } = ns;
		const applied_names = await db.transaction(async (tx) => {
			await lift_session_timeouts(tx);
			await lock_namespace(tx, namespace);
			const applied = await tx.query<{
				name: string;
				sequence: number;
				checksum: string | null;
			}>(
				`SELECT name, sequence, checksum FROM schema_version
				 WHERE namespace = $1
				 ORDER BY sequence ASC`,
				[namespace]
			);

			// Step 3: length check (short-circuits before name verify)
			if (applied.length > migrations.length) {
				const unknown_names = applied.slice(migrations.length).map((r) => r.name);
				throw new MigrationError(
					'binary-older-than-db',
					`Namespace "${namespace}": database has ${applied.length} applied migrations ` +
						`but the code only knows ${migrations.length}. ` +
						`Unknown to this binary: ${unknown_names.map((n) => `"${n}"`).join(', ')}. ` +
						`Hint: run a binary that includes these migrations, ` +
						`or restore the database from a backup taken before them, ` +
						`which loses everything written since. If the code's list was shortened ` +
						`(entries removed or merged), revert that instead.`,
					{ namespace, unknown_names }
				);
			}

			// Step 4: name-prefix verify
			for (let i = 0; i < applied.length; i++) {
				const applied_name = applied[i]!.name;
				const code_name = migrations[i]!.name;
				if (applied_name !== code_name) {
					throw new MigrationError(
						'name-divergence-at-N',
						`Namespace "${namespace}": applied[${i}].name = "${applied_name}" ` +
							`but code[${i}].name = "${code_name}". ` +
							`Hint: the migrations array was reordered or renamed (revert the source ` +
							`change), OR row ${i} or earlier was deleted from the tracker ` +
							`(re-insert the missing row with a sequence value lower than the rows ` +
							`that follow it, or delete from row ${i} onward to re-apply the tail, ` +
							`only if every body from there on is idempotent).`,
						{ namespace, at_index: i }
					);
				}
			}

			// Step 5: checksums, before anything pending runs
			const mismatches = find_checksum_mismatches(ns, applied);
			if (ns.editable) {
				for (const mismatch of mismatches) {
					const warning = format_checksum_warning(namespace, mismatch);
					if (options?.log) options.log.warn(warning);
					else console.warn(warning);
				}
			} else if (mismatches.length > 0) {
				const m = mismatches[0]!;
				throw new MigrationError(
					'checksum-mismatch',
					`Namespace "${namespace}": applied[${m.position}] ("${m.name}") is recorded with checksum ` +
						`${m.applied} but code[${m.position}] has ${m.expected}. ` +
						`Hint: if this build is older than the one that ran the entry, run the newer; ` +
						`otherwise the entry was edited after this database ran it: restore its text ` +
						`and append the change as a new entry. A database with nothing to keep can be ` +
						`dropped and re-bootstrapped instead.`,
					{ namespace, at_index: m.position }
				);
			}

			// up-to-date case
			if (applied.length === migrations.length) return null;

			// Step 6: run the pending tail in this chain-tx
			let next_sequence = applied.length > 0 ? applied[applied.length - 1]!.sequence + 1 : 0;
			const names: Array<string> = [];
			for (let i = applied.length; i < migrations.length; i++) {
				const m = migrations[i]!;
				try {
					for (const statement of split_sql_statements(m.sql)) {
						await tx.query(statement);
					}
					await tx.query(
						`INSERT INTO schema_version (namespace, name, sequence, checksum)
						 VALUES ($1, $2, $3, $4)`,
						[namespace, m.name, next_sequence, migration_checksum(m.sql)]
					);
					names.push(m.name);
					next_sequence++;
				} catch (err) {
					if (err instanceof MigrationError) throw err;
					throw new MigrationError(
						'migration-failed',
						`Migration ${namespace}["${m.name}"] failed: ` +
							`${to_error_message(err)}. ` +
							`Hint: fix the migration body and retry; the chain is left at the prior committed version.`,
						{ namespace, at_index: i, cause: err }
					);
				}
			}
			return names;
		});
		if (applied_names !== null) results.push({ namespace, applied_names });
	}

	return results;
};

/** Options for `baseline`. */
export interface BaselineOptions {
	/** Receives the debug line for a tolerated `schema_version` DDL race. */
	log?: Logger;
}

/**
 * Insert tracker rows for the named migrations of a namespace **without
 * executing them**.
 *
 * Used to promote an existing schema (e.g. produced by an out-of-band
 * bootstrap, or a hand-applied DDL set) into the identity tracker.
 * `baseline()` trusts the operator-supplied list — it does not verify that
 * the schema actually matches what the named migrations would have produced.
 * Pair with a schema-assertion script post-baseline before re-enabling traffic.
 * The rows carry no checksum for the same reason, so a later edit to a baselined
 * entry goes unseen.
 *
 * Contract:
 * - Creates the `schema_version` table if missing — a promotion script can
 *   call `baseline()` against a fresh tracker with no separate DDL step.
 * - Takes the same per-namespace advisory lock as `run_migrations`, in the
 *   transaction that writes the rows.
 * - Refuses if any tracker rows already exist *for this namespace* — lets
 *   multi-call baseline scripts resume after partial failure (completed
 *   namespaces guard themselves while remaining ones still run).
 * - Verifies the supplied names are a strict prefix of the namespace's
 *   current migrations array — a name not in the array, or out of order,
 *   errors before any INSERT.
 * - Writes sequences `0..N-1` in that transaction.
 *
 * @param db - the database instance
 * @param ns - the namespace whose migrations are being baselined
 * @param names - prefix of `ns.migrations[].name` to record as already-applied
 * @param options - `log` for the tolerated DDL race
 * @mutates schema_version - inserts tracker rows for `names` without running
 *   the corresponding migration bodies
 * @throws MigrationError with `kind` of `namespace-reserved` (before touching
 *   the database), `baseline-name-not-in-code`, `baseline-name-out-of-order`,
 *   `migration-lock-failed`, or `baseline-namespace-already-populated`
 */
export const baseline = async (
	db: Db,
	ns: MigrationNamespace,
	names: ReadonlyArray<string>,
	options?: BaselineOptions
): Promise<void> => {
	assert_migration_namespaces([ns]);
	await ensure_schema_version_table(db, options?.log);

	const code_names = ns.migrations.map((m) => m.name);

	// Validate every supplied name exists in code (catches drift between cutover
	// script and deployed build before any INSERT).
	for (const name of names) {
		if (!code_names.includes(name)) {
			throw new MigrationError(
				'baseline-name-not-in-code',
				`baseline: name "${name}" is not in namespace "${ns.namespace}" migrations. ` +
					`Hint: confirm the deployed fuz_app version matches what the cutover script ` +
					`was written against — name drift between build and script is the most common cause.`,
				{ namespace: ns.namespace }
			);
		}
	}

	// Validate names are a strict prefix of code_names (catches reordering).
	for (let i = 0; i < names.length; i++) {
		if (names[i] !== code_names[i]) {
			throw new MigrationError(
				'baseline-name-out-of-order',
				`baseline: namespace "${ns.namespace}" supplied names are not a prefix of ` +
					`the code's migrations. At position ${i}: supplied "${names[i]}" but code ` +
					`expects "${code_names[i] ?? '<beyond end>'}". Hint: re-order the supplied names to match ` +
					`the code's array order.`,
				{ namespace: ns.namespace, at_index: i }
			);
		}
	}

	await db.transaction(async (tx) => {
		await lift_session_timeouts(tx);
		await lock_namespace(tx, ns.namespace);
		const existing = await tx.query<{ name: string }>(
			'SELECT name FROM schema_version WHERE namespace = $1 LIMIT 1',
			[ns.namespace]
		);
		if (existing.length > 0) {
			throw new MigrationError(
				'baseline-namespace-already-populated',
				`baseline: namespace "${ns.namespace}" already has tracker rows. ` +
					`Hint: per-namespace guard for partial-failure resume — completed namespaces ` +
					`self-skip; if you need to re-baseline, manually ` +
					`\`DELETE FROM schema_version WHERE namespace = '${ns.namespace}'\` first.`,
				{ namespace: ns.namespace }
			);
		}

		for (let i = 0; i < names.length; i++) {
			await tx.query(
				`INSERT INTO schema_version (namespace, name, sequence)
				 VALUES ($1, $2, $3)`,
				[ns.namespace, names[i], i]
			);
		}
	});
};
