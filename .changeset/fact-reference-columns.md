---
"@fuzdev/fuz_app": minor
---

break: the orphan fact queries take an app's typed references to facts

- breaking: `query_orphan_facts_list(deps, references, older_than, sample_limit)` and `query_orphan_facts_delete(deps, references, older_than)` take a `references` list of `FactReferenceColumn` (`{table, column}`) beside `cell.refs`: a fact a row of any of them names isn't an orphan, in the count, the sample, the sweep's lock, and its recheck and delete. Pass `[]` for the old behavior. Each identifier is checked with `assert_valid_sql_identifier` and the call throws before any SQL when one fails. A referencing table carries a foreign key to `fact(hash)` (its insert's key-share lock is what the sweep's `FOR UPDATE SKIP LOCKED` meets; `ON DELETE RESTRICT` makes a sweep that wasn't told of the table fail rather than cascade) and an index on the column
- `query_fact_lock_key_share` and `query_fact_holder_unheld` are documented as the lock and possession read any typed reference runs, not only cell ref admission; the Rust twin's are now public in `fuz_fact`
