/**
 * Raw queries against the `fact` and `fact_ref` tables.
 *
 * Convention: `deps: QueryDeps` first, no audit side effects, mutations are
 * idempotent (`ON CONFLICT DO NOTHING`) so the same hash can be written by
 * two callers without the second observing an error.
 *
 * Higher-level lifecycle (verify-on-read, embedded-vs-referenced selection)
 * lives in `db/fact_store.ts`. Queries here are deliberately mechanical.
 *
 * @module
 */

import type { QueryDeps } from './query_deps.ts';

import type { FactHash } from '@fuzdev/fuz_util/hash_schemas.ts';
import { columns_sql, iso8601_timestamp_column, omit_columns } from './sql_columns.ts';
import { assert_valid_sql_identifier } from './sql_identifier.ts';

/** Row shape for `SELECT … FROM fact`. */
export interface FactRow {
	hash: FactHash;
	bytes: Uint8Array | null;
	external_url: string | null;
	content_type: string | null;
	// int8 (`BIGINT`): the shared `register_pg_type_parsers` makes pg read it as
	// a number like PGlite, but read sites still coerce `Number(size)` — unlike
	// `audit_log.seq`, `PgFactStore` is consumer-constructable over a raw pool
	// that may skip registration, and `size` feeds arithmetic + size-routing.
	size: number | string;
	created_at: Date;
}

/**
 * The full `fact` column set, named explicitly so a row read fails loud on
 * schema drift (see `ACCOUNT_COLUMNS` in `auth/account_queries.ts` for the
 * outage class). Keep in sync with `FactRow` and the `fact` DDL in
 * `db/fact_ddl.ts`.
 */
export const FACT_COLUMNS = [
	'hash',
	'bytes',
	'external_url',
	'content_type',
	'size',
	'created_at'
] as const satisfies ReadonlyArray<keyof FactRow>;

// `created_at` is deliberately *not* projected through
// `iso8601_timestamp_column` here, unlike every other table: these rows feed
// `PgFactStore`, whose `FactMeta.created_at` is a `Date` in the
// `@fuzdev/fuz_util` `FactStore` contract, and nothing serializes them. The
// one fact timestamp that does reach the wire — the orphan-sweep sample in
// `query_orphan_facts_list` — projects the ISO-8601 wire string.

/** `FACT_COLUMNS` minus the payload — the `FactMetaRow` projection. */
const FACT_META_COLUMNS = omit_columns(FACT_COLUMNS, 'bytes');

/** Subset returned by metadata-only queries (no `bytes` payload). */
export interface FactMetaRow {
	hash: FactHash;
	external_url: string | null;
	content_type: string | null;
	// int8 — coerced defensively at read sites, see `FactRow.size`
	size: number | string;
	created_at: Date;
}

/** Input for `query_put_fact` — one `fact` row. Twin of the Rust `PutFactInput`. */
export interface PutFactInput {
	hash: FactHash;
	bytes: Uint8Array | null;
	external_url: string | null;
	content_type: string | null;
	size: number;
}

/**
 * Idempotently insert a fact row.
 *
 * `bytes` xor `external_url` per the `fact_storage_present` CHECK
 * constraint; the caller is responsible for satisfying it (the queries
 * layer does not second-guess). Returns `true` when a new row was
 * inserted, `false` when a row already existed (caller can use this to
 * decide whether to also write `fact_ref`).
 */
export const query_put_fact = async (deps: QueryDeps, input: PutFactInput): Promise<boolean> => {
	const row = await deps.db.query_one<{ hash: FactHash }>(
		`INSERT INTO fact (hash, bytes, external_url, content_type, size)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (hash) DO NOTHING
		 RETURNING hash`,
		[input.hash, input.bytes, input.external_url, input.content_type, input.size]
	);
	return row !== undefined;
};

/**
 * Idempotently insert declared refs for a fact. No-ops on `(source_hash,
 * target_hash)` collisions and skips the round trip entirely when
 * `target_hashes` is empty.
 */
export const query_put_fact_refs = async (
	deps: QueryDeps,
	source_hash: FactHash,
	target_hashes: Array<FactHash>
): Promise<void> => {
	if (target_hashes.length === 0) return;
	await deps.db.query(
		`INSERT INTO fact_ref (source_hash, target_hash)
		 SELECT $1::text, unnest($2::text[])
		 ON CONFLICT (source_hash, target_hash) DO NOTHING`,
		[source_hash, target_hashes]
	);
};

/**
 * Fetch a fact's full row (including embedded `bytes`). Use this from
 * `FactStore.get`; cheaper accessors live below.
 */
export const query_get_fact = async (deps: QueryDeps, hash: FactHash): Promise<FactRow | null> => {
	const row = await deps.db.query_one<FactRow>(
		`SELECT ${columns_sql(FACT_COLUMNS)}
		 FROM fact WHERE hash = $1`,
		[hash]
	);
	return row ?? null;
};

/**
 * Fetch metadata only — skips the (potentially large) `bytes` column.
 */
export const query_get_fact_meta = async (
	deps: QueryDeps,
	hash: FactHash
): Promise<FactMetaRow | null> => {
	const row = await deps.db.query_one<FactMetaRow>(
		`SELECT ${columns_sql(FACT_META_COLUMNS)}
		 FROM fact WHERE hash = $1`,
		[hash]
	);
	return row ?? null;
};

/**
 * Cheap existence check. Backed by the `fact` PK index.
 */
export const query_has_fact = async (deps: QueryDeps, hash: FactHash): Promise<boolean> => {
	const row = await deps.db.query_one<{ exists: boolean }>(
		`SELECT EXISTS(SELECT 1 FROM fact WHERE hash = $1) AS exists`,
		[hash]
	);
	return row?.exists ?? false;
};

/**
 * List declared targets for a source fact. Order is unspecified; callers
 * that need stable ordering should sort.
 */
export const query_get_fact_refs = async (
	deps: QueryDeps,
	source_hash: FactHash
): Promise<Array<FactHash>> => {
	const rows = await deps.db.query<{ target_hash: FactHash }>(
		`SELECT target_hash FROM fact_ref WHERE source_hash = $1`,
		[source_hash]
	);
	return rows.map((r) => r.target_hash);
};

/**
 * Drop a fact row. Cascades `fact_ref` rows via the `ON DELETE CASCADE`
 * FK on `source_hash`. Returns the deleted row's `(size, external_url)`
 * so the caller can unlink the disk file (if any) and tally freed bytes,
 * or `null` when no row matched (idempotent: deleting an absent fact is
 * not an error).
 *
 * NOTE: this is a low-level primitive — it takes no lock and checks nothing,
 * so a fact a cell write is referencing can go with it. The orphan sweep is
 * `query_orphan_facts_delete` below; the lifecycle wrapper in
 * `PgFactStore.delete` handles the disk-file unlink.
 */
export const query_delete_fact = async (
	deps: QueryDeps,
	hash: FactHash
): Promise<{ size: number; external_url: string | null } | null> => {
	const row = await deps.db.query_one<{ size: number | string; external_url: string | null }>(
		`DELETE FROM fact WHERE hash = $1
		 RETURNING size, external_url`,
		[hash]
	);
	if (!row) return null;
	return { size: Number(row.size), external_url: row.external_url };
};

/**
 * A table column that references facts by hash — an app's own typed reference
 * to a fact, outside `cell.refs` (an attachment row, say), which the orphan
 * queries must count as keeping the fact alive.
 *
 * Each one adds `AND NOT EXISTS (SELECT 1 FROM <table> r WHERE r.<column> =
 * f.hash)` beside the live-cell clause, in every place the orphan predicate is
 * spliced: the count and the sample of `query_orphan_facts_list`, and the lock
 * and the recheck-and-delete of `query_orphan_facts_delete`. Identifiers can't
 * be bound as parameters, so `table` and `column` are interpolated; each query
 * throws before it runs any SQL when either fails `assert_valid_sql_identifier`
 * — never quoted, never guessed at — and when `table` is one of the fact
 * store's own, `FACT_STORE_TABLES`.
 *
 * The contract a referencing table meets:
 *
 * - **A foreign key from `column` to `fact(hash)`.** It is the lock the sweep
 *   meets: inserting a referencing row takes the `fact` row `FOR KEY SHARE` for
 *   its FK check and holds it to the insert's commit. The sweep takes its
 *   candidates `FOR UPDATE SKIP LOCKED`, which conflicts, so a fact an
 *   uncommitted row is referencing is skipped; and an insert that reaches a
 *   fact the sweep holds waits, then fails its FK check once the delete
 *   commits — loud, never a reference to a missing fact. A table without the
 *   FK takes no lock, and a sweep can delete a fact under a referencing row it
 *   can't yet see. `ON DELETE RESTRICT` (or the default `NO ACTION`) is the
 *   right action: the sweep never deletes a fact a committed row references,
 *   so the action only fires for a sweep that wasn't told about the table,
 *   which then fails rather than cascading the app's rows away.
 * - **An index on `column`.** The predicate probes it once per `fact` row.
 * - **The stored `blake3:<hex>` form**, as `fact.hash` holds it (the FK
 *   requires the same type and value).
 *
 * Any row keeps its fact, a soft-deleted one included: the predicate reads
 * presence alone, so a table whose tombstones should let their facts go
 * deletes the row (or nulls the column) when it tombstones it. Twin of the
 * Rust `fuz_fact::FactReferenceColumn`.
 */
export interface FactReferenceColumn {
	/**
	 * The referencing table, unqualified (it resolves on the search path).
	 * Unquoted, so it folds to lowercase and can't be a reserved word.
	 */
	readonly table: string;
	/** The column holding the referenced fact's hash. */
	readonly column: string;
}

/**
 * The fact store's own tables, which a `FactReferenceColumn` never names: a
 * reference to `fact` itself keeps every fact, and one to `fact_ref`,
 * `fact_holder`, or `memo` keeps facts the store's own rules let go, so the
 * sweep would silently delete nothing. Twin of the Rust `FACT_STORE_TABLES`.
 */
export const FACT_STORE_TABLES: ReadonlyArray<string> = Object.freeze([
	'fact',
	'fact_ref',
	'fact_holder',
	'memo'
]);

/**
 * Correlated `NOT EXISTS` over `cell` — no active (non-tombstone) cell's
 * `refs` array contains the fact's hash. Always the first clause of
 * `orphan_fact_not_referenced_sql`. Twin of the Rust
 * `ORPHAN_FACT_NOT_IN_LIVE_CELL`.
 */
const ORPHAN_FACT_NOT_IN_LIVE_CELL = `NOT EXISTS (
		   SELECT 1 FROM cell c
		   WHERE c.refs @> ARRAY[f.hash]::text[]
		     AND c.deleted_at IS NULL
		 )`;

/**
 * The orphan predicate's reference half: a fact is orphaned when no active
 * cell's `refs` contains its hash and no row of any of `references` names it.
 * Spliced into the orphan queries (the count, the sample, and the sweep's
 * lock and its delete) so the predicate is built in one place; each query
 * keeps its own `older_than` filter, which pairs `fact.created_at` with
 * `ORPHAN_FACT_NOT_RECENTLY_HELD`. Twin of the Rust function of the same name.
 *
 * @throws Error when a reference names an invalid SQL identifier or one of
 *   `FACT_STORE_TABLES`
 */
const orphan_fact_not_referenced_sql = (references: ReadonlyArray<FactReferenceColumn>): string => {
	let sql = ORPHAN_FACT_NOT_IN_LIVE_CELL;
	for (const { table, column } of references) {
		assert_valid_sql_identifier(table);
		assert_valid_sql_identifier(column);
		// unquoted, so the table folds to lowercase as it resolves
		if (FACT_STORE_TABLES.includes(table.toLowerCase())) {
			throw new Error(`A fact reference column can't name the fact store's own table: ${table}`);
		}
		sql += ` AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.${column} = f.hash)`;
	}
	return sql;
};

/**
 * The grace-window half of the orphan cutoff: no `fact_holder` row was
 * recorded (or refreshed) at or after `$1`. A dedup put adds no `fact` row,
 * so `fact.created_at` stays at the first insert — without this, an old
 * orphan an actor re-uploads looks stale, and a sweep between the upload and
 * the cell write that references it deletes the fact (and, by cascade, the
 * possession the write needs). A fact counts as recent when its own
 * `created_at` or any holder's is within the window. Served by
 * `idx_fact_holder_hash`. Twin of the Rust `ORPHAN_FACT_NOT_RECENTLY_HELD`.
 */
const ORPHAN_FACT_NOT_RECENTLY_HELD = `NOT EXISTS (
		   SELECT 1 FROM fact_holder h
		   WHERE h.hash = f.hash
		     AND h.created_at >= $1::timestamptz
		 )`;

/**
 * Summary + sample shape returned by `query_orphan_facts_list`. The sample
 * is a small page (`sample_limit` rows) shown in the admin panel so the
 * operator has *some* visibility into what they're about to delete.
 * Total `count` and `total_size_bytes` are over the full orphan set
 * (the predicate a delete selects by).
 */
export interface OrphanFactsListResult {
	count: number;
	total_size_bytes: number;
	sample: Array<{
		hash: FactHash;
		size: number;
		created_at: string;
		external_url: string | null;
	}>;
}

/**
 * Compute the "orphan facts" set: rows in `fact` where no active
 * (non-tombstone) `cell.refs` array contains the hash and no row of
 * `references` names it (the app's own typed references,
 * `FactReferenceColumn`; pass `[]` when cells are its only fact consumer).
 *
 * The `cell` join is deliberately app-coupled — `fact` lives in the
 * `fuz_facts` namespace and `cell.refs` lives in `fuz_cell` — so every app
 * that runs the orphan queries carries the `cell` table; one that references
 * facts elsewhere too names those columns in `references`.
 *
 * The `older_than` filter is the grace cutoff: a fact passes it when both
 * its `created_at` and every `fact_holder` row's are older (a re-put
 * refreshes the holder row). Pass `null` to skip the filter (the
 * list-summary preview); a delete always passes a cutoff, the current time
 * for "any orphan".
 *
 * @param deps - query deps
 * @param references - the app's typed references to facts, beside `cell.refs`
 * @param older_than - filter to facts created, and last put by any holder,
 *   before this Date (or null to skip)
 * @param sample_limit - row cap for the returned `sample`
 * @throws Error when a reference names an invalid SQL identifier or one of
 *   `FACT_STORE_TABLES`, before any query runs
 */
export const query_orphan_facts_list = async (
	deps: QueryDeps,
	references: ReadonlyArray<FactReferenceColumn>,
	older_than: Date | null,
	sample_limit: number
): Promise<OrphanFactsListResult> => {
	const not_referenced = orphan_fact_not_referenced_sql(references);
	const summary = await deps.db.query_one<{
		count: number | string;
		total: number | string | null;
	}>(
		`SELECT COUNT(*)::bigint AS count, COALESCE(SUM(size), 0)::bigint AS total
		 FROM fact f
		 WHERE ${not_referenced}
		 AND ($1::timestamptz IS NULL
		      OR (f.created_at < $1::timestamptz AND ${ORPHAN_FACT_NOT_RECENTLY_HELD}))`,
		[older_than]
	);
	const sample_rows = await deps.db.query<{
		hash: FactHash;
		size: number | string;
		created_at: string;
		external_url: string | null;
	}>(
		`SELECT hash, size, ${iso8601_timestamp_column('f', 'created_at')} AS created_at, external_url
		 FROM fact f
		 WHERE ${not_referenced}
		 AND ($1::timestamptz IS NULL
		      OR (f.created_at < $1::timestamptz AND ${ORPHAN_FACT_NOT_RECENTLY_HELD}))
		 ORDER BY f.created_at ASC, f.hash ASC
		 LIMIT $2`,
		[older_than, sample_limit]
	);
	return {
		count: Number(summary?.count ?? 0),
		total_size_bytes: Number(summary?.total ?? 0),
		sample: sample_rows.map((r) => ({
			hash: r.hash,
			size: Number(r.size),
			created_at: r.created_at,
			external_url: r.external_url
		}))
	};
};

/**
 * Delete the orphan facts past the `older_than` grace cutoff, returning the
 * deleted rows in hash order: the admin sweep's one query, run on the
 * caller's transaction. The caller unlinks each returned row's disk file once
 * that transaction commits. `references` are the app's own typed references
 * to facts, as for `query_orphan_facts_list`; pass the same set to both, or
 * the preview and the sweep disagree.
 *
 * The cutoff is required: bulk delete is always operator-scoped to a time
 * window (a "delete all" sweep passes a far-future cutoff, not `null`). It is
 * the same grace cutoff as `query_orphan_facts_list`: a fact put — or re-put,
 * deduplicated — by an actor within the window is kept, whatever its own
 * `created_at`.
 *
 * The sweep meets a cell write on the fact row. Cell ref admission
 * (`auth/cell_ref_admission.ts`) takes each fact a write newly references
 * `FOR KEY SHARE` before it reads possession; this query:
 *
 * 1. locks the candidates `FOR UPDATE SKIP LOCKED`, in hash order — a fact a
 *    write is admitting right now is busy, not orphaned, and is left for a
 *    later sweep, so the sweep never waits on a writer (a deep clone admits
 *    its rows' refs over several statements, out of hash order);
 * 2. locks the accounts of the locked facts' holders `FOR KEY SHARE`, in id
 *    order — the delete cascades into `fact_holder`, rows a purge's actor
 *    cascade also deletes, so a purge in flight is waited out rather than met
 *    midway; no new holder of a locked fact can appear, since its insert's
 *    foreign key check waits on the lock;
 * 3. rechecks the orphan predicates and deletes in a fresh statement, whose
 *    snapshot sees every write that committed while the locks were taken.
 *
 * A referencing row of one of `references` meets the sweep the same way,
 * through its foreign key to `fact(hash)` (the contract on
 * `FactReferenceColumn`): its insert's FK check takes the `fact` row `FOR KEY
 * SHARE`, so step 1 skips a fact an uncommitted row names, and an insert
 * reaching a fact step 1 locked waits, then fails its FK check once the delete
 * commits. An app that checks possession before its insert takes the lock
 * first itself (`query_fact_lock_key_share`), as admission does.
 *
 * A write that locked a fact first commits its ref before the sweep reads it,
 * or the sweep skips the fact; a write that reaches a fact the sweep holds
 * waits, then finds the row and its holders gone, and admission refuses the
 * ref. Rechecking in the `DELETE` alone wouldn't close it: under READ
 * COMMITTED an uncommitted write's ref isn't visible to the recheck. Twin of
 * the Rust `fuz_fact::query_orphan_facts_delete`.
 *
 * @param deps - query deps on the sweep's transaction
 * @param references - the app's typed references to facts, beside `cell.refs`
 * @param older_than - delete facts created, and last put by any holder, before this Date
 * @returns the deleted rows, in hash order
 * @throws Error when a reference names an invalid SQL identifier or one of
 *   `FACT_STORE_TABLES`, before any query runs
 */
export const query_orphan_facts_delete = async (
	deps: QueryDeps,
	references: ReadonlyArray<FactReferenceColumn>,
	older_than: Date
): Promise<Array<{ hash: FactHash; size: number; external_url: string | null }>> => {
	const not_referenced = orphan_fact_not_referenced_sql(references);
	// the subqueries are their own query level, so only `fact` rows lock
	const locked = (
		await deps.db.query<{ hash: FactHash }>(
			`SELECT f.hash FROM fact f
			 WHERE ${not_referenced}
			 AND f.created_at < $1::timestamptz
			 AND ${ORPHAN_FACT_NOT_RECENTLY_HELD}
			 ORDER BY f.hash
			 FOR UPDATE SKIP LOCKED`,
			[older_than]
		)
	).map((r) => r.hash);
	if (locked.length === 0) return [];
	await deps.db.query(
		`SELECT a.id FROM account a
		 WHERE a.id IN (
		   SELECT ac.account_id FROM actor ac
		   JOIN fact_holder h ON h.actor_id = ac.id
		   WHERE h.hash = ANY($1::text[])
		 )
		 ORDER BY a.id
		 FOR KEY SHARE`,
		[locked]
	);
	const rows = await deps.db.query<{
		hash: FactHash;
		size: number | string;
		external_url: string | null;
	}>(
		`DELETE FROM fact WHERE hash IN (
		   SELECT f.hash FROM fact f
		   WHERE f.hash = ANY($2::text[])
		   AND ${not_referenced}
		   AND f.created_at < $1::timestamptz
		   AND ${ORPHAN_FACT_NOT_RECENTLY_HELD}
		 )
		 RETURNING hash, size, external_url`,
		[older_than, locked]
	);
	// `RETURNING` comes in plan order
	return rows
		.map((r) => ({ hash: r.hash, size: Number(r.size), external_url: r.external_url }))
		.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
};

/**
 * Lock the `fact` rows stored under `hashes` `FOR KEY SHARE`, in hash order,
 * in one statement; a hash with no row locks nothing. The lock a write takes
 * on each fact it is about to reference, before it reads possession
 * (`query_fact_holder_unheld`), the one the orphan sweep
 * (`query_orphan_facts_delete`) meets: held to the write's commit, it keeps
 * the fact out of a sweep, or waits out one already deleting it. Cell ref
 * admission takes it on each new ref; an app's typed reference takes it before
 * its possession read. Twin of the Rust `fuz_fact::query_fact_lock_key_share`.
 *
 * @param deps - query deps on the write's transaction
 * @param hashes - the hashes to lock
 */
export const query_fact_lock_key_share = async (
	deps: QueryDeps,
	hashes: ReadonlyArray<string>
): Promise<void> => {
	await deps.db.query(
		'SELECT hash FROM fact WHERE hash = ANY($1::text[]) ORDER BY hash FOR KEY SHARE',
		[hashes]
	);
};
