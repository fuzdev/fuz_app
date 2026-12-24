# @fuzdev/fuz_app

## 0.212.0

### Minor Changes

- break: a revoked role closes the SSE streams whose route was gated on it. An `SseRegistry` stream carries `required_roles`, closed by the new `close_by_role` and required by `subscribe_pending` (`[]` for none); `create_sse_connection_closer` takes only the registry, and the `role` of `audit_log_sse` and `create_audit_log_sse` and `AuditLogSse.required_role` are gone. Set the role on the route (`AuditLogRouteOptions.required_role`), and have your own role-gated SSE route pass `required_roles` when it subscribes ([8d39e9f](https://github.com/fuzdev/fuz_app/commit/8d39e9f))
- break: a set but blank `FUZ_TEST_POSTGRES_URL` is an error naming the variable, where the PostgreSQL leg was skipped or run on pglet ([71e739b](https://github.com/fuzdev/fuz_app/commit/71e739b))
  
  - `create_pg_factory` and `open_test_database` throw on a blank `postgres_url`; to migrate, unset the variable or give it a URL
  - `to_test_postgres_url` (`testing/db.ts`) is the check, for a test that reads the variable itself
- break: a list cell holds items: `cell_member` is `cell_item`, in the database, on the wire and in the exports ([a2726a5](https://github.com/fuzdev/fuz_app/commit/a2726a5))
  
  - the table is `cell_item(list_id, position, item_id, created_at)`, its reverse-lookup index `idx_cell_item_item`, its constraints PostgreSQL's default names for the new table
  - the verbs: `cell_member_insert`, `cell_member_move`, `cell_member_remove` and `cell_member_list` are `cell_item_insert`, `cell_item_move`, `cell_item_remove` and `cell_item_find`
  - the wire: `cell_item_insert` and `cell_item_find` take `item_id` in place of `member_id`; an item is `{list_id, position, item_id, created_at}` (`CellItemJson`); `cell_item_insert` and `cell_item_move` answer `{item}`, not `{member}`; `cell_get` answers `items` and `items_truncated`, not `members` and `members_truncated`; `cell_item_find` answers `{rows, next_cursor, cells?}`
  - the refusal reasons: `cell_member_position_taken` is `cell_item_position_taken`, and `cell_member_list_requires_list_or_member` is `cell_item_find_requires_list_or_item`
  - the cursors: `v1.member_pa.<position>` and `v1.member_ca.<micros>.<list_id>.<position>` are `v1.item_pa.…` and `v1.item_ca.…`; one minted before the upgrade is refused at params validation
  - the audit log: the events are `cell_item_insert`, `cell_item_move` and `cell_item_remove`, the insert's and the remove's metadata names `item_id` in place of `member_id`, and `cell_clone`'s `member_count` is `item_count` and its `source_id` is `original_id`. The hand step rewrites the stored rows
  - the exports: `auth/cell_member_action_specs.ts`, `auth/cell_member_actions.ts`, `auth/cell_member_audit_metadata.ts` and `db/cell_member_queries.ts` are `auth/cell_item_action_specs.ts`, `auth/cell_item_actions.ts`, `auth/cell_item_audit_metadata.ts` and `db/cell_item_queries.ts`, and every name in them follows: `CellMember*` is `CellItem*`, `CELL_MEMBER_*` is `CELL_ITEM_*`, `query_cell_member_*` is `query_cell_item_*`, and `query_cell_member_list_for_member` is `query_cell_item_list_for_item`
  - an API token whose scope lists a `cell_member_*` method no longer admits that verb under its new name: mint a new token
  - not every use fails a typecheck: search for `cell_member` and `member_id` in table lists, `switch` cases on audit events and texts keyed by a reason, and regenerate a committed `expected_schema.json` or surface snapshot
  - the `full_cell_schema` migration's body changed in place, and migrations are tracked by name, so a database that already ran it keeps `cell_member` until migrated, and `cell_get`, `cell_clone` and the item verbs fail on it. Re-create it, or bring it to the new shape by hand with the server stopped, in one transaction. The step refuses, changing nothing, a database not in the shape it reads:
  
    ```sql
    BEGIN;
  
    -- Refuse, rolling back, unless the database is in the shape this step reads.
    DO $$
    BEGIN
      IF to_regclass('public.cell_member') IS NULL THEN
        RAISE EXCEPTION 'no cell_member table: this database is not in the shape this step reads';
      END IF;
      IF to_regclass('public.cell_item') IS NOT NULL THEN
        RAISE EXCEPTION 'cell_item already exists';
      END IF;
      IF EXISTS (SELECT 1 FROM audit_log
          WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove', 'cell_clone')
            AND metadata IS NOT NULL AND jsonb_typeof(metadata) <> 'object') THEN
        RAISE EXCEPTION 'an audit row to rewrite has metadata that is not an object';
      END IF;
    END
    $$;
  
    -- cell_member is cell_item(list_id, position, item_id, created_at)
    ALTER TABLE cell_member RENAME TO cell_item;
    ALTER TABLE cell_item RENAME COLUMN member_id TO item_id;
    ALTER TABLE cell_item RENAME CONSTRAINT cell_member_pkey TO cell_item_pkey;
    ALTER TABLE cell_item RENAME CONSTRAINT cell_member_list_id_fkey TO cell_item_list_id_fkey;
    ALTER TABLE cell_item RENAME CONSTRAINT cell_member_member_id_fkey TO cell_item_item_id_fkey;
    ALTER INDEX idx_cell_member_member RENAME TO idx_cell_item_item;
    -- PostgreSQL 18 names its NOT NULL constraints; earlier versions keep none to rename
    DO $$
    DECLARE
      pair text[];
    BEGIN
      FOREACH pair SLICE 1 IN ARRAY ARRAY[
        ['cell_member_list_id_not_null', 'cell_item_list_id_not_null'],
        ['cell_member_position_not_null', 'cell_item_position_not_null'],
        ['cell_member_member_id_not_null', 'cell_item_item_id_not_null'],
        ['cell_member_created_at_not_null', 'cell_item_created_at_not_null']
      ] LOOP
        IF EXISTS (SELECT 1 FROM pg_constraint
            WHERE conrelid = 'cell_item'::regclass AND conname = pair[1]) THEN
          EXECUTE format('ALTER TABLE cell_item RENAME CONSTRAINT %I TO %I', pair[1], pair[2]);
        END IF;
      END LOOP;
    END
    $$;
  
    -- stored audit rows: metadata keys first, while the old event names still select the rows
    UPDATE audit_log
    SET metadata = (metadata - 'member_id') || jsonb_build_object('item_id', metadata -> 'member_id')
    WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove')
      AND metadata ? 'member_id';
    UPDATE audit_log
    SET metadata = (metadata - 'member_count') || jsonb_build_object('item_count', metadata -> 'member_count')
    WHERE event_type = 'cell_clone' AND metadata ? 'member_count';
    UPDATE audit_log
    SET metadata = (metadata - 'source_id') || jsonb_build_object('original_id', metadata -> 'source_id')
    WHERE event_type = 'cell_clone' AND metadata ? 'source_id';
    UPDATE audit_log
    SET event_type = CASE event_type
        WHEN 'cell_member_insert' THEN 'cell_item_insert'
        WHEN 'cell_member_move' THEN 'cell_item_move'
        WHEN 'cell_member_remove' THEN 'cell_item_remove'
      END
    WHERE event_type IN ('cell_member_insert', 'cell_member_move', 'cell_member_remove');
  
    -- the tracker's checksum column, which the runner adds at boot from 0.210.0 on
    ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum TEXT;
    -- the cell entry's row moves from the text this step reads (or none recorded) to the
    -- text it brings the tables to, each the BLAKE3 of full_cell_schema.sql
    DO $$
    DECLARE
      updated bigint;
    BEGIN
      UPDATE schema_version
      SET checksum = 'af1349b66780f28c486d51d99eda4d49148f35e56c9a2eaef2ad456e6ae34ddc'
      WHERE namespace = 'fuz_cell' AND name = 'full_cell_schema'
        AND (checksum IS NULL OR checksum = 'fdfc6d6bac1c6f4663df495cf920397ba0de005d6e6b2244b0137a098c222e83');
      GET DIAGNOSTICS updated = ROW_COUNT;
      IF updated <> 1 THEN
        RAISE EXCEPTION 'expected one fuz_cell/full_cell_schema tracker row at the text this step reads, found %', updated;
      END IF;
    END
    $$;
  
    COMMIT;
    ```
- break: a verb that answers many things ends in `_find`, and a page answers `rows` ([8c7c0c2](https://github.com/fuzdev/fuz_app/commit/8c7c0c2))
  
  "List" is left to a cell that holds items, so `list_id` stays, and `items` means a list's items alone.
  
  - the verbs: every `X_list` is `X_find`: `account_session_find`, `account_token_find`, `admin_account_find`, `admin_session_find`, `audit_log_find`, `cell_audit_find`, `cell_field_find`, `cell_find`, `cell_grant_find`, `cell_item_find`, `invite_find` and `role_grant_offer_find`
  - the wire: a page is `{rows, next_cursor}`, not `{items, next_cursor}`, from `admin_session_find`, `cell_field_find`, `cell_find`, `cell_grant_find`, `cell_item_find` and `invite_find`. An answer that names its contents (`{accounts}`, `{events}`, `{offers}`, `{sessions}`, `{tokens}`) and the cursors are unchanged
  - the wire: `cell_clone` takes `original_id`, not `source_id`, and its audit metadata names it so. The `cell_item` hand step rewrites the stored rows
  - the refusal reasons: `cell_list_created_by_requires_auth`, `cell_list_shared_with_requires_auth` and `cell_list_ids_unpaged` are `cell_find_…`, `cell_field_list_requires_source_or_target` is `cell_field_find_requires_source_or_target`, and `cell_relation_list_with_cells_limit` is `cell_relation_find_with_cells_limit`. The error texts that quote a verb follow
  - the exports: every name built from such a verb follows it: `CellListInput` is `CellFindInput`, `CELL_LIST_LIMIT_MAX` is `CELL_FIND_LIMIT_MAX`, `cell_list_action_spec` is `cell_find_action_spec`, `query_cell_list` is `query_cell_find`, `query_session_list_for_account` is `query_session_find_for_account`
  - the modules: `auth/cell_relation_list_limit.ts`, `db/list_page.ts`, `testing/cross_backend/list_paging_census.ts` and `ui/list_pager.svelte.ts` are `auth/cell_relation_find_limit.ts`, `db/find_page.ts`, `testing/cross_backend/find_paging_census.ts` and `ui/find_pager.svelte.ts`, and their names follow: `ListPage` is `FindPage`, `to_list_page` is `to_find_page`, `ListPager` is `FindPager`, `SPINE_LIST_PAGING` is `SPINE_FIND_PAGING`. `FindPage` and `FindPager` hold `rows`, not `items`
  - the UI's rpc adapters: `list` is `find` on `AccountSessionsRpc`, `AdminInvitesRpc`, `AuditLogRpc` and `RoleGrantOffersRpc`, and `list_accounts` and `list_sessions` are `find_accounts` and `find_sessions` on `AdminAccountsRpc`
  - the UI's state classes: the slot of the read that fills one is `load`, not `list`, on `AccountSessionsState`, `AdminAccountsState`, `AppSettingsState`, `AuditLogState`, `FindPager`, `RoleGrantOffersState` and `TableState`, and `RoleGrantOffersState.list_history` is `load_history`
  - the testing helper `list_audit_events` is `find_audit_events`
  - the paging census covers a verb ending in `_find`, so a consumer's own `_list` verb is no longer checked: rename it, or its entry is reported stale
  - an API token whose scope lists a renamed method no longer admits that verb under its new name: mint a new token
- break: a `trusted_proxies` entry with a port, brackets or a zone, or a range of IPv4-mapped IPv6 addresses, is refused at startup, where it was accepted and matched no proxy; to migrate, write a bare IP or an IPv4 range. The error for an invalid CIDR network names the entry ([44ed489](https://github.com/fuzdev/fuz_app/commit/44ed489))
- break: `create_pg_pool`, and so `create_db` and `create_app_backend`, refuses a database URL that sets `options` ([882875c](https://github.com/fuzdev/fuz_app/commit/882875c))
  
  - the pool's session timeouts overrode any that `options` set, with no word of it
  - to migrate, move other settings, such as `search_path`, to the role or database; timeouts are `create_pg_pool`'s `session_timeouts`, and `create_db` and `create_app_backend` always use the defaults
- break: remove the unused `Subscriber` type from `realtime/sse_registry.ts` ([8d39e9f](https://github.com/fuzdev/fuz_app/commit/8d39e9f))
- break: a `route_fail` whose definition derives `Content-Length` or a header of `ROUTE_RAW_REFUSED_HEADERS`, such as `Set-Cookie`, answers 500; to migrate, drop that header from the definition's `headers` ([cfa46fb](https://github.com/fuzdev/fuz_app/commit/cfa46fb))
- break: `SseRegistry` and `create_audit_log_sse` throw for a `max_per_scope` that is not `null` or a positive integer; to migrate, pass `null` where you passed `Infinity` for no cap. `0` threw at the first subscriber with a `scope`, and `NaN` turned the cap off ([b7c16a9](https://github.com/fuzdev/fuz_app/commit/b7c16a9))
- break: `FrontendWebsocketTransport` throws for a `max_message_bytes` that is not `null` or a safe integer 0 or more, where `NaN` turned its size check off; to migrate, pass `null` where you passed `Infinity` for no check ([c81ee6f](https://github.com/fuzdev/fuz_app/commit/c81ee6f))

### Patch Changes

- fix: an `account_delete` of an already deleted account is refused before it writes, so an `account_undelete` committing meanwhile can't let it delete the last admin ([ebcf242](https://github.com/fuzdev/fuz_app/commit/ebcf242))
- fix: read a route's `acting` only from the `query` or `input` that declares it, not from an undeclared key in the other ([1618056](https://github.com/fuzdev/fuz_app/commit/1618056))
- fix: answer `internal_error`, and log it, when an action's handler returns a value JSON drops, such as a function, where the response was a 200 with no `result` ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: answer `admin_account_find` the default page for a `limit` of `null`, where it listed every account ([e3760b9](https://github.com/fuzdev/fuz_app/commit/e3760b9))
- fix: Enter submits the invite form of `AdminInvites`, where it did nothing, its fields are `readonly` rather than `disabled` while creating, and the form stays pending through the list reload, where a second submit sent the invite again ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: no longer fail `describe_adversarial_auth` with "No test found in suite" when every role passes every role route ([b1237ee](https://github.com/fuzdev/fuz_app/commit/b1237ee))
- fix: fill `:name{re}` params in the params cases of `describe_adversarial_input`, and use its `param_values` there ([7338195](https://github.com/fuzdev/fuz_app/commit/7338195))
- fix: `AppSettingsState.fetch` drops an answer an update overtook, where it put the old settings back ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: read `UV_THREADPOOL_SIZE` as libuv does when sizing the Argon2 gate, so a value such as `0` or `2abc` leaves password work fewer permits ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `describe_adversarial_auth` no longer fails a route whose handler answers a 404 with no `error` body as "route not registered" ([3ed052c](https://github.com/fuzdev/fuz_app/commit/3ed052c))
- fix: `describe_audit_completeness_tests` checks the outcome of the login events it reads, so a failed login recorded as a success fails it, and a successful one recorded as a failure ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: write an audit row whose event type is named like an inherited object property, such as `constructor`, when no metadata schema is registered for it ([fc1742f](https://github.com/fuzdev/fuz_app/commit/fc1742f))
- fix: a cleanup from `AuditLogState.subscribe` does nothing after a later `subscribe`, where it closed the newer stream ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: the in-process auth test apps (`create_test_app_from_specs`, `create_auth_test_apps`) match routes on the percent-encoded path, as `create_app_server` does ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: `AuthState.verifying` stays true until the last overlapping check, login, bootstrap, or signup settles, where the first to settle cleared it ([66b10d5](https://github.com/fuzdev/fuz_app/commit/66b10d5))
- fix: a spawned backend's log check sees a panic from current Rust, which prints the thread's id after its name ([e96e23a](https://github.com/fuzdev/fuz_app/commit/e96e23a))
- fix: cap the `timeout_ms` of `probe_backend` at the longest timer delay, where a longer one read a live backend as down ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: `baseline` says `<beyond end>`, not `undefined`, when the supplied names run past the namespace's migrations ([778321f](https://github.com/fuzdev/fuz_app/commit/778321f))
- fix: send an `Origin` on a REST conformance row, so `bearer_browser` has its token discarded in-process too ([9d7935c](https://github.com/fuzdev/fuz_app/commit/9d7935c))
- fix: refuse a header value of only whitespace, as an empty one is, in `route_raw`, a definition's derived headers and `RouteSpec.response_headers` ([cfa46fb](https://github.com/fuzdev/fuz_app/commit/cfa46fb))
- fix: a `create_broadcast_api` method logs an error its input schema throws, instead of throwing it to the caller ([fae9d1c](https://github.com/fuzdev/fuz_app/commit/fae9d1c))
- fix: `create_capped_session` caps the account at `DEFAULT_MAX_SESSIONS` when `max_sessions` is omitted, which evicted nothing; `null` still turns the cap off ([c99a4d7](https://github.com/fuzdev/fuz_app/commit/c99a4d7))
- fix: `resolve_cargo_binary_path` finds a binary built under Cargo's `test` profile in `debug/` and one under `bench` in `release/`, where Cargo writes them ([35d86a3](https://github.com/fuzdev/fuz_app/commit/35d86a3))
- fix: a `cell_delete` that waited on a `path` change audits the cell's new `path`, not the one it had before the wait ([a3a9d28](https://github.com/fuzdev/fuz_app/commit/a3a9d28))
- fix: `CellFieldRemoveAuditMetadata` requires `target_id`, which every `cell_field_remove` event carries ([d8523e9](https://github.com/fuzdev/fuz_app/commit/d8523e9))
- fix: `describe_cell_relations_cross_tests` skips its case that deletes accounts on a backend whose `capabilities.account_lifecycle` is `false`, where it ran and failed ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: treat a `path` of `undefined` as absent when `cell_update`'s handler is called in process, where it cleared the cell's path for an admin and was refused from anyone else ([fabd24a](https://github.com/fuzdev/fuz_app/commit/fabd24a))
- fix: the conformance principal `invalid_daemon` sends no `Origin` in-process, as its `suppress_default_origin` says ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: throw from `create_db` when a `file://` database cannot be opened, where it resolved and the failure came from the first query, or ended the process when none was waiting ([dc39f45](https://github.com/fuzdev/fuz_app/commit/dc39f45))
- fix: leave the URL out of the errors `create_db` throws for a Postgres URL that does not parse and for a URL with no scheme ([dc39f45](https://github.com/fuzdev/fuz_app/commit/dc39f45))
- fix: send `account_verify` in the credential-header robustness suite, so a garbage token that authenticates fails it ([9d7935c](https://github.com/fuzdev/fuz_app/commit/9d7935c))
- fix: the teardown `create_cross_backend_global_setup` returns reports a failed backend teardown and a failed database close together, where the close's error replaced the teardown's ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `cross_rpc_call` throws on a JSON array reply, as it does on any other reply that is no JSON object ([06ff5a6](https://github.com/fuzdev/fuz_app/commit/06ff5a6))
- fix: check the keys a `keyed_record` lists, in outputs and errors, in `describe_data_exposure_tests`, `assert_output_schemas_no_sensitive_fields` and `assert_non_admin_schemas_no_admin_fields` ([b1237ee](https://github.com/fuzdev/fuz_app/commit/b1237ee))
- fix: hold a route that admits another credential type beside `daemon_token`, and isn't gated to admin or keeper roles, to the admin-only field checks in `testing/data_exposure.ts` ([b1237ee](https://github.com/fuzdev/fuz_app/commit/b1237ee))
- fix: `Datatable` takes an array or object `class`, which it rendered as text (`a,b`, `[object Object]`) ([a143831](https://github.com/fuzdev/fuz_app/commit/a143831))
- fix: a cancelled pointer ends a `Datatable` column resize, where the column kept following the pointer ([a143831](https://github.com/fuzdev/fuz_app/commit/a143831))
- fix: `Db.with_checkout_timeout` called on a `Db` it returned gives one with the new bound, where it kept the first ([dc39f45](https://github.com/fuzdev/fuz_app/commit/dc39f45))
- fix: cap the pool's checkout timeouts, `db_checkout_timeout_ms` and `db_audit_checkout_timeout_ms`, at the longest timer delay, where a longer one failed a checkout after 1 ms ([2e7653d](https://github.com/fuzdev/fuz_app/commit/2e7653d))
- fix: answer the db browser's row delete 404 `row_not_found` for an id that is no date, or a date the calendar doesn't have, where it was a 500; a timestamp's bad time zone still answers 500 ([fc0bb8b](https://github.com/fuzdev/fuz_app/commit/fc0bb8b))
- fix: run the db routes' row `DELETE` under `DB_ADMIN_STATEMENT_TIMEOUT_MS` when its spec is remounted with `transaction: false` ([78d16c8](https://github.com/fuzdev/fuz_app/commit/78d16c8))
- fix: `query_db_status` quotes a table name that holds a double quote ([1d1f56f](https://github.com/fuzdev/fuz_app/commit/1d1f56f))
- fix: `check_declared_skips` fails an undeclared skip whose test path is an inherited member's name, such as `constructor` ([06ff5a6](https://github.com/fuzdev/fuz_app/commit/06ff5a6))
- fix: a `describe_db` suite can name an invariant twice in `include_db_invariants`, and a name every object inherits, such as `toString`, is refused there ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: the cross-backend differential compares a `__proto__` key in a response body or a database JSON value, which it dropped, and a key named like an inherited member (`constructor`) reads as missing on the side without it ([06ff5a6](https://github.com/fuzdev/fuz_app/commit/06ff5a6))
- fix: `ActionDispatcher.receive` answers a bare string or number with `id: null`, where it echoed the value as the id ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `ActionDispatcher.receive` answers `invalid_request` to a request whose `id` is not a string or number, such as `null`, instead of dispatching it ([204676e](https://github.com/fuzdev/fuz_app/commit/204676e))
- fix: `display_db_url` reads the last of a repeated `user`, `host` or `port` query parameter, as node-postgres does, where it named the first, and keeps the leading `%` of the database name that an encoded socket host becomes when `host=` replaces it ([2e7653d](https://github.com/fuzdev/fuz_app/commit/2e7653d))
- fix: `display_db_url` hides a URL with an unencoded `@` after its host and port, where part of a password holding an unencoded `/`, `?` or `#` was printed as the host, port or database name. A URL whose database name holds an `@` is hidden too. An `@` in a query parameter such as `user` can be written as `%40` to have the URL shown ([1d1f56f](https://github.com/fuzdev/fuz_app/commit/1d1f56f))
- fix: `update_env_content` keeps the comment after a single-quoted value that ends in a backslash, and a line separator inside a comment no longer cuts the comment there or leaves the quotes on the value `parse_dotenv` reads; when other text follows a value's closing quote, no part of the old value is kept as a comment ([62e91e9](https://github.com/fuzdev/fuz_app/commit/62e91e9))
- fix: cap the `timeout_ms` of `drain_effects_on_shutdown` at the longest timer delay, where a longer one gave up after 1 ms ([80d4f01](https://github.com/fuzdev/fuz_app/commit/80d4f01))
- fix: the surface reads an env entry's `optional` and `has_default` from a parse without the entry, as `load_env` does with an unset variable ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: a `HEAD` response recorded by `ErrorCoverageCollector` covers its `GET` route's errors ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: `assert_no_error_info_leakage` passes an `undefined` value, such as an absent `error.data`, where it threw a `TypeError` ([318011d](https://github.com/fuzdev/fuz_app/commit/318011d))
- fix: serve a fact stored with a blank `content_type`, or one a header can't carry, as `application/octet-stream` instead of answering 500; a type with a newline at either end, which was served without it, now gets `application/octet-stream` too ([80d4f01](https://github.com/fuzdev/fuz_app/commit/80d4f01))
- fix: `PgFactStore.put_stream` refuses a body when `max_bytes` is `NaN`, which let one of any size through ([4fadb11](https://github.com/fuzdev/fuz_app/commit/4fadb11))
- fix: throw `FactStorageFullError` when the disk is too full to create the fact store's temp directory ([dc39f45](https://github.com/fuzdev/fuz_app/commit/dc39f45))
- fix: `generate_frontend_action_handlers` emits an empty interface when no spec has a frontend phase, where it emitted a lone `;` ([204676e](https://github.com/fuzdev/fuz_app/commit/204676e))
- fix: `generate_valid_body` generates an empty object for a `keyed_record` field, and no longer overflows the stack on a recursive optional field when the schema accepts the object without its optional fields ([fbe0cf2](https://github.com/fuzdev/fuz_app/commit/fbe0cf2))
- fix: refuse a header value or `set_cookie` line holding a control character other than a tab before the route commits, since Node throws on writing one, in `route_ok`, `route_raw`, a definition's derived headers and `RouteSpec.response_headers`, and strip the whitespace around a header value, a line break included, as a `Headers` does ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `ImportBuilder` keeps a module's other imports, a second namespace included, beside a namespace import of it ([204676e](https://github.com/fuzdev/fuz_app/commit/204676e))
- fix: read a response's `Content-Type` in any case in `is_json_response`, so the dev checks and test helpers don't take `Application/JSON` for non-JSON ([b045b94](https://github.com/fuzdev/fuz_app/commit/b045b94))
- fix: `safe_parse_dropping_unknown_keys` no longer fails a payload with several hundred unknown keys under a `keyed_record`, as it already didn't under a `record` ([ecffdd4](https://github.com/fuzdev/fuz_app/commit/ecffdd4))
- fix: release the stream of a route that returns one after the request was already answered, such as by a timeout ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `with_legible_setup_failure` reports a setup failure whose thrown value or cause JSON has no form for: a cycle or a bigint, where it threw the `JSON.stringify` error in its place, and a function or symbol, where it printed an empty line ([b73e7a7](https://github.com/fuzdev/fuz_app/commit/b73e7a7))
- fix: `with_legible_setup_failure` reports a setup that rejects with `undefined` as `undefined`, where its message ended at the colon ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `with_live_backend` leaves a later backend's handle in its `LiveBackend` when the body of a timed-out test settles late, so `teardown_live_backend` still reaches that backend ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: start the `POST /login` failure floor before the account lookup, so the lookup's time counts toward it ([61e7afe](https://github.com/fuzdev/fuz_app/commit/61e7afe))
- fix: `describe_login_security_cross_tests` takes a `max_sessions` its burst of correct logins can't fill when `concurrent_transactions` is `false`, where it threw for a case it skips ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `is_loopback_bind_host` refuses a `127.` host that is no IPv4 address, such as `127.999.1.1` ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `merge_frontend_action_handlers` keeps the handlers of a method named like an `Object.prototype` member, such as `constructor`, where it dropped them and wrote them onto that shared built-in member ([fa43fe2](https://github.com/fuzdev/fuz_app/commit/fa43fe2))
- fix: dispose the `action_method_rate_limits` limiters already built when a later entry's options throw at assembly ([015645c](https://github.com/fuzdev/fuz_app/commit/015645c))
- fix: `create_mock_dir` answers a `write` to the handle itself with `'exists'`, and throws the `kind` a gro handle does for a `write` whose path ends in `/`, `/.` or `/..`, and for a `rename` with a missing parent or onto the directory that holds the file ([2e7653d](https://github.com/fuzdev/fuz_app/commit/2e7653d))
- fix: in `create_mock_runtime`, a write or a file's rename onto a directory throws `EISDIR` (`ENOTEMPTY` for a rename onto the directory that holds the file), `mkdir` throws `EEXIST` over a file and `ENOTDIR` beneath one, a recursive `mkdir` keeps a relative path relative, text reads keep a BOM, and changing the bytes that were written or read no longer changes the stored file ([2e7653d](https://github.com/fuzdev/fuz_app/commit/2e7653d))
- fix: in `create_mock_runtime`, a write or a rename replaces a file whether it was stored as text or bytes, a rename onto itself keeps the file, a rename of a missing path leaves the target's mode, link count, and owner alone, `mode` applies only when `write_text_file` creates the file, and `exclusive` refuses a directory's path ([51d9bdb](https://github.com/fuzdev/fuz_app/commit/51d9bdb))
- fix: `MockWebSocket.close` leaves a closing or closed socket as it is, and a listener added while an event is dispatched waits for the next one, as in a browser ([473a702](https://github.com/fuzdev/fuz_app/commit/473a702))
- fix: refuse a `remote_notification` whose `input` is `literal(null)` at registration, since every receipt of one failed to parse; use `s.void` ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `to_field_json_schema` keeps the default of a nullable field, so `generate_valid_string_param` tries it ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: `RoleGrantOffersState.reset` keeps the cache clear of an RPC still in flight, whose late answer refilled it ([90356ba](https://github.com/fuzdev/fuz_app/commit/90356ba))
- fix: send no `Origin` in-process from `describe_origin_cross_tests`' absent-`Origin` case ([339ab28](https://github.com/fuzdev/fuz_app/commit/339ab28))
- fix: the DEV output check logs an error the route's output schema throws, instead of answering a 500 for work that has committed ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `FrontendWebsocketTransport` hands a `peer/ping` whose `id` is not a string or number, such as `null`, to `receive` instead of answering it ([c81ee6f](https://github.com/fuzdev/fuz_app/commit/c81ee6f))
- fix: cap a server→client request's `timeout_ms` at the longest timer delay, where a longer one timed out after 1 ms ([79ad955](https://github.com/fuzdev/fuz_app/commit/79ad955))
- fix: send `Cache-Control: no-store` on `GET /api/account/status` and the db browser's three `GET` routes, refusals included, as the RPC `GET` does ([86b91f7](https://github.com/fuzdev/fuz_app/commit/86b91f7))
  
  - `describe_query_shape_cross_tests` now checks it on the status route, so a Rust backend needs a spine that sends it
- fix: make `PeriodicTask.stop` wait for the pass in progress when that pass calls it before its first `await` ([1c98344](https://github.com/fuzdev/fuz_app/commit/1c98344))
- fix: the `db/postgres_url.ts` helpers leave the URL, which may hold a password, out of the error they throw when it does not parse ([1d1f56f](https://github.com/fuzdev/fuz_app/commit/1d1f56f))
- fix: cap the wait `RoomClient` and `PresenceClient` take from a `rate_limited` refusal's `retry_after` at the longest timer delay, where a longer one retried at once ([c7fe72e](https://github.com/fuzdev/fuz_app/commit/c7fe72e))
- fix: make `RateLimiter.reserve` wait when `max_wait_ms` is past the longest timer delay, and make `RateLimiter.record` answer the same `retry_after` as `check` when it refuses, in-flight attempts included ([1c98344](https://github.com/fuzdev/fuz_app/commit/1c98344))
- fix: `connect_raw_ws` rejects when the server closes the connection before a whole upgrade response, where it never settled ([7f186a5](https://github.com/fuzdev/fuz_app/commit/7f186a5))
- fix: `redact_database_url` replaces an `sslpassword` query parameter with `REDACTED`, and returns `(not a URL; hidden)` for a URL with a fragment or an unencoded `@` after its host and port. An `@` in the database name or a query parameter can be written as `%40` to have the URL shown ([2e7653d](https://github.com/fuzdev/fuz_app/commit/2e7653d))
- fix: `format_relative_time` reads `1y ago` from 360 to 364 days, where it read `0y ago` ([90356ba](https://github.com/fuzdev/fuz_app/commit/90356ba))
- fix: `RoomState.join` never answers a `null` seat after an unseen close, nor a `join` made in a listener with the answer of the join before it ([da94c83](https://github.com/fuzdev/fuz_app/commit/da94c83))
- fix: `RoomState` tells room messages in `seq` order when its watch ends while the join is in flight ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `RoomState` keeps the member events past an answer's `seq` when the seat or watch it had ends before that answer, and a watching client hears its own state set once ([da94c83](https://github.com/fuzdev/fuz_app/commit/da94c83))
- fix: keep a definition's code as the body's `error` when the fields given to `route_fail` hold an `error` of their own ([b045b94](https://github.com/fuzdev/fuz_app/commit/b045b94))
- fix: keep a login's new session cookie, and the other headers a route's answer sets, behind a middleware that reads `c.res`, such as Hono's `cors()` ([cfa46fb](https://github.com/fuzdev/fuz_app/commit/cfa46fb))
- fix: read a route param pattern with a `{n}` quantifier before a `/`, such as `:x{[0-9]{2}/b}`, as one segment in `split_route_template` and `compile_route_path`, as Hono does ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `describe_rpc_adversarial_cross_tests` no longer fails with `No test found in suite` when `live_rpc_endpoints` adds only `_testing_*` or skipped methods ([2bafec8](https://github.com/fuzdev/fuz_app/commit/2bafec8))
- fix: `describe_rpc_attack_surface_tests` sends a method's `input_overrides` entry in its role and keeper cases too, holds a method that admits the daemon token to refusing only the credential types its gate leaves out, and registers no empty `describe` for an endpoint that gives a group no case ([473a702](https://github.com/fuzdev/fuz_app/commit/473a702))
- fix: `RtcPeer` sets `ice_connection_state` to `closed` on `close`, leaves a slot's `remote_tracks` entry `null` when the offer's media section is of another kind, and doesn't send the empty candidate that ends an ICE generation ([62e91e9](https://github.com/fuzdev/fuz_app/commit/62e91e9))
- fix: `query_schema_snapshot` and `diff_schema_snapshots` handle a table, column, sequence or enum named `constructor` or `toString` ([fbe0cf2](https://github.com/fuzdev/fuz_app/commit/fbe0cf2))
- fix: `query_public_columns` and `check_schema_drift` read a table named like an `Object.prototype` member, such as `constructor` ([1d1f56f](https://github.com/fuzdev/fuz_app/commit/1d1f56f))
- fix: `query_schema_snapshot` keeps the constraints of a table whose name needs quotes, such as `user` ([fbe0cf2](https://github.com/fuzdev/fuz_app/commit/fbe0cf2))
- fix: `ActionDispatcher.receive` logs an error thrown by a `send_response` handler, where it answered the request and dropped the error ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `assert_sensitive_routes_rate_limited` checks every route against a pattern with the `g` flag, where it could skip one ([4d4c429](https://github.com/fuzdev/fuz_app/commit/4d4c429))
- fix: cap the `timeout_ms` of `create_session_recheck` at the longest timer delay, where a longer one could abort the recheck almost at once ([66b10d5](https://github.com/fuzdev/fuz_app/commit/66b10d5))
- fix: `AccountSessionsState.submit_revoke_all` aborts a `fetch` in flight, whose late answer refilled the emptied list ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: cap `shutdown_drain_timeout_ms` at the longest timer delay, where a longer one made `AppServer.close` give up after 1 ms ([015645c](https://github.com/fuzdev/fuz_app/commit/015645c))
- fix: a signup whose settings load finds the database unavailable writes its `internal_error` failure row ([60851e1](https://github.com/fuzdev/fuz_app/commit/60851e1))
- fix: `FrontendWebsocketClient.request` on a connected client with the queue on rejects params that do not serialize with `internal_error` at once, where it queued them and left the promise unsettled ([c81ee6f](https://github.com/fuzdev/fuz_app/commit/c81ee6f))
- fix: `SocketTab.request` on a closing socket rejects with `service_unavailable`, as on a closed one, where it threw a plain `Error` ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `spawn_backend` rejects when the backend exits after its health check passes and before its daemon token is read ([aefa096](https://github.com/fuzdev/fuz_app/commit/aefa096))
- fix: `spawn_backend` names the backend and closes its log file when Node refuses the spawn at once, such as for an argument that is too long ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: `SseRegistry.admit` returns `false`, and `subscribe` closes its stream, when a close listener of a stream the cap evicts closes the new registration or the registry ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `SseStream.send` logs an error for a value with no JSON text, such as `undefined`, and sends nothing, where it sent `data: undefined` ([b7c16a9](https://github.com/fuzdev/fuz_app/commit/b7c16a9))
- fix: the error of `describe_sse_route_tests` for a stream left open names the method it called, `account_session_revoke_all` ([64eb254](https://github.com/fuzdev/fuz_app/commit/64eb254))
- fix: `SurfaceExplorer` renders repeated WebSocket origins and roles, and events that share a method, where it threw `each_key_duplicate` ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: `SurfaceExplorer` renders middleware layers that share a name, where it threw `each_key_duplicate` ([a143831](https://github.com/fuzdev/fuz_app/commit/a143831))
- fix: `describe_spine_cross_suites` fails an `expected_skips` entry for a suite that skips itself because the mounted surface lacks its method, as stale, where it passed silently ([e31f2d1](https://github.com/fuzdev/fuz_app/commit/e31f2d1))
- fix: `TableState.delete_row` lowers `total` once when a refetch answers during the delete, where it counted the row out twice ([12ad706](https://github.com/fuzdev/fuz_app/commit/12ad706))
- fix: `TableState.fetch` clears the previous table's rows when the table changes and drops a superseded answer, and `delete_row` updates only the table it deleted from ([b21d15a](https://github.com/fuzdev/fuz_app/commit/b21d15a))
- fix: close the database `create_test_app_server` created when its `audit_factory` throws, and migrate the `migration_namespaces` each call passes, where one sharing a name with an earlier call's got that call's tables ([7338195](https://github.com/fuzdev/fuz_app/commit/7338195))
- fix: list the actors `create_test_extra_actor` seeds in insert order on PGlite, whose clock can repeat a value, and name an absent table in `assert_columns_match_live` when it is called like an `Object.prototype` member ([d4da7fb](https://github.com/fuzdev/fuz_app/commit/d4da7fb))
- fix: `TestingGate.wait` keeps waiting when the request that woke it is released before it answers, instead of answering `0` ([5758d5d](https://github.com/fuzdev/fuz_app/commit/5758d5d))
- fix: `start_testing_server` binds the host `[::1]`, which it accepted and Node then failed to resolve ([9849f68](https://github.com/fuzdev/fuz_app/commit/9849f68))
- fix: `start_testing_server` logs a valid URL for the host `::1`, with brackets ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))
- fix: the Node testing server's shutdown closes a kept-alive connection once its last response is done, instead of waiting out its keep-alive ([9849f68](https://github.com/fuzdev/fuz_app/commit/9849f68))
- fix: keep the reason as the body's `error` when a thrown JSON-RPC error's `data` holds an `error` of its own ([cfa46fb](https://github.com/fuzdev/fuz_app/commit/cfa46fb))
- fix: a superseded answer no longer overwrites the newer one in `AppSettingsState.fetch`, `AppSettingsState.update_open_signup`, and `AuditLogState.fetch_role_grant_history` ([66b10d5](https://github.com/fuzdev/fuz_app/commit/66b10d5))
- fix: `AdminAccountsState.fetch` and `AccountSessionsState.fetch` drop a superseded answer, where one landing late replaced the newer list ([a143831](https://github.com/fuzdev/fuz_app/commit/a143831))
- fix: answer `result: null` when an action's handler returns `undefined`, where the response had no `result` and clients did not accept it ([79ad955](https://github.com/fuzdev/fuz_app/commit/79ad955))
- fix: in DEV, `create_validated_broadcaster` logs an error a `params` schema throws and still broadcasts, instead of throwing it to the caller ([b7c16a9](https://github.com/fuzdev/fuz_app/commit/b7c16a9))
- fix: `with_database_name` keeps a `%` in the database name ([1d1f56f](https://github.com/fuzdev/fuz_app/commit/1d1f56f))
- fix: `FrontendWebsocketClient` measures its heartbeat on the monotonic clock, so a step of the wall clock no longer closes a live socket or holds heartbeats off ([6b3f4f9](https://github.com/fuzdev/fuz_app/commit/6b3f4f9))
- fix: `FrontendWebsocketClient.set_reconnect` measures the time a reconnect has waited on the monotonic clock, so a step of the wall clock no longer moves it later or leaves a shorter delay unapplied ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: `create_ws_test_harness`'s `on_request` answers a request started in `on_socket_open`, where the reply was dropped, and a reply that settles after the socket closed no longer rejects unhandled ([4d4c429](https://github.com/fuzdev/fuz_app/commit/4d4c429))
- fix: `register_action_ws` and a `ws_endpoints` entry refuse a `max_message_bytes` that is not a safe integer 0 or more, where `NaN` turned the message cap off ([8e97d7a](https://github.com/fuzdev/fuz_app/commit/8e97d7a))
- fix: the server measures a WebSocket's receive silence on the monotonic clock, so a step of the wall clock no longer closes live sockets with `WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT` or keeps silent ones open ([925f46f](https://github.com/fuzdev/fuz_app/commit/925f46f))
- fix: `FrontendWebsocketTransport.send` answers `internal_error` for a message that does not serialize, where it rejected ([92c2277](https://github.com/fuzdev/fuz_app/commit/92c2277))
- fix: a WebSocket whose client took the bytes a write deadline covers is no longer dropped as stalled when it took them in the last milliseconds before `WS_WRITE_STALL_TIMEOUT`, or because the frame header of a later frame still in the socket's buffer was counted against it; on Node's `ws`, a client that reads nothing is no longer kept past the deadline ([925f46f](https://github.com/fuzdev/fuz_app/commit/925f46f))
- fix: `xfail_matches` takes a frozen `RegExp`, and no longer moves the `lastIndex` of a `g` or `y` one ([e7af8bd](https://github.com/fuzdev/fuz_app/commit/e7af8bd))

## 0.211.0

### Minor Changes

- feat: make cross-backend setup failures readable and extend the WebSocket envelope suite ([697f8b8](https://github.com/fuzdev/fuz_app/commit/697f8b8))
  
  - a failed `globalSetup` built by `create_cross_backend_global_setup` or `create_dual_spawn_global_setup` prints its error and cause chain; wrap your own setups with `with_legible_setup_failure` (`testing/cross_backend/legible_setup_failure.ts`)
  - `create_dual_spawn_global_setup` takes `cargo_binaries`, building a side's binary before the spawns
  - `make_default_rust_backend_config` gives a backend 30s to start, down from 120s; build its binary before the spawn, with `cargo_binaries`
  - the `ws_envelope` suite covers version, `method`, `params` and id errors, and the id each refusal echoes
  - `assert_action_manifests_equal` throws on an empty manifest
- Update dependencies (BREAKING CHANGES) ([ce7cb39](https://github.com/fuzdev/fuz_app/commit/ce7cb39))
  
  Breaking dependency changes:
  - @fuzdev/fuz_util: 0.88.0 → 0.89.0 (minor)
  - @fuzdev/fuz_css: 0.86.0 → 0.89.0 (minor)
  - @fuzdev/fuz_ui: 0.242.0 → 0.246.0 (minor)
- fix: stop the backend as well as its `pglet_server` when a signal ends a cross-backend run ([afb4999](https://github.com/fuzdev/fuz_app/commit/afb4999))
  
  - `register_exit_cleanup` (`testing/cross_backend/exit_cleanup.ts`) registers a cleanup of your own to run beside them
- break: require `@hono/node-server` 2.1.9 or later ([0cdca7e](https://github.com/fuzdev/fuz_app/commit/0cdca7e))
  
  - an SSE stream now closes on the request's `signal` alone, which that version aborts even when it is first read after the client has left
- feat: add `find_postgres_programs(spawn)` to `dev/setup.ts`, the `createdb` and `dropdb` that `create_database` and `reset_database` take, found through gro's `spawn` ([cc378e4](https://github.com/fuzdev/fuz_app/commit/cc378e4))
- feat: add `raw_http_send(base_url, request_bytes, options?)` to `testing/transports/raw_http.ts`: send raw bytes, get the one whole response parsed, or an error saying what came instead ([198c0d8](https://github.com/fuzdev/fuz_app/commit/198c0d8))
  
  - **breaking:** `raw_http_exchange` loses `until`: it always reads to the close, and `raw_http_send` replaces `until: 'response'`
  - a response with no `Content-Length` or chunked framing is read to the connection's close, not to its head
  - a malformed chunk size no longer hangs `raw_http_parse_response`
  - `raw_http_parse_response` reads a `1xx`, `204` or `304` as bodiless whatever its framing headers say
- test: check more spine refusals in the shipped suites ([7a6c1d8](https://github.com/fuzdev/fuz_app/commit/7a6c1d8))
  
  - **breaking:** `describe_rpc_adversarial_cross_tests` requires `capabilities`; `describe_spine_cross_suites` passes them from the handle
  - `generate_input_test_cases` sends `null` to every field that refuses it, UUID and pattern near-misses, a bad item in an array of such strings, and an undeclared `acting`; void RPC inputs get the undeclared-key cases; a backend that takes an explicit `null` for an absent optional field now fails
  - `create_rpc_envelope_cases` sends each kind of non-object POST params, and over GET an empty `method`, an empty `id` and an unknown method
  - `rpc_adversarial` sends the protocol methods over HTTP
  - `ws_envelope` sends more malformed `cancel` frames, an unknown notification, and `cancel` as a request
  - `generate_rpc_auth_conformance_cases` adds malformed and foreign `acting` rows
  - `query_shape` checks the accepted spellings of empty params, `identity_parity` an unknown key on the password change, `transport_composition` that each refusal is JSON, and `request_target_conformance.json` an over-cap body on `/health` and unmatched paths
- break: remove unused testing exports and options ([697f8b8](https://github.com/fuzdev/fuz_app/commit/697f8b8))
  
  - `MinimalActionEnvironment`, `is_testing_gate_name`
  - `describe_standard_cross_process_tests`, `StandardCrossProcessTestOptions` and their module, `testing/cross_backend/standard_bundle.ts`; call `describe_standard_auth_cross_tests` and `describe_standard_cross_tests`
  - `provide_key` on `create_cross_backend_global_setup`, which always provides `backend_handle`
  - `before_spawn` and `databases` on `create_cross_backend_global_setup`; `cargo_binaries` builds the binary and opens its database
  - `bootstrap_overrides`, `log_path` and `log_allow_errors` on `make_default_ts_backend_config` and `make_default_rust_backend_config`, and the `DefaultBackendLogOptions` type; allow a suite's own error lines with `with_backend_log_allowances(config, allow)`
  - `test_timeout` and `hook_timeout` on `make_cross_backend_project`, which always sets 30s
  - `rpc_skip_methods` on `describe_spine_cross_suites` and `describe_standard_cross_tests`; `skip_methods` stays on `describe_rpc_round_trip_tests`

### Patch Changes

- fix: `GET /ready` checks the schema at most about once a second, however many anonymous requests it gets ([1f8a853](https://github.com/fuzdev/fuz_app/commit/1f8a853))
  
  - requests during a check share it, and its answer is served for `READY_ANSWER_TTL_MS` after
- fix: `assert_sensitive_routes_rate_limited` covers a `/signup` route by default ([de50763](https://github.com/fuzdev/fuz_app/commit/de50763))

## 0.210.0

### Minor Changes

- break: a migration edited after a database ran it refuses that database's boot ([d7abc65](https://github.com/fuzdev/fuz_app/commit/d7abc65))
  
  - the runner records each applied migration's `migration_checksum`, the BLAKE3 of its `sql`, in a new nullable `schema_version.checksum` column, which it adds to an existing tracker
  - a recorded checksum that differs from the code's throws `MigrationError` with the kind `checksum-mismatch`, before anything pending runs; a row without one, which every migration applied before this has, passes and is never filled in
  - a namespace whose entries are edited in place declares `editable: true` (`MigrationNamespace.editable`), and logs a warning for each edited entry instead; `fuz_cell` is declared so, and `fuz_auth` and `fuz_facts` are append-only
  - `run_migrations` without a `log` sends that warning to `console.warn`
  - a committed `/ready` fixture (`expected_schema.json`) gains the column: regenerate it
  - `create_spine_migration_namespace` returns an object frozen with its list and entries, and the fields of `Migration` and `MigrationNamespace` are `readonly`, so a consumer can't change a spine namespace's mode or chain
  - `docs/migrations.md` has the recipe to accept an edited entry on a database that keeps its data: bring the schema to the new text, then set the row's checksum to the code's
  
  break: the status and tracker readers carry the checksum
  
  - `Divergence` has a `checksum_mismatch` kind, and `MigrationStatus` has `edited`, the edited entries of an editable namespace, which `format_db_status` prints as `edited:` lines
  - `MigrationTrackerEntry` has `checksum`, so `_testing_migration_tracker` returns it, and `MigrationTrackerDiff` has a `tracker_checksum_differs` kind: twin backends run one SQL text per migration, byte for byte
- break: `Migration` is `{name, sql}`, and `up` is gone ([fc62ba0](https://github.com/fuzdev/fuz_app/commit/fc62ba0))
  
  - a migration holds its SQL as text, one statement or several, as the Rust spine's `Migration` does; `run_migrations` splits it and runs the statements in the chain's transaction
  - rewrite each `up: async (db) => {await db.query(a); await db.query(b)}` as `sql` holding `a; b`, under the same `name`: a database that recorded the migration sees nothing pending
  - a step that read the database in JS becomes SQL: an `IF NOT EXISTS`, a `WHERE`, or a `DO $$ … $$` block (`ADD CONSTRAINT` with an `EXCEPTION WHEN duplicate_object` handler in place of a catalog probe)
  - a text with an unterminated quote or comment, unbalanced parentheses, or a `BEGIN ATOMIC` function body fails with `migration-failed` before any of that migration runs; write such a function with a dollar-quoted body
  - a text holds no transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`)
  
  break: the auth DDL constants are gone
  
  - `auth/auth_ddl.ts` and `auth/audit_log_ddl.ts` are deleted, and `auth/role_grant_offer_sql.ts`, renamed from `auth/role_grant_offer_ddl.ts`, no longer exports `ROLE_GRANT_OFFER_SCHEMA`, `ROLE_GRANT_OFFER_PENDING_UNIQUE_INDEX` and `ROLE_GRANT_OFFER_INBOX_INDEX`; its sentinels, `ROLE_GRANT_OFFER_COLUMNS` and the select built on them stay
  - to create the tables, run `AUTH_MIGRATION_NS` through `run_migrations`; to read a migration's SQL, use its `sql`
  
  break: three modules are renamed, their exports' names unchanged
  
  - `db/cell_ddl.ts` is `db/cell_migrations.ts` (`CELL_MIGRATION_NS`, `CELL_DROP_TABLES`)
  - `db/fact_ddl.ts` is `db/fact_migrations.ts` (`FACT_MIGRATION_NS`, `FACT_DROP_TABLES`)
  - `auth/role_grant_offer_ddl.ts` is `auth/role_grant_offer_sql.ts`
  
  feat: the spine's migrations are `.sql` files the Rust spine runs byte for byte
  
  - the schema they create is unchanged, and a migrated database sees nothing pending
  - `split_sql_statements` (`db/sql_statements.ts`) divides a SQL text into its statements

### Patch Changes

- fix: migration error hints no longer suggest unsafe tracker deletes ([38d402a](https://github.com/fuzdev/fuz_app/commit/38d402a))
  
  - `binary-older-than-db` says to run a binary that includes the migrations, restore the database from a backup taken before them, or revert a shortened migrations list; it no longer suggests deleting `schema_version` rows
  - `name-divergence-at-N` limits deleting rows to re-apply the tail to migrations whose bodies are idempotent

## 0.209.0

### Minor Changes

- break: the cross-backend suites' tested Bun floor is 1.5.0; `ws_upgrade_runtime_refusals` is `runtime_refusals` ([7acca39](https://github.com/fuzdev/fuz_app/commit/7acca39))
  
  - `BackendCapabilities.ws_upgrade_runtime_refusals` is renamed `runtime_refusals`, `WS_UPGRADE_RUNTIME_REFUSALS` `RUNTIME_REFUSALS` and `WsUpgradeRuntimeRefusal` `RuntimeRefusal`, and it covers plain requests too: `'repeated_host'` joins `'empty_host'`, for a runtime that answers more than one `Host` line with its own bodiless `400`, as Bun does from 1.5.0. A Bun backend of your own declares `runtime_refusals: ['repeated_host']`
  - a row of `request_header_conformance.json` lists them as `runtime_refusals`, was `upgrade_runtime_refusal`
  - the Bun spine config declares `ws_handshake_pipelining: true`: from 1.5.0 Bun hands over frames sent with the upgrade request, so a Bun backend's `expected_capability_skips` drops it
- break: `cell_audit_list` is a global admin's alone ([6f478ad](https://github.com/fuzdev/fuz_app/commit/6f478ad))
  
  - only a caller holding the global `admin` role reads a cell's audit timeline; the cell's owner now gets the `cell_not_found` 404 a viewer, an editor and a stranger get, the same answer as a missing id. An admin gets that 404 for a missing or deleted cell. Input bounds still refuse with `invalid_params` ahead of the gate, for every caller the dispatcher admits
  - `cell_audit_list`'s `cell_id` declares `id_access` `admin:field` (was `manage`), so the action manifest's column moves with it, and the spine's id seeding runner no longer seeds the method (an `admin` field is declared, not tested; the shared cell relations suite holds the 404 for the owner, an editor, a viewer and a stranger)
  - `CellAccess`'s `'manage'` covers a cell's deletion, visibility and grants, no longer its audit timeline
  - a UI that offered a cell's timeline to its owner gates it on the global `admin` role instead
- break: `cell_get`'s bundle limit counts the edges the caller may view ([6ab2633](https://github.com/fuzdev/fuz_app/commit/6ab2633))
  
  - `cell_get` reads its `fields` and `members` through the caller-scoped relation reads, the far-end filter applied before `CELL_RELATIONS_BUNDLE_LIMIT`: a hidden edge no longer takes a slot, so visible edges past a run of hidden ones are bundled, and `fields_truncated` / `members_truncated` now mean more edges the caller may view (they were `true` whenever the raw relation passed the limit)
  
  break: `query_cell_visible_ids` is deleted
  
  - its one caller, `cell_get`'s bundle, now filters in SQL before its limit; a caller that needs the viewable subset of some ids reads them through `query_cell_list` with `ids` and its `caller`, or binds a `CellCaller` to a relation read
  
  break: the `fuz_cell` schema, edited in place
  
  - `cell_member.position` is `TEXT COLLATE "C"`, so the primary key orders a fractional index bytewise; the forward `cell_member_list` and `cell_get`'s bundle read it without an expression `COLLATE`
  - adds `idx_cell_parent` on `cell(parent_id, created_at, id)` for live rows; drops `idx_cell_data` (the GIN on `data`, which no query used) and `idx_cell_item_parent_position` (the primary key covers it)
  - the `full_cell_schema` migration's body changed in place, and migrations are tracked by name, so a database that already ran it keeps the old shape: on a non-`C` collation (`en_US.UTF-8`) it orders the forward member list and `cell_get`'s bundle by its own collation until migrated, and it still has `cell_item`, the `cell_visibility` enum and the old audit event names. Bring one to the new shape by hand, in one transaction: this entry's changes, the `cell.visibility` and `cell_field.name` ones, and the `cell_member` renames with the stored audit rows they name. It refuses, changing nothing, a database not in the shape it reads:
  
    ```sql
    BEGIN;
  
    -- Refuse, rolling back, unless the database is in the shape this step reads.
    DO $$
    BEGIN
      IF to_regclass('public.cell_item') IS NULL THEN
        RAISE EXCEPTION 'no cell_item table: this database is not in the shape this step reads';
      END IF;
      IF to_regclass('public.cell_member') IS NOT NULL THEN
        RAISE EXCEPTION 'cell_member already exists';
      END IF;
      IF to_regtype('public.cell_visibility') IS NULL THEN
        RAISE EXCEPTION 'no cell_visibility type: this database is not in the shape this step reads';
      END IF;
      IF EXISTS (SELECT 1 FROM audit_log
          WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete', 'cell_clone')
            AND metadata IS NOT NULL AND jsonb_typeof(metadata) <> 'object') THEN
        RAISE EXCEPTION 'an audit row to rewrite has metadata that is not an object';
      END IF;
    END
    $$;
  
    -- positions and names order bytewise; each ALTER rewrites its table and rebuilds its primary key
    ALTER TABLE cell_item ALTER COLUMN position TYPE text COLLATE "C";
    ALTER TABLE cell_field ALTER COLUMN name TYPE text COLLATE "C";
    DROP INDEX IF EXISTS idx_cell_data;
    DROP INDEX IF EXISTS idx_cell_item_parent_position;
    CREATE INDEX IF NOT EXISTS idx_cell_parent ON cell (parent_id, created_at, id) WHERE deleted_at IS NULL;
  
    -- cell_item is cell_member(list_id, position, member_id, created_at)
    ALTER TABLE cell_item RENAME TO cell_member;
    ALTER TABLE cell_member RENAME COLUMN parent_id TO list_id;
    ALTER TABLE cell_member RENAME COLUMN child_id TO member_id;
    ALTER TABLE cell_member RENAME CONSTRAINT cell_item_pkey TO cell_member_pkey;
    ALTER TABLE cell_member RENAME CONSTRAINT cell_item_parent_id_fkey TO cell_member_list_id_fkey;
    ALTER TABLE cell_member RENAME CONSTRAINT cell_item_child_id_fkey TO cell_member_member_id_fkey;
    ALTER INDEX idx_cell_item_child RENAME TO idx_cell_member_member;
    -- PostgreSQL 18 names its NOT NULL constraints; earlier versions keep none to rename
    DO $$
    DECLARE
      pair text[];
    BEGIN
      FOREACH pair SLICE 1 IN ARRAY ARRAY[
        ['cell_item_parent_id_not_null', 'cell_member_list_id_not_null'],
        ['cell_item_position_not_null', 'cell_member_position_not_null'],
        ['cell_item_child_id_not_null', 'cell_member_member_id_not_null'],
        ['cell_item_created_at_not_null', 'cell_member_created_at_not_null']
      ] LOOP
        IF EXISTS (SELECT 1 FROM pg_constraint
            WHERE conrelid = 'cell_member'::regclass AND conname = pair[1]) THEN
          EXECUTE format('ALTER TABLE cell_member RENAME CONSTRAINT %I TO %I', pair[1], pair[2]);
        END IF;
      END LOOP;
    END
    $$;
  
    -- visibility is text with a CHECK; the default depends on the enum, so it goes first
    ALTER TABLE cell ALTER COLUMN visibility DROP DEFAULT;
    ALTER TABLE cell ALTER COLUMN visibility TYPE text USING visibility::text;
    ALTER TABLE cell ALTER COLUMN visibility SET DEFAULT 'private';
    ALTER TABLE cell ADD CONSTRAINT cell_visibility_check CHECK (visibility IN ('private', 'public'));
    DROP TYPE cell_visibility;
  
    -- stored audit rows: metadata keys first, while the old event names still select the rows
    UPDATE audit_log
    SET metadata = (metadata - 'parent_id' - 'child_id')
      || CASE WHEN metadata ? 'parent_id'
        THEN jsonb_build_object('list_id', metadata -> 'parent_id') ELSE '{}'::jsonb END
      || CASE WHEN metadata ? 'child_id'
        THEN jsonb_build_object('member_id', metadata -> 'child_id') ELSE '{}'::jsonb END
    WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete')
      AND metadata IS NOT NULL;
    UPDATE audit_log
    SET metadata = (metadata - 'item_count') || jsonb_build_object('member_count', metadata -> 'item_count')
    WHERE event_type = 'cell_clone' AND metadata ? 'item_count';
    UPDATE audit_log
    SET event_type = CASE event_type
        WHEN 'cell_item_insert' THEN 'cell_member_insert'
        WHEN 'cell_item_move' THEN 'cell_member_move'
        WHEN 'cell_item_delete' THEN 'cell_member_remove'
        WHEN 'cell_field_delete' THEN 'cell_field_remove'
      END
    WHERE event_type IN ('cell_item_insert', 'cell_item_move', 'cell_item_delete', 'cell_field_delete');
  
    COMMIT;
    ```
  
    Each `ALTER … TYPE` rewrites its table and rebuilds its primary key. The visibility default goes first and comes back as text, since a default cast to the enum keeps the type in use. The audit rows keep their `seq` and contents but for the renamed event types and keys; a `cell_member_remove` row written by a staged delete, which named no member, still names none
  
  break: the schema snapshot records column collation
  
  - `ColumnSnapshot` gains `collation_name` (`information_schema.columns.collation_name`, `null` for the database default and an uncollatable type), and `diff_schema_snapshots` compares it, so twins declaring different collations on a column fail `assert_schema_snapshots_equal`. A consumer building `ColumnSnapshot` values by hand adds the field; the Rust twin's `_testing_schema_snapshot` answers it too
- break: `cell_list` pages by keyset cursor and answers `{items, next_cursor, cell_grants?}` ([fd3efb2](https://github.com/fuzdev/fuz_app/commit/fd3efb2))
  
  - `cell_list` takes `cursor` (the previous page's `next_cursor`, absent or `null` for the first page) in place of `offset`, and answers `{items, next_cursor}` in place of `{cells}`; `cell_grants` stays beside them on the `shared_with: 'me'` path. A row added between two fetches, or edited under `order_by: 'created_at'`, no longer repeats or skips one on the next page; under `'updated_at'` an edit moves its row (`CellListInput`)
  - a cursor names its list and the order that minted it, `v1.<tag>.<micros>.<id>` with the tag `cell_cd`, `cell_ca`, `cell_ud` or `cell_ua` (`cell_list_order_tag`, `CELL_LIST_CURSOR_GRAMMAR`, `CellListCursor`); a cursor off that grammar (another list's, an untagged one, micros past 9999), or naming another `order_by` / `order_direction` than the request's, is `invalid_params` with the reason `cursor_invalid`
  - `order_by: 'updated_at'` orders by `COALESCE(updated_at, created_at)`, so a never-edited cell sorts by its creation, where it sorted after every edited cell
  - an `ids` batch is never paged: it answers every live cell named that the caller may view, up to `CELL_LIST_LIMIT_MAX`, with `next_cursor: null`, where it answered the default page of 50. `limit`, `cursor`, `order_by` or `order_direction` beside `ids` is `invalid_params` with the reason `cell_list_ids_unpaged` (`ERROR_CELL_LIST_IDS_UNPAGED`); the other filters still combine with it
  - a caller with no acting actor that is authenticated (an account with several actors naming none in `acting`) is refused `created_by` and `shared_with` with `cell_list_created_by_requires_auth` and `cell_list_shared_with_requires_auth`, as an unauthenticated one is, where it was served
  - `query_cell_list` returns one page's rows, each a `CellListRow` (the `CellRow` with the caller's level, `access`, and its position, `page_micros`), and takes `after` (a parsed cursor's position) in place of `offset`; its `limit` is the rows read. Build the page with `to_list_page(rows, limit, to_item, cell_list_order_tag(order_by, order_direction))`
  - the `SPINE_LIST_PAGING` census lists `cell_list` as `cursor`, with its tags
  
  break: a cell answers `updated_by` and `grant_count` by the caller's level
  
  - every output carrying a `CellJson` (`cell_create`, `cell_get`, `cell_update`, `cell_clone`, `cell_list`) answers `updated_by` as `null` to a caller below edit on the cell, and `grant_count` as `null` to one below manage; `CellJson.grant_count` is nullable. `created_by` is unchanged
  - `to_cell_json(row, access)` takes the caller's level, required
  
  feat: `cell_list` filters by `parent_id`
  
  - `parent_id` lists the children of one cell, each still gated by view; it declares `id_access: view`
  
  break: every list cursor names its list: `v1.<tag>.<micros>.<id>`
  
  - `invite_list` mints `v1.invite_cd.<micros>.<id>` and `admin_session_list` `v1.session_cd.<micros>.<id>`, where both minted `v1.<micros>.<id>`. Cursors are opaque to clients, but one saved before the change is refused with `cursor_invalid`: page again from the start. Each list refuses every other list's cursor, and every list refuses micros past 9999-12-31 (`LIST_PAGE_MICROS_MAX`) at params validation, where such a cursor reached the query
  - `db/list_page.ts`: a list declares a `ListPageCursorGrammar` (its tags, `<list>_<order>`, and its id kind) and builds its wire schema with `list_page_cursor_schema`; `INVITE_LIST_CURSOR_GRAMMAR` (`auth/invite_schema.ts`) and `ADMIN_SESSION_LIST_CURSOR_GRAMMAR` (`auth/account_schema.ts`) are the spine's. `ListPageCursor`, `ListPageHashCursor`, `LIST_PAGE_CURSOR_REGEX`, `LIST_PAGE_HASH_CURSOR_REGEX`, `LIST_PAGE_CURSOR_LENGTH_MAX` and `LIST_PAGE_HASH_CURSOR_LENGTH_MAX` are removed: build the schema, `list_page_cursor_regex` and `list_page_cursor_length_max` from a grammar
  - `encode_list_page_cursor(position, tag)` and `to_list_page(rows, limit, to_item, tag)` take the tag, required, and throw for a row whose sort key is before 1970 or past 9999, which no cursor can carry; `parse_list_page_cursor(cursor, grammar)` answers `{tag, position}` or `null`
  - `list_page_key_micros_sql`, `list_page_key_order_sql` and `list_page_key_after_sql` build a page over any sort key and `ListPageDirection`
  - `ListPagingEntry` gains `tags`: a `cursor` entry names its tags, and the census refuses a cursor entry without them and a tag two lists share
- break: the value a cell rule binds for the caller is a `CellCaller` ([da168ef](https://github.com/fuzdev/fuz_app/commit/da168ef))
  
  - `CellViewer` is `CellCaller`, and its family follows: `CELL_CALLER_ANONYMOUS`, `CELL_CALLER_UNRESTRICTED`, `cell_caller_from_auth`, `cell_caller_params`, `CellCallerRoleGrant` and `CellCallerSqlParams` (`db/cell_access_sql.ts`); `query_cell_for_caller` and `query_cell_access_for_caller` (`db/cell_queries.ts`); `CellListParams.viewer` is `caller`, and the relation reads' and `query_cell_load_many_within`'s `viewer` parameter is `caller`
  
  break: a list cell's members are `cell_member` rows, and the verbs and wire say so
  
  - the table `cell_item(parent_id, position, child_id, created_at)` is `cell_member(list_id, position, member_id, created_at)`, its reverse-lookup index `idx_cell_member_member`, its constraints PostgreSQL's default names for the new table; a database that already ran `full_cell_schema` gets there by the hand step in the `fuz_cell` schema entry
  - the verbs: `cell_item_insert`, `cell_item_move`, `cell_item_delete` and `cell_item_list` are `cell_member_insert`, `cell_member_move`, `cell_member_remove` and `cell_member_list`; `cell_field_delete` is `cell_field_remove`. Removing a member or a field leaves the cell it names untouched
  - the wire: every member verb takes `list_id` and `member_id` in place of `parent_id` and `child_id`; a member is `{list_id, position, member_id, created_at}` (`CellMemberJson`); `cell_member_insert` and `cell_member_move` answer `{member}`, not `{item}`; `cell_member_remove` and `cell_field_remove` answer `{ok, removed}`, not `{ok, deleted}`; `cell_member_list` still answers `{items, next_cursor, cells?}`; `cell_get`'s bundle answers `members` and `members_truncated` in place of `items` and `items_truncated`; `cell_clone`'s `deep` recurses into `members[]`
  - the refusal reasons: `cell_item_position_taken` is `cell_member_position_taken`, and `cell_item_list_requires_parent_or_child` is `cell_member_list_requires_list_or_member`
  - the audit log: the events `cell_item_insert`, `cell_item_move` and `cell_item_delete` are `cell_member_insert`, `cell_member_move` and `cell_member_remove`, and `cell_field_delete` is `cell_field_remove`; their metadata names `list_id` and `member_id` in place of `parent_id` and `child_id`, and `cell_member_remove`'s `member_id` is required, as the event is written only when a member was removed; `cell_clone`'s `item_count` is `member_count`; `cell_audit_list` finds a cell on `list_id` and `member_id`. The hand step rewrites the stored rows
  - the exports: `auth/cell_item_action_specs.ts`, `auth/cell_item_actions.ts`, `auth/cell_item_audit_metadata.ts` and `db/cell_item_queries.ts` are `auth/cell_member_action_specs.ts`, `auth/cell_member_actions.ts`, `auth/cell_member_audit_metadata.ts` and `db/cell_member_queries.ts`, and their names follow: `CellMemberJson` and `to_cell_member_json` (were `ItemJson` and `to_item_json`), `CellMemberPosition`, `CellMemberRow`, `CellMemberEdgeRow`, `CELL_MEMBER_COLUMNS`, `CellMemberInsertQueryInput`, `CellMemberInsertInput` / `CellMemberMoveInput` / `CellMemberRemoveInput` / `CellMemberListInput` and their outputs, `cell_member_insert_action_spec` / `cell_member_move_action_spec` / `cell_member_remove_action_spec` / `cell_member_list_action_spec`, `all_cell_member_action_specs`, `create_cell_member_actions`, `CellMemberInsertAuditMetadata` / `CellMemberMoveAuditMetadata` / `CellMemberRemoveAuditMetadata`, `ERROR_CELL_MEMBER_POSITION_TAKEN`, `ERROR_CELL_MEMBER_LIST_REQUIRES_LIST_OR_MEMBER`, and `query_cell_member_insert` / `query_cell_member_move` / `query_cell_member_remove` / `query_cell_member_list_for_list` / `query_cell_member_list_for_member`; `CellFieldRemoveInput` / `CellFieldRemoveOutput`, `cell_field_remove_action_spec`, `CellFieldRemoveAuditMetadata` and `query_cell_field_remove` (were `…Delete…`)
  - `FieldJson` / `to_field_json` are `CellFieldJson` / `to_cell_field_json`, and `GrantJson` / `to_grant_json` are `CellGrantJson` / `to_cell_grant_json`
- break: `cell_member_list` and `cell_field_list` page by keyset cursor, both directions, and answer `{items, next_cursor, cells?}` ([c75d9db](https://github.com/fuzdev/fuz_app/commit/c75d9db))
  
  - `cell_member_list` takes `cursor` (the previous page's `next_cursor`, absent or `null` for the first page) in place of `position_after`, forward (`list_id`) and reverse (`member_id`) alike; `cell_field_list` takes it in place of `name_after`, forward (`source_id`) and reverse (`target_id`). Both answer `{items, next_cursor}`; `cell_field_list` answered `{fields}`. The reverse lists, which had no cursor, page too
  - the cursors: forward `v1.member_pa.<position>` and `v1.field_na.<name>`, in the key's order compared bytewise; reverse `v1.member_ca.<micros>.<list_id>.<position>` and `v1.field_ca.<micros>.<source_id>.<name>`, oldest edge first, then the far end's id, then the key. A cursor off both grammars of its verb is refused at params validation, and one of the other direction by the handler, both `invalid_params` with the reason `cursor_invalid` (`CellMemberListCursor`, `CellFieldListCursor`, `CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR`, `CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR`, `CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR`, `CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR`)
  - the forward lists order by `position` and `name` bytewise (`COLLATE "C"`): on an `en_US.UTF-8` PostgreSQL a mixed-case position (`a` before `B`) or an underscored name sorted by the locale, and now sorts bytewise as the fractional index means. Each takes the collation from its column (`cell_member.position` and `cell_field.name`, `TEXT COLLATE "C"`), so a database that ran `full_cell_schema` before those column changes orders them by its own collation until migrated (see the `fuz_cell` schema entry)
  - `with_cells: true` adds `cells`: each distinct far end of the page's edges once, in the order the edges first name it, as the caller may see it (`CellJson` with its level's two nulls). Beside a `limit` past `CELL_LIST_LIMIT_MAX` (200) it is `invalid_params` with the reason `cell_relation_list_with_cells_limit` (`ERROR_CELL_RELATION_LIST_WITH_CELLS_LIMIT`, `auth/cell_relation_list_limit.ts`)
  - `query_cell_member_list_for_member` and `query_cell_field_list_for_target` take `after` and return rows with `page_micros` (`CellMemberEdgeRow`, `CellFieldEdgeRow`)
  
  break: `cell_grant_list` pages by keyset cursor and answers `{items, next_cursor}`
  
  - `cell_grant_list` takes `limit` (default `CELL_GRANT_LIST_LIMIT_DEFAULT`, 50, max `CELL_GRANT_LIST_LIMIT_MAX`, 200) and `cursor` (`v1.grant_ca.<micros>.<grant_id>`, oldest first, `CELL_GRANT_LIST_CURSOR_GRAMMAR`), and answers `{items, next_cursor}` in place of `{grants}`, which held every grant on the cell
  - `query_cell_grant_list_for_cell` takes `{limit, after}` and returns `CellGrantPageRow`s; omitted, it still reads every grant
  
  break: `db/list_page.ts` cursors carry a natural key
  
  - `ListPageCursorGrammar.id_kind` may be `null`, and a grammar may name a `natural_kind` (`ListPageNaturalKind`, `'position'` or `'name'`): `<key>` alone, or `<micros>.<id>.<key>` beside an id kind. Read one with `parse_list_page_natural_cursor`, mint one with `encode_list_page_natural_cursor`, page with `to_list_page_natural`; `list_page_natural_collate_sql`, `list_page_natural_after_sql` and `list_page_natural_order_sql` build the SQL. `list_page_cursor_schema` takes one grammar or several, for a verb that reads a list both ways
  - the `SPINE_LIST_PAGING` census lists `cell_member_list`, `cell_field_list` and `cell_grant_list` as `cursor`, with their tags
  
  break: `CellJson` and its pieces move to `auth/cell_json_schema.ts`
  
  - `CellJson`, `CellVisibility`, `CellPath`, `CellRevision`, `CELL_PATH_LENGTH_MAX`, `CELL_KIND_LENGTH_MAX` and `CELL_REVISION_MAX` moved out of `auth/cell_action_specs.ts`, so the relation specs answer cells without a module cycle: import them from there
- break: `cell.visibility` is text with a `CHECK`, and `cell_field.name` is collated `"C"` ([6fae6fc](https://github.com/fuzdev/fuz_app/commit/6fae6fc))
  
  - `cell.visibility` is `TEXT NOT NULL DEFAULT 'private'` with the column check `cell_visibility_check` (`'private'` or `'public'`); the `cell_visibility` enum type is gone, so SQL casting to `::cell_visibility` fails, and a visibility binds as text. `CellVisibility` and its wire values are unchanged
  - `cell_field.name` is `TEXT COLLATE "C"`, so the primary key serves the forward `cell_field_list`'s bytewise order, which reads the column without an expression `COLLATE`
  - both are edits to the `full_cell_schema` migration's body, which a database that already ran it doesn't run again: bring one to the new shape with the hand step in the `fuz_cell` schema entry
- fix: the RPC client's error phases, and what an invalid handler output says ([040c879](https://github.com/fuzdev/fuz_app/commit/040c879))
  
  - a `receive_response` handler that throws now runs the `receive_error` handler, as a `send_request` throw already ran `send_error`
  - a handler output that doesn't match `spec.output` is an `internal_error` (was `validation_error`), and its `data` no longer carries `output`; answering a remote caller, the mismatch is described only in development, and logged in production
  - a `send_error` handler that throws while answering a remote caller no longer sends its raw message in production; that and any other redacted throw is logged
  - `create_throwing_api` leaves a sync `local_call` method synchronous: its value is returned as it is, never a promise and never unwrapped as a `Result`, and its throw is synchronous too
  - an async `local_call` whose `signal` is already aborted answers `request_cancelled` (was `internal_error`)
  
  break: remove `create_action_event_from_json` and `ActionEvent.update_progress`
  
  - construct with `new ActionEvent(environment, spec, json)`, the spec from `environment.lookup_action_spec(json.method)`, throwing when that is `undefined`; set `progress` with `event.set_data({ ...event.data, progress } as ActionEventDataUnion)`
- break: the attack surface suites take `surface_source`, as every other suite does ([0154f13](https://github.com/fuzdev/fuz_app/commit/0154f13))
  
  - `describe_adversarial_auth`, `describe_adversarial_input`, `describe_adversarial_404`, `describe_rpc_attack_surface_tests` and `describe_standard_attack_surface_tests` take `surface_source: AppSurfaceSpec` in place of `build: () => AppSurfaceSpec`: pass `create_my_app_surface_spec()`
  - `describe_standard_attack_surface_tests` also takes `rebuild_surface_source: () => AppSurfaceSpec`, the function itself, for its determinism test
  - `assert_surface_deterministic` takes the surface and the function that rebuilds it

## 0.208.0

### Minor Changes

- break: role grants need an acting actor — `RequestContext` and `CellViewer` are unions whose types admit no actor-less caller holding roles ([91a1858](https://github.com/fuzdev/fuz_app/commit/91a1858))
  
  - `RequestContext` is now `RequestAccountContext | RequestActorContext`, told apart by `actor`: the account-only arm is `{account, actor: null, role_grants: readonly []}`, the actor arm `{account, actor, role_grants}`, and every field of both is `readonly`, the actor arm's `role_grants` a `ReadonlyArray`. `RequestActorContext` no longer extends an interface; it is the actor arm itself. A hand-built context that sets `actor: null` must set `role_grants: []`, and one typed `actor: Actor | null` with grants no longer type-checks — build the arm it means. Code that assigned `ctx.role_grants = …` builds a new context instead (`{...ctx, role_grants}`). A test that cast a partial object `as RequestActorContext` is unaffected
  - `refresh_role_grants` takes and returns `RequestActorContext`; it threw on an account-grain context and now refuses one at compile time. Narrow on `ctx.actor !== null` first
  - `recheck_admission`'s `RecheckAdmissionInput.request_context` is a `RequestActorContext`, as on the Rust spine: every long-lived connection's gate requires an acting actor, so the actor re-read is no longer conditional. A direct caller holding a `RequestContext` narrows it where its gate's `actor: 'required'` is known; `register_action_ws` does so at the upgrade, refusing an account-only context as it refuses a credential naming another account
  - `CellViewer` (`db/cell_access_sql.ts`) is three arms on `kind`: `{kind: 'anonymous'}`, `{kind: 'actor', actor_id, is_admin, role_grants}` with `role_grants` a list of `{role, scope_id}` pairs (`CellViewerRoleGrant`), and `{kind: 'unrestricted'}`. The parallel `role_grant_roles` / `role_grant_scope_ids` arrays are gone from the shape — `cell_viewer_params` unzips the pairs for SQL, binding the same four values as before, and no longer throws, since nothing can be unparallel. `CELL_VIEWER_ANONYMOUS` and `CELL_VIEWER_UNRESTRICTED` are the `anonymous` and `unrestricted` arms; the unrestricted read no longer poses as a global admin
  - `cell_viewer_from_auth` maps `null` and an account-grain context to `anonymous` and an actor context to `actor`, answering as before
  - a consumer building a `CellViewer` by hand writes the arm: `{actor_id: null, ...}` becomes `CELL_VIEWER_ANONYMOUS`, an actor's viewer `{kind: 'actor', actor_id, is_admin, role_grants: [{role, scope_id}]}`
  - `docs/security.md` § Authorization states the rule: role grants, and with them every role-shaped arm, need an acting actor
- feat: read the caller's level on a cell without the row ([3e0614c](https://github.com/fuzdev/fuz_app/commit/3e0614c))
  
  - `query_cell_access_for_viewer(deps, auth, id)` in `db/cell_queries.ts`: `query_cell_for_viewer`'s statement projecting `access` alone, `null` for a missing or deleted cell; the edit gate's reads before and after `lock_editable_cell`'s lock, a link's far-end check, and `cell_grant_revoke`'s `still_admitted` use it, so none fetches `data`
  - `cell_access_edits(access)` in `db/cell_access_sql.ts`: whether a `CellAccess` reaches edit (`'edit'` or `'manage'`), what the edit gates and `cell_get`'s `can_edit` ask
- break: `db/cell_view_sql.ts` is renamed `db/cell_access_sql.ts`; its exports keep their names ([8716a7c](https://github.com/fuzdev/fuz_app/commit/8716a7c))
  
  - import `can_view_cell_sql`, `caller_role_grants_cte`, `cell_grant_admits_caller_sql`, `CellViewer`, `CellViewerSqlParams`, `cell_viewer_params`, `CELL_VIEWER_ANONYMOUS` and `CELL_VIEWER_UNRESTRICTED` from `@fuzdev/fuz_app/db/cell_access_sql.ts`
  
  feat: the caller's level on a cell, in SQL
  
  - `CellAccess`, `'none' | 'view' | 'edit' | 'manage'`, and `cell_access_sql(c_alias, params)`, a text expression answering the caller's level on a cell, its view arm `can_view_cell_sql` itself; it needs the `caller_role_grants_cte` in scope
  - `query_cell_grants_for_caller_in_cells` embeds `cell_grant_admits_caller_sql`, answering as before
- break: `require_editable_cell` is removed; `lock_editable_cell` is every content write's edit gate ([0f871c9](https://github.com/fuzdev/fuz_app/commit/0f871c9))
  
  - `lock_editable_cell` (`auth/cell_action_helpers.ts`) now gates the caller on edit on an unlocked read of the level alone, so a refused caller takes no lock, then locks the cell's row and reads the level again under it; its signature and return are unchanged. A consumer that called `require_editable_cell` before `lock_editable_cell` drops the first call; one that called it alone, for a gate without a write, reads `query_cell_for_viewer` and asks `cell_access_edits` of its `access`
  - `cell_update` checks visibility, a `kind` inside `data`, and the per-kind `validate_data` after the lock, against the locked row and the level read under it. Wire answers and the order in which refusals win are unchanged for a caller whose level and row hold while it waits; one whose level or row changed during the wait is answered by the level and row under the lock
  
  fix: a link write checks its far end under the lock
  
  - `cell_field_set` (its `target_id`) and `cell_item_insert` (its `child_id`) read the caller's view of the far end after locking the source or parent, so a far end revoked, made private or deleted while the write waited refuses it with the same `cell_not_found` 404. The far end isn't locked: a change to it that commits between that read and the write's commit still lands after a link that answered
  - `require_link_end_viewable` (`auth/cell_action_helpers.ts`) is that check
- break: the cell rules run in SQL only; the in-memory predicates are removed ([e94c353](https://github.com/fuzdev/fuz_app/commit/e94c353))
  
  - `auth/cell_authorize.ts` is removed: `can_view_cell`, `can_edit_cell`, `can_manage_cell`, `root_reviewer` and `can_steward_cell` are gone; read a cell with the caller's level through `query_cell_for_viewer` instead (`access` is `'none'`, `'view'`, `'edit'` or `'manage'`)
  - `cell_viewer_from_auth` moves to `db/cell_access_sql.ts`, beside `CellViewer`
  - `auth/cell_relation_visibility.ts` is removed: `filter_visible_target_ids` is `query_cell_visible_ids` in `db/cell_queries.ts`, same arguments and answer
  - removed from `db/cell_queries.ts`: `query_cell_view_load_many`, `CELL_VIEW_COLUMNS` and `CellViewRow`
  - removed from `db/cell_grant_queries.ts`: `query_cell_grant_list_for_cells`
  - `require_viewable_cell` and `require_manageable_cell` return `{cell, access}` rather than the row: destructure `{cell}` where the row was used
  - every cell verb, the cell fact route and the relation reads answer as before
  
  feat: the one read of a cell, on the caller's request context, in `db/cell_queries.ts`
  
  - `query_cell_for_viewer(deps, auth, id)`: one statement reads a live cell and the caller's `CellAccess` on it, `{cell, access}`; `null` for a missing or deleted cell, `access: 'none'` for a hidden one
  - it takes a `RequestContext` (or `null`) and builds the viewer from it, so it never reads as the unrestricted viewer; a gate under a row lock runs it as its own statement after the lock, since under READ COMMITTED a statement that waited on the lock keeps its first snapshot of every other table
  - `cell_shared_with_caller_sql(c_alias, actor_id)` in `db/cell_access_sql.ts`: the `shared_with: 'me'` rule as a SQL predicate (another actor's cell a grant admits the caller to), the text `query_cell_list` embeds; the list answers the same rows
- fix: a cell grant change takes turns with a content write on the cell's row ([7ec419d](https://github.com/fuzdev/fuz_app/commit/7ec419d))
  
  - `cell_grant_revoke` and `cell_grant_create` decide who may change the cell's grants on an unlocked read, so a caller without that authority takes no lock, then share-lock the cell's row before the grant row and read manage again under the lock, so a revoke or a downgrade that answered is never followed by a content write it should have refused: a write that read its level through the grant commits first, and one that locks after reads the change. Wire answers are unchanged
  - `cell_delete` locks the cell's row after its scope lock and before a cell-backed scope's teardown, so it no longer deadlocks (`40P01`, a 503) with a content write by a role holder at that scope
  - `query_cell_lock_for_grant` (`db/cell_queries.ts`) is the `FOR SHARE` lock and `lock_cell_for_grant_change` (`auth/cell_action_helpers.ts`) the lock and level read
- feat: resolve a cell's path to its id alone ([e9b12d7](https://github.com/fuzdev/fuz_app/commit/e9b12d7))
  
  - `query_cell_id_by_path(deps, path)` in `db/cell_queries.ts`: the id of the live cell at `path`, or `null`. `cell_get` by path resolves through it before its gated read, so it no longer loads the row twice. `query_cell_get_by_path` stays
- break: the cell review schema and its read rules are deleted; a cell's level is the owner, admin, public and grant arms alone ([e44618e](https://github.com/fuzdev/fuz_app/commit/e44618e))
  
  - `full_cell_schema` (namespace `fuz_cell`) is rewritten in place: the `cell.review_state` and `cell.policy` columns and their CHECKs, `idx_cell_review_pending`, and the `cell_proposal` and `cell_review_decision` tables are gone; a database that already ran it keeps them, unread (`/ready` ignores extra columns and tables), until dropped by hand: `DROP TABLE cell_review_decision, cell_proposal; DROP INDEX idx_cell_review_pending; ALTER TABLE cell DROP COLUMN review_state, DROP COLUMN policy;` (the CHECKs go with their columns)
  - the read rules no longer consult a review marker: `can_view_cell_sql`, `cell_access_sql` and `cell_shared_with_caller_sql` answer by owner, global admin, `public` and grants alone, and an editor grant admits edits on any owned cell
  - a cell still marked `pending` or `rejected` becomes reachable by its visibility and grants alone: a `public` one is public to anonymous callers, and a grant on it admits its holder again; before upgrading, find them with `SELECT id, visibility FROM cell WHERE review_state IN ('pending', 'rejected')` and make each private, delete it, or revoke its grants
  - the steward arm is removed: `RootReviewer` is gone; a root's owner reads a contribution under it only as anyone else does
  - `db/cell_review.ts` is removed (`cell_review_admits_audience`, `cell_review_admits_editor`, `cell_review_is_stewardable`, their `_sql` forms, `cell_review_is_decidable`, `cell_review_outcome`, `CellReviewVerdictValue`, `CellReviewOutcomeValue` and the `CELL_REVIEW_*` literals)
  - `CellRow`, `CELL_COLUMNS`, `CellJson` and `CellCreateQueryInput` lose `review_state` and `policy`; `CellPolicy` and `CellReviewState` are removed; `cell_list` takes no `review_state` filter, and `CellListParams` loses `review_state` and `moderator_roles`
  - `cell_grant_create` no longer refuses a grant on an unadmitted cell: `ERROR_CELL_GRANT_UNADMITTED` (`cell_grant_unadmitted`) is removed
  - the spine keeps no scope authority: `RoleSpec.scope_authority`, `RoleRegistry.moderator_roles` and the scope-authority checks of `create_role_registry`, the offer verbs and the self-service toggle are removed; a role listing no `applicable_scope_kinds` is global-only, every other role grantable globally or at a kind it lists
  - `create_serve_cell_fact_route_spec` takes `CreateServeFactRouteSpecOptions` (`CreateServeCellFactRouteSpecOptions` and its `roles` are removed), and the route's description drops the steward arm, so a consumer's surface snapshot moves
  - `cell_proposal` and `cell_review_decision` leave `NON_DELETABLE_TABLES` and the cross-backend database diff; `expected_schema.json` drops them and the two columns
  - testing: `SPINE_MODERATOR_ROLE` is removed, and `default_spine_surface`'s roles no longer list it
- break: the cell review verbs are deleted; the contribution authorizer is `CellCreateAuthorize`, asked on creates only ([0733d96](https://github.com/fuzdev/fuz_app/commit/0733d96))
  
  - the verbs `cell_review`, `cell_review_list`, `cell_policy_set`, `cell_proposal_list`, `cell_proposal_withdraw` and `cell_proposal_review` are gone, with their specs (`cell_review_action_spec`, `cell_review_list_action_spec`, `cell_policy_set_action_spec`, `cell_proposal_*_action_spec`), their input and output schemas and `CELL_REVIEW_LIST_LIMIT_DEFAULT` / `_MAX`, and `all_cell_action_specs` no longer lists them
  - `auth/cell_proposal_actions.ts` (`create_cell_proposal_actions`), `auth/cell_proposal_schema.ts`, `auth/cell_proposal_staging.ts`, `auth/cell_steward.ts` (`cell_review_authority`, `reconfirm_review_authority`), `db/cell_proposal_queries.ts` and `db/cell_review_decision_queries.ts` are removed; `bump_cell_revision` moves to `auth/cell_action_helpers.ts`, and `CellRevision` / `CELL_REVISION_MAX` to `auth/cell_action_specs.ts`
  - `auth/cell_contribution_authorize.ts` is `auth/cell_create_authorize.ts`: `CellContributionAuthorize` is `CellCreateAuthorize`, with `authorize` alone (no `validate_policy`, no `review_outcome`), asked on `cell_create` and each cell `cell_clone` writes, never on an edit; its input `CellCreateAuthorizeInput` is `{kind, data, parent_id, parent_kind, root_id}` (no `op`, no `root_policy`), and its verdict `CellCreateVerdict` is `{allow: boolean}` — nothing is staged for review; `cell_edit_needs_review` and `resolve_cell_review_outcome` are removed
  - the deps field `authorize_contribution` is `authorize_create` on `CellActionDeps` and `AllCellActionDeps`, still required and `undefined` for none; `create_cell_field_actions` and `create_cell_item_actions` take `ActionFactoryDeps` (`CellFieldActionDeps` and `CellItemActionDeps` are removed), and `create_cell_audit_actions` takes no options
  - a content write is never staged: `cell_update`, `cell_field_set` / `_delete` and `cell_item_insert` / `_move` / `_delete` always apply, and their outputs lose `proposal` (`CellFieldSetOutput.field`, `CellItemInsertOutput.item` and `CellItemMoveOutput.item` are required again; `CellUpdateOutput` is `{cell}`)
  - `cell_create` takes no `policy`
  - `cell_audit_list` names every row's actor: it no longer masks a reviewer's `actor_id`
  - removed error reasons: `cell_review_forbidden`, `cell_review_own_contribution`, `cell_not_a_contribution`, `cell_not_pending`, `cell_review_stale`, every `cell_proposal_*` reason, and `cell_policy_root_only`, `cell_policy_unsupported` and `cell_policy_invalid` (their `ERROR_CELL_*` constants with them)
  - removed audit metadata: `CellReviewAuditMetadata`, `CellProposalReviewAuditMetadata`, `CellProposalWithdrawAuditMetadata`, `CellPolicySetAuditMetadata` and `CellStagedProposalId`, with the `cell_review`, `cell_policy_set`, `cell_proposal_review` and `cell_proposal_withdraw` entries of `cell_audit_events`; the content-write envelopes lose `proposal_id`
  - removed from `db/cell_queries.ts`: `query_cell_set_review_state`, `query_cell_set_policy` and `CellSetPolicyResult`; `query_cell_bump_revision(deps, id)` takes no options, and `query_cell_update` drops its `options` (`CellUpdateQueryOptions`, whose `bump_revision` only the proposal apply set): a content patch always moves `revision`. `require_new_refs_held_by_actor` is removed from `auth/cell_ref_admission.ts`
  - the cross-backend suites `cell_review`, `cell_proposal` and `cell_moderator` are removed from `SUITE_NAMES` (`describe_cell_review_cross_tests`, `describe_cell_proposal_cross_tests`, `describe_cell_moderator_cross_tests`); `cell_gated_create` holds the new test authorizer: `TEST_SPACE_POLICY` and `ContributionRule` are removed, and `GATED_EDGES` names the parent → child kinds it gates
- feat: `describe_spine_cross_suites` runs `cell_rules`, the verb-level cell rules over the public verbs, on every backend mounting the cell verbs ([084f109](https://github.com/fuzdev/fuz_app/commit/084f109))
  
  - `describe_cell_rules_cross_tests` (`testing/cross_backend/cell_rules.ts`), registered as `cell_rules` in `SUITE_NAMES`, so a consumer's one call inherits it: no listing form returns a deleted cell (`cell_list` general and by `ids`, `shared_with: 'me'`, `cell_field_list` and `cell_item_list` both ways, `cell_get`) to its owner, a grantee or an admin; `shared_with: 'me'` leaves out a cell its role holder owns and granted its own role; a cell whose owner `account_purge` removed is edited by a global admin alone, its `editor` grantee refused the 404 `cell_not_found`
  - a grantee revokes its own grant and no other grantee's on the same cell (404 `cell_grant_not_found`), its own revoke answering `still_admitted` by view alone
  - a root's owner reads another account's private contribution under its public root as the 404 `cell_not_found` until a grant admits it: a backend whose create authorizer refuses a non-admin's `note` root or a `note` under it fails it
  - gated on `cell_relations` (the deleted-cell case also `cell_crud`, the system-cell case also `account_lifecycle`); a backend declaring those skips already covers it
  - the editor-visibility case of `cell_relations` now pins the refusal's 403 and that the cell kept its visibility
  - the owner-guard case seeds the `cell_grant_role` holder with `suite_roles.cell_grant`, so a consumer's role there must be one its holder may grant on a cell it owns, with no grant authorizer refusing it
  - the system-cell case purges a fresh account over the keeper's daemon token: a backend whose purge refuses an account that owns cells, or that has granted, fails it
- fix: every `cell_update` patch reads the caller's level under the row lock ([ddc54d4](https://github.com/fuzdev/fuz_app/commit/ddc54d4))
  
  - a patch with no `data` or `path` now locks the cell and reads the level again, as a content write did, so an editor whose grant was revoked while the patch waited on the lock is refused (the `cell_not_found` 404) rather than written and answered the cell; the visibility check reads that level too
  - `lock_editable_cell` (`auth/cell_action_helpers.ts`) is that lock and read
- feat: tag a test database factory's suites with vitest tags ([569a55a](https://github.com/fuzdev/fuz_app/commit/569a55a))
  
  - `DbFactory` takes an optional `tags` (vitest's `TestOptions['tags']`), and `create_describe_db` and `describe_sse_route_tests` pass it as each of the factory's describe blocks' options, so every test built on the factory carries the tags and a run can select or drop one driver's suites with `--tags-filter`
  - a factory without `tags` builds the same suites as before; a tag must be declared in the vitest config's `test.tags`, since under `strictTags` (vitest's default) an undeclared one fails the test file at collection
- break: the id seeding runner holds each `view`, `edit` and `manage` id field at its level boundary, and compares headers ([6cdad7c](https://github.com/fuzdev/fuz_app/commit/6cdad7c))
  
  - every comparison with a nil id now includes the response headers by value, less the differential's `VOLATILE_HEADER_NAMES`, and every `Set-Cookie` line (`IdSeededAnswer`, `to_id_seeded_answer`), so a header that tells a real row from a missing one fails as a body would; a consumer middleware that sets a per-request header (a request id, a timing header) now fails every masked method's comparison, so drop the header in test builds or keep its value the same for every request
  - a `view`, `edit` or `manage` field is called by a caller exactly one level below its kind on the other world's row — a stranger, a `viewer` grant, an `editor` grant — which must answer as the nil id, then by a caller at the level — a `viewer` grant, an `editor` grant, or at `manage` the owner calling on its own row (the control call) — which must not; a viewer that can edit, or an editor that can manage, now fails where a stranger's refusal passed
  - `IdSeeder` gains `levels` (field path → `IdLevelRaise`, how to give the caller a level on the other world's row), `unleveled` (field path → why a field has none) and `level_deviations` (field path → `IdLevelDeviation`, `{side: 'below', refusal, reason}` or `{side: 'at', reason}`, checked both ways: an unlisted deviation fails, and so does a listed one that stops deviating or that no call reached; an `at` deviation on a `manage` field is refused, since the call at the level is then the owner's own control)
  - a `below` deviation names its `refusal`, the error code its below call must be refused with: that call must answer a 4xx whose `data.reason` is the code (`to_id_answer_refusal`), so an admission no longer passes as a deviation merely by answering unlike nil; the coverage check refuses a `below` deviation without a `refusal` (`below deviation without a refusal:`) and a `refusal` on an `at` one (`refusal on an at deviation:`), and a `side` that is neither (`level deviation with an unknown side:`)
  - before any raise or other call, every leveled field is called as a stranger, A's owner holding nothing on B's row, whose foreign call must answer as its nil, as an unleveled field's does; an `edit` or `manage` field's below caller holds a grant, and raises accumulate in path order, so a later `view` field's below caller may too — an outsider was otherwise never reliably called
  - the coverage check now requires a `levels` entry or an `unleveled` reason for every `view`, `edit` or `manage` field a seeder covers, so a consumer's own seeders over such fields fail `check_id_seeding_coverage` with a `no level boundary:` line per field until they give one; `cell_grant_level(row, {also_view?})` is the raise for a field naming a cell
  - the spine's seeders (`SPINE_ID_SEEDERS`), which every `describe_spine_cross_suites` call inherits, level every cell field and list no deviations
  - `ID_LEVEL_BOUNDARIES` / `to_id_level_boundary` (`IdLevelBoundary`: `below` an `IdLevel` or `'stranger'`, `at` an `IdLevel` or `'owner'`), `check_id_level_deviations` (`IdLevelObservation`: `below_deviates`, `below_status`, `below_refusal`, `at_deviates`), `to_id_answer_refusal` and `to_control_nils` are exported for a runner of one's own
  - the call at the level fails when it answers as the nil or is refused with any 4xx, so a handler asking more than the field declares fails even when its refusal differs from the nil's (`id_at_call_deviates`); a field whose call at the level deviates (an `at` deviation) is still held to the owner's control call, so its world must plant what its params name
  - the per-method test is renamed `<method>: an id out of the caller's reach answers as nil, one in reach does not`
- feat: prepare a fixed statement once per pg connection ([dfebacc](https://github.com/fuzdev/fuz_app/commit/dfebacc))
  
  - `prepared_sql(text)` and `PreparedSql` in `db/db.ts`: a fixed SQL text, built once as a module constant and named by a hash of its text, that `Db.query` and `Db.query_one` take beside a plain string
  - the pg adapter runs one as a named statement, so each pooled connection parses and plans it once; PGlite and pglet run its text
  - `DbDeps.query_prepared`, the optional hook the pg adapter supplies; `DbCheckoutPool.query_with_checkout_timeout` takes a `PreparedSql` too
  - `query_cell_for_viewer` and `query_cell_access_for_viewer`, the cell gates' one read, run prepared
  - `Db.query`'s `text` parameter widens to `string | PreparedSql`, so a spy or wrapper typed `(text: string)` over it needs widening

### Patch Changes

- fix: error and validation text in the UI components takes `negative_60` instead of `color_c_50`, which was under AA contrast (3.4 to 4.3:1) on the page in light themes and pinned errors to red where a theme moves the negative intent off it ([e3a579b](https://github.com/fuzdev/fuz_app/commit/e3a579b))

## 0.207.0

### Minor Changes

- break: `cell_delete` needs manage, a global admin or the cell's owner, instead of edit, so an `editor` grant edits a cell but can no longer delete it ([0547801](https://github.com/fuzdev/fuz_app/commit/0547801))
  
  - a delete can't be undone, ends the owner's access and every grant's, skips review, and on a scope's cell tears the scope down, revoking every role grant there; none of that is an editor's to decide
  - an editor's delete answers the masking 404 `cell_not_found`, as a stranger's does, and the cell stays live
  - `CellDeleteInput.cell_id` declares `id_access` `manage`, so the action manifest changes; the Rust spine's `cell_delete` makes the same check and declares the same kind
  - `cell_get`'s `can_edit` no longer implies a delete: a UI offering one should read `can_grant`, which is the manage tier
- break: the secure read refuses a file owned by anyone but the reader's effective uid or root, so another user who can write in a secret's directory can't plant a bootstrap token of their own ([9194113](https://github.com/fuzdev/fuz_app/commit/9194113))
  
  - `load_secure_file_node` checks the owner from the same descriptor `fstat` as its other checks, skipped on Windows as the mode check is; the new `assert_secure_owner` names the fix (`chown`)
  - a server running as root now refuses a token owned by another user, such as one a non-root `dev:setup` wrote; chown it to root or run the server as its owner
  - `MockRuntime` has `mock_fs_owners`, a file with no entry owned by `MOCK_READER_UID`, which the mock's secure read checks
  - the Rust spine's `load_secure_file` makes the same check, before the mode, as this one does
- feat: `setup_bootstrap_token` makes each missing directory of the state directory at `0700` from the start, with one `mkdir`, in place of a temp directory set to `0700` and renamed, so no other user can write in it at any point ([b04679a](https://github.com/fuzdev/fuz_app/commit/b04679a))
  
  - `DirWrite.mkdir` takes a `mode`, the permission bits of each directory it makes, as gro's `FsDir.mkdir` does from 0.246.0. A gro handle from an older gro ignores the mode, so pass one from 0.246.0 or later
  - `create_mock_dir`'s `mkdir` records the mode of each directory it makes in `mock_modes`

## 0.206.0

### Minor Changes

- break: the dev setup helpers and `update_env_variable` take directory handles in place of a `RuntimeDeps`, so each reaches only the directories its task opened, and a gro task can hand them gro's own ([c156a45](https://github.com/fuzdev/fuz_app/commit/c156a45))
  
  - breaking: `read_env_var` is `read_env_vars(dir, env_path, names)`, which reads the file once and returns only the names asked for that the file assigns
  - breaking: `setup_env_file` and `update_env_variable` take a directory handle first, like gro's `fs.project`, and their paths are relative to it. An env file that's a symlink out of that directory is refused
  - breaking: `setup_bootstrap_token` and `reset_bootstrap_token` take the state directory as a `DirPath`, like gro's `fs_paths.open_path` returns, in place of `(deps, app_name, {state_dir})`. They no longer read `HOME`, so a task names `~/.{app_name}` itself
  - breaking: `reset_database` takes the required `remove_pglite_data_dir` in its deps (`ResetDatabaseDeps`), a function the root writes over a guarded remover like gro's `fs_paths.remove_path`, or `null` for an app with no PGlite directory, in place of the `pglite_data_dir` option
  - breaking: `SetupEnvResult.path` is relative to the handle, `update_env_variable` requires `remove`, and there is no longer a skip for an unset `HOME` returning an empty `token_path`
  - add `DirRead`, `DirWrite`, `DirRemove`, `DirPath`, and `write_dir_file_atomic` in `runtime/dir.ts`, and the in-memory `create_mock_dir` in `runtime/mock_dir.ts`

## 0.205.0

### Minor Changes

- break: `cell_clone` is bounded, refusing a clone past the bound with `400 cell_clone_too_large` (`ERROR_CELL_CLONE_TOO_LARGE`); one call could write far more than its rate limit meant to allow, and cloning a clone with a patch grew a cell without limit ([b2e31cc](https://github.com/fuzdev/fuz_app/commit/b2e31cc))
  
  - breaking: a source with more than `CELL_RELATIONS_BUNDLE_LIMIT` fields, or more than that many items, is refused, shallow or deep. Only those the caller may view count
  - breaking: a clone that would write more than `CELL_CLONE_DATA_BYTES_MAX` (1 MiB) of `data` is refused, counting the patched root and, in a deep clone, each item's child
  - an app that words cell error reasons adds this one
  - the `cell_relations` parity suite has a case for the byte bound, so a backend that runs the suite needs the bound to pass
- break: a route or action spec whose `auth.roles` or `auth.credential_types` is an empty list is refused at registration; it used to check nothing while reading as a gate. Omit the field for an ungated spec ([edbde26](https://github.com/fuzdev/fuz_app/commit/edbde26))

## 0.204.0

### Minor Changes

- break: `AuthState`'s state is read-only from outside, so the send order `recheck_session` rests on can't be broken by an assignment ([835a4ba](https://github.com/fuzdev/fuz_app/commit/835a4ba))
  
  - breaking: `verifying`, `verified`, `verify_error`, `account`, `actor`, `role_grants`, `needs_bootstrap`, and `session_checked` are getters over private state, with the same reactivity, and `account`, `actor`, `role_grants`, and `active_role_grants` are typed `Readonly` (`Readonly<SessionAccount>`, `Readonly<ActorSummaryJson>`, `ReadonlyArray<Readonly<RoleGrantSummaryJson>>`) — read-only at the type level, not frozen at runtime. The methods (`check_session`, `recheck_session`, `login`, `bootstrap`, `signup`, `logout`, `clear_verify_error`) are their only writers, for a subclass too. Code that assigned one, or wrote through one, calls the method that writes it, and a function taking the grant list takes a `ReadonlyArray`; a test seeds the state through a mocked status answer to `check_session` (a 200 body to sign in with grants, a 401 with `bootstrap_available` for `needs_bootstrap`), and through a refused `login` for `verify_error`
  - `clear_verify_error()` clears `verify_error`, what `LoginForm`, `BootstrapForm`, and `SignupForm` call on input in place of assigning it; a consumer's own auth form does the same
- break: `generate_daemon_token` moves from `auth/daemon_token.ts` to `testing/daemon_token_file.ts`, beside the rest of the test-only daemon-token producer; import it from `@fuzdev/fuz_app/testing/daemon_token_file.ts` ([190e52d](https://github.com/fuzdev/fuz_app/commit/190e52d))
- break: remove the unused `TerminalDeps` and two error constants nothing returns ([d778b93](https://github.com/fuzdev/fuz_app/commit/d778b93))
  
  - breaking: `TerminalDeps` (`stdout_write`, `stdin_read`) is removed from `runtime/deps.ts` and from `RuntimeDeps`, with its Node implementation and the mock's `stdout_writes`, `stdin_buffer`, and `set_mock_stdin`. A consumer that needs terminal I/O takes it as its own deps
  - breaking: `ERROR_KEEPER_ACCOUNT_NOT_FOUND` and `ERROR_INVALID_EVENT_TYPE` are removed from `http/error_schemas.ts`; no route or action answered with either
- break: `AuthState.recheck_session(signal?)` replaces `probe_session`, applying a definitive answer in the request that reads it, so a tab no longer runs as the old account for the round-trip of a second `check_session` ([2c86ed1](https://github.com/fuzdev/fuz_app/commit/2c86ed1))
  
  - breaking: `AuthState.probe_session(expected_account_id?, signal?)` is removed. `recheck_session(signal?)` reads `ACCOUNT_STATUS_PATH` once as the tab's own account and answers a `SessionRecheck`: `invalid` (a 401) signs the tab out as `check_session` does — `verified` false, the identity cleared, `needs_bootstrap` from the body; `changed` (another account's live session) sets `account`, `actor`, and `role_grants` to it in one step, `verified` staying true; `valid` refreshes the account, its actor, and its role grants, and `unknown` changes nothing (any other status, a failed or aborted request, a body naming no account). With no account signed in it answers `unknown` without a request. An answer overtaken by a read sent after it, or by a logout, login, bootstrap, or signup, applies nothing: `valid` when the newest write was a read that re-verified the same account, else `unknown` — so a recheck overtaken by a login whose own check hasn't landed reads `unknown`. `check_session` drops an answer overtaken by a newer read, a login, bootstrap, or signup, or a logout, and a 200 whose body isn't a JSON object now settles unverified
  - breaking: a successful `login`, `bootstrap`, or `signup` clears `account`, `actor`, and `role_grants` until its own check lands, so the tab never shows the previous identity's account or grants against the new cookie — the gap a sign-in from signed out already had, now also when signing in over another identity
  - breaking: `SessionProbe` is renamed `SessionRecheck`
  - breaking: `create_session_recheck`'s `probe` option is `recheck`, typically `(signal) => auth.recheck_session(signal)`, and `on_invalid` is removed: an `invalid` or `changed` answer has already moved the state when the recheck resolves. `on_valid` and `timeout_ms` stay; a recheck past `timeout_ms` is aborted, so its answer landing late applies nothing
  - migration: drop the `probe_session(id, signal)` call and its follow-up `check_session()` for `recheck_session(signal)`, which applies the answer itself, then read `verified` and `account` for whoever it left signed in — after every answer, since one discarded because a newer read, a login, bootstrap, or signup, or a logout overtook it reads `unknown` (the state now names someone else or no one) or `valid` (a newer read re-verified the same account). A `create_session_recheck` caller renames `probe` to `recheck` and drops `on_invalid`, following the state instead; `SessionProbe` becomes `SessionRecheck`

### Patch Changes

- fix: the `actor_lookup` action's surface `description` says what it labels, without a planning note ([a40fcc1](https://github.com/fuzdev/fuz_app/commit/a40fcc1))
- test: the cell relations parity suite's visibility cases drop an internal tracking id from their names; a consumer listing them (a skip list, an expected-skip declaration) updates to the new names: ([91d0549](https://github.com/fuzdev/fuz_app/commit/91d0549))
  
  - `relation reads filter non-viewable targets: anon sees only public children`
  - `relation reads filter non-viewable targets: viewer-grant sees only independently-viewable children`
  - `clone: shallow drops edges to non-viewable children (no count leak)`
  - `clone: deep silently skips non-viewable children (no count leak)`
- test: the fact-serving suite holds a masked 404 to no content type as well as no body, so a backend answering one with `Content-Type` fails it ([3b1f1be](https://github.com/fuzdev/fuz_app/commit/3b1f1be))
- fix: `compile_action_registry` refuses an action spec pairing identity-optional auth (`account: 'optional', actor: 'optional'`) with `side_effects: true`, which let an anonymous caller reach the write; require the account, or resolve no actor (`actor: 'none'`) for a deliberate anonymous write ([6e2699d](https://github.com/fuzdev/fuz_app/commit/6e2699d))
- fix: `apply_route_specs` refuses a non-`GET` route with identity-optional auth (`account: 'optional', actor: 'optional'`), which let an anonymous caller reach the write; require the account, or resolve no actor (`actor: 'none'`) for a deliberate anonymous write ([388e1c0](https://github.com/fuzdev/fuz_app/commit/388e1c0))
- test: `default_in_process_suite_options` seeds a keeper-only account by default, so the admin suite's keeper ≠ admin probe runs in-process instead of skipping ([8026d61](https://github.com/fuzdev/fuz_app/commit/8026d61))
  
  - `NON_ADMIN_KEEPER_ACCOUNT` (`testing/cross_backend/setup.ts`) is the `ExtraAccountSpec` the probe reads; it joins the consumer's `extra_accounts`, and an entry with its username (`non_admin_keeper`) replaces it — that entry must hold `ROLE_KEEPER` without `ROLE_ADMIN`, or `default_in_process_suite_options` throws
  - every in-process suite's database now holds one more account, `non_admin_keeper`, so a consumer's own test that counts accounts or lists usernames over the bundle's `setup_test` sees it
- fix: `PresenceClient` sizes each watch and hold batch to the room left under the connection's bound, so a page wanting more sets than the bound watches and holds the earliest-made ones up to it, and the rest are denied with the limit's refusal (`presence_watch_limit`, `presence_hold_limit` in `watch_error` and `hold_error`) without a request; before, the batch past the bound was refused whole, leaving only the sets sent ahead of it ([c6a0d42](https://github.com/fuzdev/fuz_app/commit/c6a0d42))
  
  - `PresenceClientOptions.max_watches_per_connection` and `max_holds_per_connection` tell the client the server's bounds, `DEFAULT_PRESENCE_MAX_WATCHES_PER_CONNECTION` and `DEFAULT_PRESENCE_MAX_HOLDS_PER_CONNECTION` by default; a consumer whose server sets other bounds passes them
  - the `presence_ws` cross suite holds a `PresenceClient` wanting more sets than the bounds to no refused batch on either spine
- fix: `role_grant_revoke` of a tombstoned admin's global `admin` grant reads whether the revokee is an active admin under its account row, so a revoke across the account's undelete can no longer remove the last admin; the guard's count runs first and again under the row; a revoke racing an undelete and another guard can deadlock, one side answering 503 ([f59d12b](https://github.com/fuzdev/fuz_app/commit/f59d12b))
- fix: a `require_single_link` refusal names the link count it read (`secure file link count is 0: …`), not "0 hard links" for an entry unlinked between the open and the stat ([e9e0b11](https://github.com/fuzdev/fuz_app/commit/e9e0b11))
- test: one `Set-Cookie` reader for the testing helpers, read as RFC 6265 §5.2 has a user agent read it ([edfc2ac](https://github.com/fuzdev/fuz_app/commit/edfc2ac))
  
  - `testing/set_cookie.ts`: `parse_set_cookie_line`, `set_cookie_attribute`, and `set_cookie_max_age` (the last valid `Max-Age`). The fetch transport's jar, `find_session_cookie_mints`, the cookie-attribute suite, and the request-target conformance's session-clear check read through it, so a line with two `Max-Age`s, a spaced `Max-Age = 5`, or a non-integer `Max-Age=1e3` is read as RFC 6265 applies it: the jar keeps `Max-Age=0; Max-Age=60`, the refusal floor counts `name=; Max-Age=0; Max-Age=5` as a mint and no longer counts `name=; Max-Age=5; Max-Age=0`, the login cookie's `Max-Age` must be digits, and a session clear is one whose last valid `Max-Age` is 0
- test: the SSE suite's audit data-frame case reads until the `session_revoke_all` frame naming its own target, skipping any other frame, so an unrelated earlier row can neither fail it nor stand in for its row, and checks the stream stays open after it ([698a318](https://github.com/fuzdev/fuz_app/commit/698a318))
- fix: `SurfaceExplorer`'s event params column lists only an object schema's properties, never a schema's own keywords ([b091c45](https://github.com/fuzdev/fuz_app/commit/b091c45))
  
  - `surface_event_param_names` (`http/surface_query.ts`) reads an event's top-level param names, `[]` when its params schema isn't an object with `properties`; the column shows none for those
- fix: the test doubles match what they stand in for, and `FrontendWebsocketClient.disconnect` refuses a close code with a `RangeError` ([3bf8217](https://github.com/fuzdev/fuz_app/commit/3bf8217))
  
  - the mock runtime's recursive `remove` clears every entry under the path — file modes and link counts as well as files, bytes, and directories
  - `MockWebSocket.close` converts its code as a browser does (WebIDL's `[Clamp] unsigned short`: `NaN` is 0, clamped to 0–65535, rounded ties-to-even), records the converted code, and refuses it when that is neither 1000 nor in 3000–4999
  - `FrontendWebsocketClient.disconnect` throws a `RangeError`, still an `Error`, for a close code other than 1000 or an integer in 3000–4999
- test: `WS_CROSS_PROCESS_TIMEOUT_MS` (`testing/transports/ws_client.ts`, 5000ms) bounds the cross-process suites' WebSocket waits: every socket they open through `create_ws_transport` or `create_admitted_ws_transport` takes it as its default in place of the in-process 1000ms one, and their bare 5000ms wait literals are it, so a wait on a spawned backend no longer fails a correct backend on a loaded machine. Waits that must outlast a server deadline keep their own longer bound ([97110fc](https://github.com/fuzdev/fuz_app/commit/97110fc))

## 0.203.0

### Minor Changes

- feat: the glue every consumer repeats moves into fuz_app — the session probe and recheck, handler maps on the RPC client, the frontend specs check, the surface id-access census, and spine-suite skips derived from what the consumer already passed ([4e418bf](https://github.com/fuzdev/fuz_app/commit/4e418bf))
  
  - fix: `AuthState.check_session` clears `account`, `actor`, and `role_grants` when it settles unverified (a 401, another status, a failed request), as `logout` does; it left the previous identity in place, so a later `login`, which sets `verified` before its own check lands, read the previous account's grants as its own. A consumer's `check_session` override that clears them itself can drop the clear
  - `AuthState.session_checked`, true once a `check_session` has settled, whatever its outcome; a consumer override that adds it drops it
  - `AuthState.probe_session(expected_account_id?, signal?)` answers a `SessionProbe` (`valid`, `changed`, `invalid`, `unknown`) and changes nothing: only a 401 is `invalid`, so a server restart signs no one out, and a live session of another account than the one asked about is `changed`. `ACCOUNT_STATUS_PATH` names the route
  - `create_session_recheck({probe, on_invalid, on_valid?, timeout_ms?})`: a coalescing recheck — calls in flight share one probe, bounded by `timeout_ms` (`SESSION_RECHECK_TIMEOUT_MS`, so a hung request can't hold every later recheck), `invalid` and `changed` run `on_invalid`, `valid` runs `on_valid`, `unknown` nothing
  - `create_frontend_rpc_client` takes `action_handlers`, a handler map by method then phase (the generated `FrontendActionHandlers`), read at each dispatch through `lookup_frontend_action_handler`; it is exclusive with `lookup_action_handler`. `merge_frontend_action_handlers(...maps)` folds several maps into one for the notification-style phases, every handler of a method and phase running in order even when one before it throws, the first failure surfacing; two handlers at a phase whose result the dispatcher reads (`receive_request`, `receive_response`, `execute`) throw at merge, since their results can't be combined. Its maps are held to `ActionHandlerMap`, which a generated `FrontendActionHandlers` satisfies. A consumer's `lookup_action_handler: (method, phase) => handlers[method]?.[phase]` and its cast become `action_handlers: handlers`
  - `create_account_sessions_rpc_adapter(api)` builds the `AccountSessionsRpc` from the typed throwing client: `account_sessions_rpc_context.set(() => create_account_sessions_rpc_adapter(api))`
  - `assert_frontend_specs_registered(handle, specs, {ws_only_methods?, label?})` (`testing/cross_backend/action_manifest_parity.ts`) holds a frontend's request specs to its backend's `_testing_action_manifest`, the room and presence verbs `transport: 'ws'` by default (`SPINE_WS_ONLY_METHODS`, `build_frontend_action_manifest` in `action_manifest.ts`); a consumer's hand-written `action_manifest.cross.test.ts` body becomes one call
  - `RUST_STANDARD_TESTING_BACKDOOR_METHODS` (`spine_surface_constants.ts`): the backdoors a Rust test binary on `fuz_testing`'s kit mounts, the twin of `fuz_testing::TESTING_STANDARD_BACKDOOR_METHODS`; a Rust consumer's `testing_backdoors` spreads it and adds its own
  - `assert_rpc_surface_id_access_census({rpc_endpoints, session_cookie_name, live_rpc_endpoints?, extra_specs?, exemptions, overrides})` runs the id-access census over a declared surface in `gro check`, each method once (`to_rpc_surface_specs`, `testing/rpc_helpers.ts`), `extra_specs` adding the WebSocket-only verbs; a consumer's flatten-and-dedupe block becomes one call
  - `id_seed_call(fixture, context, caller, method, params)` (`id_seeding.ts`): the call a world seeder makes, answering the result or failing naming the method
  - breaking: a resolver suite whose method the mounted surface lacks skips itself, owing no declaration (`SURFACE_GATED_SPINE_SUITES`: `actor_lookup`, `actor_search`, `self_service_role_set`), and an `exclude` of it throws as redundant. A consumer deletes those `exclude` entries
  - breaking: the scoped conferral cases (`role_grant_participation`'s scoped assign and scope teardown, `role_grant_offer_notification_ws`'s scoped revoke, `actor_search`'s reach cases) skip when the conferral role applies at the global scope only — a builtin, or a role the passed `roles` holds with no applicable scope kind (`to_global_only_role_reason`, `test_scope.ts`) — and `sse_round_trip`'s keep case when it is `admin`, each a skip the suite declares itself (`GatedSkip.reason`, `test_skip_gated`'s fourth argument, `test_if`'s `suite_reason`); `expected_skips` naming one fails as stale. A consumer deletes those `declare_skips` entries, and one passing `scope_kind: null` for a role its registry already holds as global-only drops the override too
- break: peer on `@fuzdev/fuz_schema` `>=0.8.0` (with `@fuzdev/fuz_util` `>=0.88.0` and `@fuzdev/fuz_css` `>=0.86.0`, the first that read it), taking up its renames (`literals`, `tagged_union`, `resolve_schema_meta`, `collect_schema_meta`, `SchemaEntriesInput`) ([24937ac](https://github.com/fuzdev/fuz_app/commit/24937ac))
  
  - breaking: a `WireIssue`'s `kind` names the renamed checks, `literals` for `one_of` and `tagged_union` for `variant`, so a client switching on the old kinds switches on the new ones
  - breaking: `action_codegen`'s generated method enums are `literals(...)`, imported from `@fuzdev/fuz_schema/schema.ts`; a consumer's next `gro gen` rewrites its generated files
  - the testing generators (`schema_generators.ts`, `adversarial_input_cases.ts`) report and switch on the new kinds
- break: the test harness and the realtime client seams — reference policies no consumer declares, a shared socket tab, typed harness refusals, presence and room RPC wrappers off Svelte, and typed notification handler maps ([feef120](https://github.com/fuzdev/fuz_app/commit/feef120))
  
  - breaking: `cell_gated_create`, `rooms`, and `presence` are reference policies (`REFERENCE_POLICY_CAPABILITIES`, `ReferencePolicyCapability`, `testing/cross_backend/capabilities.ts`): each names a test authorizer only fuz_app's reference spines mount, so no consumer declares one. They leave `MountFlag` and `FamilyDefaultCapabilities`; `make_default_ts_backend_config` and `make_default_rust_backend_config` take `capabilities: ConsumerCapabilities` (every capability but those, `testing_backdoors` from the consumer list) and set each `false` (`to_consumer_backend_capabilities`, `REFERENCE_POLICIES_OFF`); the reference presets set each `true` (`to_reference_spine_capabilities`). The cases gated on one skip with the spine's reason (`REFERENCE_POLICY_SKIP_REASONS`): `ExpectedCapabilitySkips` is keyed by `ConsumerGatingCapability`, `find_declared_skip_problems` covers a missing reference policy itself, and `assert_declared_capability_skips` (so `describe_spine_cross_suites` and `check_declared_skips`) throws on an entry naming one. A consumer deletes `cell_gated_create`, `rooms`, and `presence` from its capabilities and its `expected_capability_skips`, and types a standalone capabilities object as `ConsumerCapabilities`
  - breaking: the backdoor lists split: `CONSUMER_TESTING_BACKDOOR_METHODS` (`ConsumerTestingBackdoorMethod`) is what any test binary may mount and what `ConsumerCapabilities.testing_backdoors` takes, `REFERENCE_TESTING_BACKDOOR_METHODS` (`ReferenceTestingBackdoorMethod`) the room, presence, and gate backdoors only the reference spines mount; `TESTING_BACKDOOR_METHODS` stays every known one, the two in that order. `ROOM_TESTING_BACKDOOR_METHODS`, `PRESENCE_TESTING_BACKDOOR_METHODS`, and `TESTING_GATE_BACKDOOR_METHODS` narrow their element type to `ReferenceTestingBackdoorMethod`. A consumer filtering `TESTING_BACKDOOR_METHODS` (dropping the room backdoors, say) replaces the filter with `CONSUMER_TESTING_BACKDOOR_METHODS`
  - breaking: `WsClient.request` (`testing/transports/ws_client.ts`, both the in-process harness and `create_ws_transport`) is `request(method, params, {id?, timeout_ms?})`: the id is optional, generated when omitted, and an error frame rejects with a `ThrownJsonrpcError` carrying the frame's `code` and `data`, its message as before. `request_over_ws_client` is the one body both run. `params` is `WsClientRequestParams` (an object, an array, or `undefined`, what JSON-RPC allows), so an old-form call, whose second argument is a method name, is refused at compile time, and a string or number `params` from an untyped caller throws before anything is sent. A call `request(id, method, params, timeout_ms)` becomes `request(method, params, {id, timeout_ms})`, or drops the id
  - breaking: `create_room_rpc`, `RoomRpc`, and `is_room_notification_method` move from `actions/room_client.svelte.ts` to `actions/room_rpc.ts`, which imports no Svelte; `RoomRpcSocket` is `WsRequestSocket` and `RoomRpcResult` is `WsRpcResult`, in `actions/ws_request_rpc.ts` with the shared call, `create_ws_rpc_call`. A consumer importing them updates the paths and names
  - `create_presence_rpc(socket)` (`actions/presence_rpc.ts`, no Svelte) sends `presence_watch`, `presence_unwatch`, `presence_hold`, and `presence_release` over a `WsRequestSocket` as `create_room_rpc` sends the room verbs, each answering its parsed output or the refusal as a `WsRpcResult`, with the `connection` identity (`PresenceRpc`); `is_presence_notification_method` beside it
  - `to_room_notification_handlers(receive)` and `to_presence_notification_handlers(receive)` build a `receive` handler for every room or presence notification, keyed by `RoomNotificationMethod` and `PresenceNotificationMethod` (`ROOM_NOTIFICATION_METHODS`, `PRESENCE_NOTIFICATION_METHODS`), assignable to a consumer's generated `FrontendActionHandlers`, so a notification the spine adds reaches the client with no hand-kept list
  - `SocketTab` (`testing/cross_backend/socket_tab.ts`, no Svelte): one browser tab's socket over the harness's sockets, a `WsRequestSocket` that hands its sink each notification in the browser's frame order, with `until(done, what, wait_ms?)`, which pumps it until a condition holds — the shipped rooms suite drives `RoomClient` through it
- feat: `PresenceClient`, the frontend side of presence sets, as `RoomClient` is of rooms ([2825bf7](https://github.com/fuzdev/fuz_app/commit/2825bf7))
  
  - `PresenceClient` (`actions/presence_client.svelte.ts`) over a `PresenceRpc` (`create_presence_rpc`), one per socket and actor, with options `acting`, `log`, `set_timeout`, `clear_timeout`, `retry_delay_ms`, and `retry_delay_max_ms` (`DEFAULT_PRESENCE_RETRY_DELAY_MS`, `DEFAULT_PRESENCE_RETRY_DELAY_MAX_MS`). `set(set_id)` answers a reactive `PresenceSetState` (`members` as of `seq`, `watching`, `watching_since`, `held`, `want_watch`, `want_hold`, `watch_denied`, `hold_denied`, `watch_error`, `hold_error`, `watch_ended`, `hold_lost`, `hears`, `is_present`) whose `watch`, `unwatch`, `hold`, and `release` record what the page wants; `receive(method, params)` takes the presence notifications (`to_presence_notification_handlers`), `add_listener({watched, watch_ended, hold_lost})` the changes a consumer routes, `hears(set_id)` (read untracked, making no set), `forget(set_id)` (drops a set only when nothing is wanted of it, live, in flight, or owed), `sync_connection` and `dispose` as on `RoomClient`. One client per socket: the server keeps one watch per connection and set, whatever the actor
  - one runner per client converges every set one request at a time, in batches of at most `PRESENCE_SET_IDS_MAX`: owed unwatches and releases, then holds, then watches. A new connection watches and holds again; an answer from a connection since replaced is dropped; a transient refusal (`rate_limited`, `internal_error`, `service_unavailable`, `timeout`, `queue_overflow`) backs off, waiting at least a `rate_limited` refusal's `retry_after`; a set left out of an answer, or refused any other way (the connection's bound, a credential the verb doesn't take, invalid params), is denied until the next connection or the next call of that verb. A watch the server ended is not taken again until `watch` is called; a hold it ended stays wanted and is held again on the next connection, where the server decides, or on the next `hold`
  - each set's events wait while its watch is in flight and replay past the snapshot's `seq`; an event at or below the applied `seq`, or for a set neither watched nor being watched, is dropped
  - the `presence_ws` cross suite drives `PresenceClient` over a `SocketTab` on both spines
  - `error_data_field`, `error_data_reason`, `rate_limited_wait_ms`, and `RATE_LIMITED_RETRY_AFTER_FALLBACK_SECONDS` (`actions/ws_request_rpc.ts`): the refusal readers `RoomClient` and `PresenceClient` share
- break: the spine owns the presence publish fence — a write that commits after a removal never reaches the removed, and the presence effect helpers take batches ([2ac1ceb](https://github.com/fuzdev/fuz_app/commit/2ac1ceb))
  
  - breaking: `PresenceRegistry.publish` and `publish_to_actors` are async, answering `Promise<number>`: each waits out the set's publish fence before it fans out, and fans out in the call's own step when no fence is held. A reserved method or unserializable params reject rather than throw. The Rust `PresenceRegistry::publish` and `publish_to_actors` are `async` too, taking `params: &(impl Serialize + Sync)`. A caller always awaits a publish or queues it (`queue_presence_publish`), never `void`s it, since a refusal is now an async rejection; and publishes only after its write commits, never inside a transaction
  - `PresenceRegistry.fence(set_id)` acquires a set's publish fence, a `PresenceFence` (`{set_id, release}`, `release` idempotent), waiting out the fences ahead of it; until it is released, every publish to the set waits. The Rust `PresenceRegistry::fence(&set_id)` answers an owned `PresenceFence` that releases on drop. It is for test seams: a consumer fences through `queue_presence_evict`, which can't strand a fence. `actions/presence_registry.ts` and the Rust `presence_registry` module doc ("The publish fence") hold the rule and the lock-order argument
  - breaking: `queue_presence_evict(ctx, registry, {fence, targets, reason})` (`PresenceEviction`, `ctx` a `QueuePresenceEvictContext`: the post-commit queue and a `log`, which `ActionContext` carries and a route handler adds) is async: it acquires the fences of the sets named in `fence` (sorted and deduped, so every caller shares set-id order), then queues, in the same step, one revocation that evicts every target and then releases the fences in a `finally`; a handler throw discards it and releases the fences unevicted, and a failed commit step runs it. A removal always awaits it, never `void`s it, last in its transaction, after every database lock it takes; an unawaited call whose request's handler ended before its fences were held (its queue sealed) evicts at once, releases its fences, and logs the misuse on `ctx.log`, never throwing, since nothing awaits it to catch a rejection. One fence per set per request: a second call fencing a set the request still holds throws, since neither lock is reentrant; a released fence (a rolled-back inner transaction's) leaves the record, so a retry fences again. With no targets and no fences it queues nothing. A call `queue_presence_evict(ctx, registry, target, reason)` becomes `await queue_presence_evict(ctx, registry, {fence: [set_id], targets: [target], reason})`, or `fence: []` to evict unfenced. The Rust `queue_presence_evict(effects, registry, PresenceEviction {fence, targets, reason})` is `async` the same way and answers `Result<(), JsonrpcError>`: a repeat is refused, before anything is acquired, as an internal error (`PostCommitEffects` records the sets a request fences, cleared on release and on rollback)
  - breaking: `queue_presence_withdraw(ctx, registry, actor_id, set_ids)` takes an array of sets, one revocation over them all, queuing nothing for none; a call naming one set wraps it, `[set_id]`. The Rust `queue_presence_withdraw` takes `impl IntoIterator<Item = PresenceSetId>`
  - `queue_presence_publish(ctx, registry, set_id, audience, method, params)` queues a publish after commit, behind the fence, narrowed to `audience` (a set of actor ids) or to every watch for `null`; a refusal is logged by the flush. The Rust `queue_presence_publish(effects, registry, set_id, audience, method, params)` takes `Option<Vec<Uuid>>` and logs a refusal itself
  - `seal_post_commit_effects(post_commit_effects)` and `is_post_commit_effects_sealed(post_commit_effects)` (`http/pending_effects.ts`): a sealed queue's request's handler is over, so a fence acquired now could outlive the flush. `flush_post_commit_effects` seals before it runs anything, the HTTP pending-effects layer seals a request's queue it has nothing to flush for, and `dispatch_with_post_commit_rollback` seals when a throw leaves the queue nothing to run (never `transaction_with_post_commit_rollback`, after which the request goes on)
  - `emit_revocation(ctx, fn, on_discard?)` takes an optional discard, run in `fn`'s place when `dispatch_with_post_commit_rollback` (or `transaction_with_post_commit_rollback`) discards the revocation unrun, as a Rust revocation's captures drop with it; `queue_presence_evict` releases its fences through it
  - breaking, test harness: `create_testing_presence_actions(registry, gate)` takes the gate its fenced eviction parks on, and `_testing_presence_evict` takes an optional `fence: {set_id, gate}` (`TestingPresenceEvictFence`): it holds the set's fence parked on the gate, then evicts and releases it, so the `presence_ws` suite pins a publish waiting out a removal on both spines. The Rust `fuz_testing::create_testing_presence_action_specs(registry, gate)` is the twin. `TestingGateName` is the gate name's schema, shared with `TestingGateInput`
- break: the realtime verbs, simpler — the admit gate is session-only by default, the presence batch bound is in the schema, one testing gate, and no batch room watch ([a4d756e](https://github.com/fuzdev/fuz_app/commit/a4d756e))
  
  - breaking: the batch room watch is deleted: `watch_rooms`, `WatchRoomsDeps`, `RoomWatchAuthorize`, and `RoomWatchAuthorizeInput` (`actions/room_actions.ts`), and `RoomRegistry.reserve_watches`, `RoomRegistry.admit_watches`, and `RoomWatchAdmit` (`actions/room_registry.ts`). A watch names one room (`reserve_watch`, `admit_watch`); watching many groups in one request is presence's job, whose verbs take a batch. The Rust `fuz_actions::room::watch_rooms`, `RoomWatchAuthorize`, and `RoomWatchAuthorizeInput`, and `RoomRegistry::reserve_watches` and `admit_watches`, are deleted too
  - breaking: the verbs that admit — `room_join`, `room_watch`, `presence_watch`, and `presence_hold` — take a cookie session only by default. The exported `room_join_action_spec`, `room_watch_action_spec`, `presence_watch_action_spec`, and `presence_hold_action_spec` declare `auth.credential_types: ['session']`, so a consumer registers them as imported without restating the gate. `admit_credential_types` is optional on `create_room_actions`, `create_presence_actions`, `to_room_action_specs`, and `to_presence_action_specs`: omitted, a session only; `null` widens to any credential; a list names the types (an empty one still throws). One shared `to_admit_action_spec(spec, admit_credential_types)` and `AdmitActionSpecsOptions` (`actions/admit_action_spec.ts`) replace `to_room_admit_action_spec`, `to_presence_admit_action_spec`, `RoomActionSpecsOptions`, and `PresenceActionSpecsOptions`; `PresenceActionsOptions` is `AdmitActionSpecsOptions`. A consumer passing `admit_credential_types: ['session']` drops it; one passing `null` keeps it. The Rust `RoomSpecSetOptions::new(registry, authorizer)` and `PresenceSpecSetOptions::new(registry, authorizer)` default `admit_credentials` to `CredentialGate::SESSION_ONLY`
  - breaking, a wire change: every presence verb's `set_ids` is bounded in its input schema at `PRESENCE_SET_IDS_MAX` (the old default, 256), repeats included, so an over-cap batch is a plain schema `invalid_params` with no `data.reason`, on both spines. `ERROR_PRESENCE_SET_IDS_TOO_MANY` (`presence_set_ids_too_many`), `DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST`, `PresenceActionsOptions.max_set_ids_per_request`, and `to_bounded_presence_set_ids` are deleted (the Rust `PresenceSpecSetOptions::max_set_ids_per_request`, `DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST`, and `ERROR_PRESENCE_SET_IDS_TOO_MANY` too). A consumer with its own bound below it checks it in its own verb; a client reading the old reason reads the code
  - breaking: the room rate limiter is an option: `RoomActionsDeps.limiter` is removed, and `RoomActionsOptions.limit` (`RoomRateLimitOptions`, `DEFAULT_ROOM_RATE_LIMIT` when omitted, `null` for none) builds the `RoomRateLimiter`, as the Rust `RoomSpecSetOptions::limit` replaces `limiter: Option<Arc<RoomRateLimiter>>`, and `RoomSpecSetOptions::new` defaults `limit` to `DEFAULT_ROOM_RATE_LIMIT`. `create_room_actions`' options are optional
  - breaking: `PresenceRegistry.leave` is renamed `release`, as the verb it backs, `presence_release`, is named (the Rust `PresenceRegistry::release` too); a pending seat's, watch's, or hold's `withdraw()` is renamed `cancel()` (`PendingSeat`, `PendingWatch`, `PendingPresenceHold`, `PendingPresenceWatch`), apart from `PresenceRegistry.withdraw`, which takes back an actor's chosen holds
  - breaking: one `_testing_gate` replaces `_testing_room_gate` and `_testing_presence_gate`, and `testing_gate_action_spec` replaces `testing_room_gate_action_spec` and `testing_presence_gate_action_spec`: `testing_gate_action_spec` and `create_testing_gate_actions(gate)` (`TESTING_GATE_BACKDOOR_METHODS`), mounted once beside the room or presence backdoors over the one `TestingGate` both test authorizers park on; `create_testing_room_actions(registry)` and `create_testing_presence_actions(registry)` take no gate, and `ROOM_TESTING_BACKDOOR_METHODS` and `PRESENCE_TESTING_BACKDOOR_METHODS` no longer list a gate. `describe_spine_cross_suites` requires `TESTING_GATE_BACKDOOR_METHODS` of a backend declaring `rooms` or `presence`, and a config filtering both out filters it too. The Rust `fuz_testing::create_testing_gate_action_spec(gate)` is the twin, and `create_testing_room_action_specs` and `create_testing_presence_action_specs` take no gate
  - breaking: the Rust spine's `DEFAULT_ROOM_MAX_MEMBERS` and `DEFAULT_PRESENCE_MAX_PRESENT_PER_SET` are `NonZeroUsize` constants, so a consumer reading one as a `usize` calls `.get()`
  - `RealtimeScope::from_uuid` writes a scope in a row id's wire form, and `fuz_testing`'s pool census inherits rows for the four presence verbs

## 0.202.0

### Minor Changes

- break: the orphan fact queries take an app's typed references to facts ([7d7a2e0](https://github.com/fuzdev/fuz_app/commit/7d7a2e0))
  
  - breaking: `query_orphan_facts_list(deps, references, older_than, sample_limit)` and `query_orphan_facts_delete(deps, references, older_than)` take a `references` list of `FactReferenceColumn` (`{table, column}`) beside `cell.refs`: a fact a row of any of them names isn't an orphan, in the count, the sample, the sweep's lock, and its recheck and delete. Pass `[]` for the old behavior. Each identifier is checked with `assert_valid_sql_identifier`, and a `table` among the fact store's own (`FACT_STORE_TABLES`: `fact`, `fact_ref`, `fact_holder`, `memo`) is refused too; the call throws before any SQL when either check fails (the Rust twin returns `FactError::InvalidReferenceColumn` or `FactError::ReservedReferenceTable`). A referencing table carries a foreign key to `fact(hash)` (its insert's key-share lock is what the sweep's `FOR UPDATE SKIP LOCKED` meets; `ON DELETE RESTRICT` makes a sweep that wasn't told of the table fail rather than cascade) and an index on the column
  - `query_fact_lock_key_share` and `query_fact_holder_unheld` are documented as the lock and possession read any typed reference runs, not only cell ref admission; the Rust twin's are now public in `fuz_fact`
- break: presence sets — a set's watchers hear the set's publishes and who is present; every cross-backend config states `presence` ([8cee8d4](https://github.com/fuzdev/fuz_app/commit/8cee8d4))
  
  - breaking: the cross-backend `BackendCapabilities` gains the `presence` mount flag, which every backend config states (`false` unless the backend mounts the presence verbs, watch and hold taking a session only, over `create_test_presence_authorize(gate)` and its `test_presence_verdict`), and a backend not declaring it adds `presence` to `describe_spine_cross_suites`' `expected_capability_skips` with its reason; a backend declaring it mounts `create_testing_presence_actions(registry, gate)` (the specs `testing_presence_evict_action_spec`, `testing_presence_withdraw_action_spec`, `testing_presence_publish_action_spec`, and `testing_presence_gate_action_spec`, the evict target `TestingPresenceEvictTarget`; the Rust twin `fuz_testing::create_testing_presence_action_specs(registry, gate)`) — `_testing_presence_evict`, `_testing_presence_withdraw`, `_testing_presence_publish`, and `_testing_presence_gate`, `PRESENCE_TESTING_BACKDOOR_METHODS`, publishing as `TESTING_PRESENCE_PUBLISHED_METHOD` — which join `TESTING_BACKDOOR_METHODS`, so a config declaring that whole list without presence filters them out (`TESTING_BACKDOOR_METHODS.filter((m) => !ROOM_TESTING_BACKDOOR_METHODS.includes(m) && !PRESENCE_TESTING_BACKDOOR_METHODS.includes(m))` for a backend mounting neither). `describe_presence_ws_cross_tests` (`presence_ws` in `describe_spine_cross_suites`) holds both spines to the wire, and the spine binary's full mount carries the verbs (`create_spine_presence_registry`, `FullSpineMountOptions.presence_registry`). The test presence authorizer parks a batch naming a `gate:<name>:<rest>` set on its `TestingGate` (`create_test_presence_authorize(gate)`; the Rust `TestPresenceAuthorize { gate }`), once per distinct gate the batch names in order (`test_presence_gates`), until `_testing_presence_gate` (`{gate, op}`, the room gate's wire) releases it, then decides each set by its rest, so the suite pins an eviction, a lost hold, and a close landing while a hold is in flight; an API token socket is refused watch and hold as `credential_type_required`
  - `PresenceRegistry` (`actions/presence_registry.ts`) holds presence sets over one WS endpoint's `ConnectionRegistry`, keyed by a consumer's `PresenceSetId` (bounded as a `RoomId` is). A hold is an actor's place in a set on one connection, keyed by connection and actor, and an actor is present while it has any hold, so a person's tabs are one member; a watch is the set's audience, one per connection. An actor's first hold tells the watchers `presence_joined` (`{set_id, seq, member: {actor_id}}`) and its last hold's end `presence_left` (`{set_id, seq, actor_id}`, no reason); later holds and ends are silent, and a call ending several of an actor's holds in a set leaves once, so nothing on the wire counts holds. Each set's `seq` moves on those two alone
  - holds and watches run in batches, reserve then admit around the consumer's one read (`reserve_holds` / `admit_holds`, `reserve_watches` / `admit_watches`, `PendingPresenceHold`, `PendingPresenceWatch`, `PresenceHoldAdmit`, `PresenceWatchAdmit`, `PresenceHeld`; refusals are `PresenceError` in a `PresenceResult`, the bounds `PresenceRegistryLimits`), each all or none against its per-connection bound; an entry an eviction reached in flight answers `null`. A repeat hold on the same connection answers held and changes nothing. The cap counts actors present (`PresenceRegistryOptions`: `max_present_per_set`, `max_watches_per_connection`, `max_holds_per_connection`), and a verdict's `max_present` lowers it only for a new actor
  - departures: `leave` (the connection's own hold), `withdraw(actor_id, set_id)` (an actor's holds in one set on every connection, its watches kept, answering `PresenceWithdrawn`), `evict(target, reason)` by actor, actor in scope, actor in set, set, or scope (`PresenceEvictTarget`; a scope matches each hold by its own scope; answering `PresenceEvicted`), and a disconnect, which releases everything. Why goes only to the connection that lost something: `presence_hold_lost` (`{set_id, actor_id, reason}`, `PresenceHoldLostReason`: `removed`, `access_ended`, `closed`, or `withdrawn`) once per connection and actor whose hold the server ended, even while that actor stays present (`actor_id` says which of a connection's actors lost it, as a connection holds a set once per actor), and `presence_watch_ended` (`{set_id, reason}`, `PresenceWatchEndedReason`) to each watch an eviction ended, an `EvictReason` heard by its own name
  - `publish(set_id, method, params)` and `publish_to_actors` reach watches alone, once per connection, ordered against `evict`, so a watch an eviction ends hears nothing published after it, and throw on a method under `PRESENCE_RESERVED_METHOD_PREFIXES` (`presence_` and `room_`, so nothing published on a socket passes for a presence or room event); `snapshot`, `holds`, `unwatch`, and `clear` complete the registry
  - the verbs (`actions/presence_actions.ts`): `create_presence_actions({registry, authorize}, options)` returns `presence_watch` (answering `{snapshots}`, each a `PresenceSnapshot`), `presence_unwatch`, `presence_hold`, and `presence_release` (each answering `{set_ids}`), WS-only, each taking `set_ids`, at most `max_set_ids_per_request` (default `DEFAULT_PRESENCE_MAX_SET_IDS_PER_REQUEST`), repeats included, then each set once. A consumer's `PresenceAuthorize` decides a batch with one read for a watch or a hold (`PresenceAccess`, `PresenceAuthorizeInput`, `PresenceVerdict`); a denied set is absent from the answer, and a set the connection holds already is answered with no read. `admit_credential_types` (required; `null` for any credential, an empty list refused) names the credential types watch and hold take, and both carry the per-account rate-limit class, charged once per request. Refusals: `presence_set_ids_too_many` (`invalid_params`), `presence_watch_limit` and `presence_hold_limit` (`conflict`, the whole batch refused); `to_presence_jsonrpc_error` and `to_bounded_presence_set_ids` are exported
  - `queue_presence_evict(ctx, registry, target, reason)` and `queue_presence_withdraw(ctx, registry, actor_id, set_id)` queue an eviction or a withdrawal as a revocation, run on a commit and when the commit step fails
  - the wire (`actions/presence_action_specs.ts`): the specs, `to_presence_action_specs(options)`, `presence_notification_action_specs`, `presence_notification_actions` (for a WS endpoint's surface), `all_presence_specs` (for a frontend `ActionRegistry`), the schemas, and the bounds and reasons as constants. The Rust twins are `fuz_realtime::presence_registry` and `fuz_actions::presence`
  - the room and presence registries share internal building blocks, the `actions/hub_*.ts` modules (`hub_batch`, `hub_fanout`, `hub_flight`, `hub_flow`, `hub_key`, `hub_target`, `hub_waiter`, `hub_watchers`); every export is `@internal`, reachable through the package's wildcard exports but not API
- break: rooms are calls: one seat per actor, no publish, and a room tells who left, never why; only the connection that lost a seat or watch hears why ([d5df408](https://github.com/fuzdev/fuz_app/commit/d5df408))
  
  - breaking: `room_member_left` carries no `reason`: `{room_id, seq, member_id}`, whatever the departure (a leave, a disconnect, a move, an eviction), so a room never learns of a member's moderation or the room it moved to. `RoomLeftReason` is deleted, and `RoomListener.member_left` takes the member id alone (the Rust `RoomLeftReason` too)
  - breaking: `RoomScope` is renamed `RealtimeScope` and `RoomEvictReason` is renamed `EvictReason`, as the types are not specific to rooms (the Rust `fuz_realtime` types too); they move, with `MAX_POISONED_SCOPES`, to `actions/realtime_scope.ts` (from `room_registry.ts` and `room_action_specs.ts`)
  - breaking: `EvictReason`, what `RoomRegistry.evict` and `queue_room_evict` take, is `removed`, `access_ended`, or `closed` (`RoomEvictReason` was `evicted`, `access_ended`, or `room_closed`; the Rust `EvictReason::Removed` and `EvictReason::Closed`, from `Evicted` and `RoomClosed`). Only the connection that lost something hears it: `room_seat_lost`'s `RoomSeatLostReason` is `moved` (with `moved_to`), `removed`, `access_ended`, or `room_closed`, and `room_watch_ended` carries its own `RoomWatchEndedReason`, `removed`, `access_ended`, or `room_closed`. On both, `evicted` is now `removed`: a client switching on `evicted` (a `RoomSeatLostReason`, so in `RoomUnseatedReason` and `RoomState.ended`, and in `RoomState.watch_ended`, now a `RoomWatchEndedReason`) switches on `removed`. A presence set's holds and watches hear `closed` as `closed`
  - breaking: rooms are exclusive-only, for calls: `RoomRegistryOptions.exclusive` and `RoomRegistryLimits.exclusive` are removed (the Rust `RoomRegistryOptions::exclusive` too), and every registry holds one seat per actor across its rooms, the newest admitted join taking it over (`room_seat_lost` with `moved`), with the rejoin guard always on. A registry built with the old default, `false`, that seated an actor in several rooms or on several sockets at once now moves its seat instead; who is present across tabs is `PresenceRegistry`'s job
  - breaking: rooms have no publish: `RoomRegistry.publish`, `RoomRegistry.publish_to_actors`, and `ROOM_RESERVED_METHOD_PREFIX` are removed (the Rust `RoomRegistry::publish`, `RoomRegistry::publish_to_actors`, `RoomPublishError`, and `ROOM_RESERVED_METHOD_PREFIX` too). A consumer's own notifications to a group go through `PresenceRegistry.publish` and `publish_to_actors`, and a seat the actor chose (appearing online) is a presence hold, ended by `PresenceRegistry.withdraw`
  - breaking: `RoomError`'s `evicted` is renamed `revoked`, as is the Rust `RoomError::Evicted`, now `RoomError::Revoked`: the join or watch can't be admitted, because an eviction or a `clear` reached it in flight or its ticket was already spent or withdrawn. It still answers `room_not_found` on the wire
  - breaking: `RoomState.error` is split by kind: `join_error` holds the last refusal of the seat (a join's, a rejoin's, or a state set's while seated), `null` once a join or state set succeeds and cleared by the next `join` call that wants a seat; `watch_error` holds the last refusal of a watch, `null` once a watch succeeds and cleared by the next `watch`. Neither kind's answer touches the other's field, so a watch that succeeds keeps a join's refusal, and a join's refusal is never worded as the watch's
  - breaking: `RoomListener.seated` hears a second argument, `RoomSeatedDetail` (`{rejoined}`): `true` when the seat takes back one its listeners heard end as `disconnected`, `false` for a fresh join; a custom `RtcMeshRoom` passes it when it calls `seated`
  - breaking: `RoomClient.receive` returns nothing; to tell whether a method is the client's, call `is_room_notification_method`
  - breaking: `to_room_admit_action_spec`, `to_room_action_specs`, and `create_room_actions` throw on an empty `admit_credential_types`, which read as any credential; pass `null` for any credential
  - breaking: `_testing_room_evict` takes `reason` `removed`, `access_ended`, or `closed` (an `EvictReason`), as `_testing_presence_evict` does, on both twins
  - breaking: the room backdoors are built together: `create_testing_room_actions(registry, gate)` returns the actions of `ROOM_TESTING_BACKDOOR_METHODS`, `_testing_room_evict` (`testing_room_evict_action_spec`) and `_testing_room_gate` (`testing_room_gate_action_spec`), replacing `create_testing_room_evict_action`. The Rust twin is `fuz_testing::create_testing_room_action_specs(registry, gate)`, replacing `create_testing_room_evict_action_spec` and `create_testing_room_publish_action_spec`. A backend declaring `rooms` mounts and declares both, the gate over the one its test room authorizer parks on, or `describe_spine_cross_suites` throws naming `_testing_room_gate`
  - breaking: the room publish backdoor is removed: `_testing_room_publish`, `testing_room_publish_action_spec`, `create_testing_room_publish_action`, and `TESTING_ROOM_PUBLISHED_METHOD` (the Rust `fuz_testing::TESTING_ROOM_PUBLISHED_METHOD` too) leave `ROOM_TESTING_BACKDOOR_METHODS` and `TESTING_BACKDOOR_METHODS`; the presence suite pins publish through `_testing_presence_publish`
  - breaking: the test room authorizer is built over a gate: `test_room_authorize` is replaced by `create_test_room_authorize(gate)` (the Rust `TestRoomAuthorize` gains a `gate` field), and a room id `gate:<name>:<rest>` (a name non-empty, without `:`) parks it until `_testing_room_gate` releases the gate, then decides `<rest>` by the other rules (`gate:g1:pair:x` is a pair room); a `gate:` id with no `:` after its name, or a rest gated again, is denied without parking. `_testing_room_gate` takes `{gate, op}`: `wait` answers `{parked}` once a join or watch is parked on the gate, refusing `timeout` with `testing_gate_wait_timeout` past `TESTING_GATE_WAIT_TIMEOUT_MS` (10s), and `release` frees every one parked then, answering `{released}`. The gate is `TestingGate` (`testing/cross_backend/testing_gate.ts`, with `split_testing_gate_key`; the Rust `fuz_testing::TestingGate`), one per registry, shared by the authorizer and the backdoor and released by `_testing_reset`; a Rust request parked when its socket closes stops counting as parked, a TS one stays parked until released. `TestingGateInput`, `TestingGateOutput`, and `TestingGateOp` are the backdoor's schemas
  - breaking: the reference spines (the TS spine binary's full mount and the Rust `testing_spine_stub`) admit `room_join` and `room_watch` on a session only (`admit_credential_types: ['session']`; the stub's `CredentialGate::Only(&[Session])`), so an API token socket is refused them as `forbidden` with `credential_type_required`, as the rooms suite pins; `room_leave` and `room_unwatch` still answer it. A consumer test binary declaring `rooms` mounts the verbs the same way, or the rooms suite's token case fails
  - the rooms suite pins work in flight through the gate on both spines: an eviction reaching a parked join, a leave superseding one, the newest admitted join winning, and a socket closing mid-join; and drives `RoomClient` over a real socket (`create_room_rpc` over the harness client): a rejoin after a disconnect, a rejoin refused as moved, and a parked join admitted after a newer one standing
  - `RoomListener.rejoin_refused(error)` hears a seat given up after a refused rejoin: the server refused to take back a seat lost to a disconnect (a `rate_limited` refusal once its retries are spent), or ended the rejoined seat before its answer reached a connection that has since closed (worded as the refusal a rejoin of it meets: `room_seat_moved` or `room_not_found`), so `RoomClient` stops wanting it; `RoomState.join_error` holds the refusal, and a `room_seat_moved` refusal also sets `RoomState.ended` to `moved`. It follows `unseated` with `disconnected`; a fresh join's refusal is its `join` answer alone
  - fix: `RoomClient` ends a seat whose `room_seat_lost` arrives before the `room_join` answer that took it, and a watch whose `room_watch_ended` arrives before its `room_watch` answer, as that answer lands, and never takes either back on the next connection when the answer lands after its own closed
  - fix: a seat taken back by a rejoin, including one its old socket still held, can be named again only until another join seats its actor, so a rejoin whose answer was lost can't take the seat back from a newer tab; the guard then lasts a full TTL from that join

## 0.201.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([c85fea7](https://github.com/fuzdev/fuz_app/commit/c85fea7))
  
  Breaking dependency changes:
  - @fuzdev/fuz_util: 0.86.0 → 0.87.0 (minor)
  - @fuzdev/fuz_css: 0.84.0 → 0.85.0 (minor)
  - @fuzdev/fuz_ui: 0.240.0 → 0.242.0 (minor)
- break: room registry additions, each twinned in the Rust spine's `fuz_realtime::RoomRegistry`: ([3e5a76e](https://github.com/fuzdev/fuz_app/commit/3e5a76e))
  
  - `RoomRegistry.publish_to_actors(room_id, actor_ids, method, params)`: `publish` narrowed to the room's seats and watches admitted as one of `actor_ids`, once per connection; an empty set sends nothing
  - `RoomEvictTarget` gains `{kind: 'actor_in_room', actor_id, room_id}`: one actor's seats, watches, and joins and watches in flight in one room, the joins refused outright as an actor or room target's are
  - break: `RoomEvictReason`, `RoomLeftReason`, and `RoomSeatLostReason` gain `access_ended` (the actor keeps its place in the group but lost access to this one room); `evicted` now means removed from the group the room belongs to. A client switching exhaustively on a seat-lost, member-left, or watch-ended reason must handle it
  - `_testing_room_evict` takes the `actor_in_room` target and the `access_ended` reason, and `_testing_room_publish` takes an optional `actor_ids` for a filtered publish; a backend mounting them must follow (the Rust `fuz_testing` seams do)

## 0.200.0

### Minor Changes

- break: `ui/popover.svelte.ts`, `ui/position_helpers.ts`, `ui/PopoverButton.svelte`, and `ui/ConfirmButton.svelte` move to fuz_ui, with their `confirm` and `confirm_action` texts; requires `@fuzdev/fuz_ui` 0.240.0 and `@fuzdev/fuz_css` 0.84.0. `AdminInvites`' create button, `RoleGrantOfferInbox`'s accept and decline, the auth forms' buttons and `RoleGrantOfferForm`'s send are now `aria-disabled` (focusable) while their own request runs, not natively disabled. To migrate: import the four from `@fuzdev/fuz_ui/…`; an app translating fuz_app's texts moves `confirm` and `confirm_action` into its `FUZ_UI_TEXT_SET` extension (left behind, they're excess keys); and see fuz_ui 0.240.0's changelog for the moved components' differences (`ConfirmButton`'s trigger is a `PendingButton` whose `disabled` no longer falls back to `pending`, the container is an inline-flex `<span>` taking span attributes in `popover_container_attrs`, and neither takes `onclick`) ([ee5ac4f](https://github.com/fuzdev/fuz_app/commit/ee5ac4f))

## 0.199.0

### Minor Changes

- break: fuz_app's English is data, `FUZ_APP_TEXT_SET`, a fuz_util text set, and `FuzAppTexts` is derived from it (`Texts<typeof FUZ_APP_TEXT_SET>` plus the `relative_time` formatter); `FUZ_APP_TEXTS_EN` reads the set in English. An app adds its languages with `extend_texts(FUZ_APP_TEXT_SET, translations)` from fuz_util's `create_text_definers` (every key, `null` for none yet) instead of writing every text as its own function. `AdminOverview` imports `split_text` from `@fuzdev/fuz_util/texts.ts`. A `{count}` now takes the locale's digit grouping. Needs `@fuzdev/fuz_util` 0.86.0 and `@fuzdev/fuz_ui` 0.237.0 (peers `>=0.86.0`, `>=0.237.0`). ([c5c2768](https://github.com/fuzdev/fuz_app/commit/c5c2768))

## 0.198.0

### Minor Changes

- fix: the frontend RPC client logs a server's refusal as data, not as an error ([05d9bc9](https://github.com/fuzdev/fuz_app/commit/05d9bc9))
  
  - `actions/action_dispatcher.ts`: a request or notification whose error is a refusal (`unauthenticated`, `forbidden`, `not_found`, `conflict`, `validation_error`, `rate_limited`, `queue_overflow`, `request_cancelled`, or a consumer code registered with a 4xx status) logs `[peer] send … failed:` at `debug`, since the caller handles it from the result; a protocol fault (`parse_error`, `invalid_request`, `method_not_found`, `invalid_params`: twin drift, version skew) or a 5xx-class failure (a network failure, `internal_error`, `service_unavailable`, `timeout`) still logs at `error`
  - `actions/transports_ws.ts`: `FrontendWebsocketTransportOptions.log` (an `ActionLog`, `console_action_log` when unset, `null` to silence), which `create_frontend_rpc_client` passes its `log` to; the connection's `error` events (one per failed reconnect) go to `debug` rather than `console.error`, and an inbound frame it can't handle to `error`
  - `actions/rpc_client.ts`: a failed notification send no longer also logs `notification send failed:` at `error`; the dispatcher's `[peer] send notification failed:`, at its level, is the one line
  - `resolve_action_log` also takes a transport's options (anything with an optional `log`)
  - breaking: under fuz_app's logged-error gate, a test that `expect_logged_error`s `[peer] send request failed:` for a refusal now fails, as nothing is logged at `error` for it, and so does one expecting `notification send failed:`; drop the expectation (one for a protocol fault or a 5xx-class failure stays), and a log wrapper that filtered those refusals out of `error` can go
- deps: upgrade fuz_ui to 0.236.0, fuz_util to 0.85.0, and svelte-docinfo to 0.20.0 ([2baa9be](https://github.com/fuzdev/fuz_app/commit/2baa9be))
  
  - break: the `@fuzdev/fuz_ui` peer is `>=0.236.0` (was `>=0.231.0`), the version with `fuz_ui_texts.ts`, which the `ui/` components now import; an app moving up takes fuz_ui's breaks since 0.231, among them its labels renamed texts (`fuz_ui_labels_context` → `fuz_ui_texts_context`) and `Svg`'s `currentColor` fill
  - break: under fuz_util 0.85.0 a spawned TS test binary's `Logger`s no longer read `PUBLIC_LOG_LEVEL` themselves, so `TS_BACKEND_LOG_LEVEL` reaches them only through the binary's root: call fuz_util's `configure_log_from_env(process.env, terminals)` first in each spawn entry (the binary a cross-backend config's `start_command` runs, one per runtime), or it logs at fuz_util's unconfigured default, `debug` in dev
  - `ConfirmButton`'s default remove icon draws in the button's `color` (fuz_ui's `Svg` now fills with `currentColor`), the same color its `--text_color` gave it
- fix: `generate_frontend_actions_api` leaves out specs only the backend initiates ([18cea9c](https://github.com/fuzdev/fuz_app/commit/18cea9c))
  
  - `actions/action_codegen.ts`: a spec with `initiator: 'backend'` (a pushed `remote_notification`, a server→client `request_response`) is no longer a `FrontendActionsApi` method, since the frontend receives it through `FrontendActionHandlers` and can't send it; `method_filter` narrows what's left
  - breaking: a regenerated `FrontendActionsApi` drops its backend-only methods, so a call site naming one fails to typecheck (it failed at runtime before); a consumer filtering them by hand (`method_filter: (spec) => spec.initiator !== 'backend'`) can drop the filter
- add `fuz_app_texts_context`: the text `LoginForm`, `SignupForm`, `BootstrapForm`, `LogoutButton`, `ConfirmButton`, `AccountSessions`, `RoleGrantOfferInbox`, `RoleGrantOfferForm`, `RoleGrantOfferHistory`, `Datatable` (its default empty state), and the admin components (`AdminOverview`, `AdminAccounts`, `AdminSessions`, `AdminInvites`, `AdminAuditLog`, `AdminRoleGrantHistory`, `AdminSettings`, `OpenSignupToggle`, `AdminSurface`, `SurfaceExplorer`, their keys prefixed `admin_`) show on their own, and the wording of an `AuthError`, come from `FuzAppTexts`, English by default, so an app can set its own language at its root; every text is a function, of nothing (`log_in()`) or of one object of named values (`username_rule({min, max})`, `count` for a plural), like fuz_ui's, and `relative_time` is the one formatter an app supplies beside its messages; `LoginForm`'s `username_label` now defaults to the texts' `username_or_email` ([2baa9be](https://github.com/fuzdev/fuz_app/commit/2baa9be))
  
  break: `format_audit_metadata(event_type, metadata, texts)` takes the texts and words its summaries through new `admin_audit_*` texts; a count of one reads singular ("1 session revoked")
  
  fix: `RoleGrantOfferHistory` with a `null` `current_actor_id` shows the direction as `-` beside the sender, as its prop doc says, rather than "received"
- feat: fuz_app's notification specs follow the `<method>_action_spec` naming every spec does ([79988e2](https://github.com/fuzdev/fuz_app/commit/79988e2))
  
  - `create_namespace_qualifier` names every spec `<method>_action_spec`, which fuz_app's own notification specs now are, so a codegen source row for them needs no hand-qualifying
  - `auth/role_grant_offer_notifications.ts` exports `role_grant_offer_notification_action_specs`, the notification specs for a frontend registry or a codegen source row
  - breaking: `room_member_joined_notification_spec`, `room_member_left_notification_spec`, `room_member_state_notification_spec`, `room_message_notification_spec`, `room_seat_lost_notification_spec`, and `room_watch_ended_notification_spec` (`actions/room_action_specs.ts`) are `room_member_joined_action_spec` and so on
  - breaking: `role_grant_offer_received_notification_spec`, `role_grant_offer_retracted_notification_spec`, `role_grant_offer_accepted_notification_spec`, `role_grant_offer_declined_notification_spec`, `role_grant_offer_supersede_notification_spec`, and `role_grant_revoked_notification_spec` (`auth/role_grant_offer_notifications.ts`) are `role_grant_offer_received_action_spec` and so on
  - breaking: `role_grant_offer_notification_specs`, the `EventSpec`s, is `role_grant_offer_notification_event_specs`, beside `audit_log_event_specs`, so it doesn't read as the action specs
- break: a failed request is data, `RequestError`, worded in the reader's language, never as the server's prose ([a87e2ba](https://github.com/fuzdev/fuz_app/commit/a87e2ba))
  
  - `ui/request_error.ts` (new): `RequestError` — `response` (`status`, `code`: a JSON-RPC `data.reason` or REST body `error`, else the JSON-RPC code's name, and `message`, kept for a log, never shown), `rate_limited` (`retry_after`), `connection` (no answer: the transport's marker, a `TypeError`, an `AbortError` or `TimeoutError`), `unexpected` (any other throw: a client bug, a success body the client couldn't read); `to_request_error(e)`, `to_request_error_from_response(response)`, `ThrownRequestError` (throw a `RequestError` from a slot's `run`; recognized across copies of fuz_app by a `Symbol.for` brand), `format_request_error(error, texts, reasons?)` and the `RequestErrorReasons` map a call site words its own codes with
  - break: `AsyncSlot`'s and `KeyedAsyncSlot`'s default `E` is `RequestError` (default `map_error` `to_request_error`), not a string: render `format_request_error(slot.error, texts)` — `{slot.error}` still typechecks and shows `[object Object]`; a slot typed `AsyncSlot<T>` with a `map_error` returning a string needs `AsyncSlot<T, string>`. The same holds for `ListPager`'s slots and every state class's
  - break: `AuthState.verify_error` is an `AuthError`, a `RequestError` or one of `invalid_credentials`, `invalid_bootstrap_token` (a bootstrap's `401`), `already_bootstrapped`, `token_file_missing`, `token_file_undeletable`, `no_matching_invite`, `username_or_email_taken`, not a string; each is matched on its status and code together, so a bare `401` or `403` (a proxy's, the origin check's) is no longer read as wrong credentials or a missing invite. Word it with `format_auth_error(error, texts)`, which words the shared kinds through `format_request_error`: a failed response reads as its category's message, then its code when more specific ("You need to log in. (invalid_token)"), not `Error 401: invalid_token`. `format_rate_limit_message` is gone (its wording is `format_auth_error`'s), a `429` with no positive `retry_after` now reads "Try again later" rather than "in 1 minute", and a connection failure reads "Connection failed" with the cause kept on the error
  - break: `TableState.list.error` and `TableState.delete_error` are `RequestError`s with the status and the body's `error` code
  - break: `parse_response_error` and `format_error_body` are gone from `ui/ui_fetch.ts`; use `to_request_error_from_response`
  - break: `RoleGrantOffersState.submit_create`'s unpaired-scope guard fails as the server would, an `invalid_params` carrying `GRANT_SCOPE_PAIRED_MESSAGE`
  - `FrontendHttpTransport`: a `fetch` that rejects is an `internal_error` with `data.reason` `ERROR_CONNECTION_FAILED` (new, `http/jsonrpc_errors.ts`), a client-side marker read as `connection`; a failed response without a JSON-RPC body carries its status as `data.http_status`, which `to_request_error` keeps in place of the code made up from it (a proxy's `502` reads "Error: 502")
  - every component that shows a failed request words it, the admin components included; `RoleGrantOfferForm` names its six refusals through `reasons`, `RoleGrantOfferInbox` an accept's or decline's `role_grant_offer_expired` and `role_grant_offer_terminal`
  - the `FuzAppTexts` it reads: `error_with_code({message, code})` and the category texts `request_internal_error`, `request_invalid_request`, `request_unauthenticated`, `request_forbidden`, `request_not_found`, `request_conflict`, `request_service_unavailable` (also a full client queue, `queue_overflow`), `request_timeout`, `request_cancelled`, and `invalid_bootstrap_token`, `role_grant_offer_expired`, `role_grant_offer_terminal`
- feat: room evictions run on a failed commit step, as revocation closes do ([5da2cc3](https://github.com/fuzdev/fuz_app/commit/5da2cc3))
  
  - `actions/room_actions.ts`: `queue_room_evict(ctx, registry, target, reason)` queues a room eviction that runs once the transaction commits and also when the commit step itself fails (`TransactionCommitError`), since that commit may have landed the removal; a handler throw drops it. The Rust spine's `fuz_actions::room::queue_room_evict` (over `PostCommitEffects::push_revocation`) is its twin
  - breaking: `emit_revocation_close` is now `emit_revocation` (`http/pending_effects.ts`), for any revocation a failed commit step keeps — a close or an eviction, never an announcement
  - `dispatch_with_post_commit_rollback` warns `commit failed: running the revocations anyway` where it warned `commit failed: closing the revocation's connections anyway`
- feat: `admit_credential_types`, the credential types `room_join` and `room_watch` take ([025783e](https://github.com/fuzdev/fuz_app/commit/025783e))
  
  - breaking: `create_room_actions(deps, options)` and `to_room_action_specs(options)` take their options as required, and `admit_credential_types` is required in them: `null` for any credential, as before; a consumer now names its choice
  - `actions/room_action_specs.ts`: `RoomActionSpecsOptions.admit_credential_types` (`ReadonlyArray<BuiltinCredentialType> | null`) narrows the two verbs that admit to the credential types named (`['session']` for rooms a leaked API token must not hear or see into); leave, send, state set, and unwatch take any credential, as they act only on what the connection's own join or watch granted. `to_room_action_specs(options)` is the room verbs' specs as mounted, and `to_room_admit_action_spec(spec, options)` gates one spec
  - `actions/room_actions.ts`: `RoomActionsOptions` takes `admit_credential_types`, building join and watch over the gated specs. The Rust spine's required `fuz_actions::room::RoomSpecSetOptions::admit_credentials` (a `CredentialGate`) is its twin
- feat: `RoomRegistry.reserve_watches` and `admit_watches`, a batch of watches admitted all or none ([b1977bf](https://github.com/fuzdev/fuz_app/commit/b1977bf))
  
  - `actions/room_registry.ts`: `reserve_watches(connection_id, actor_id, room_ids)` puts every watch in flight, refusing `watch_limit` up front when the batch can't fit or holds more entries than the bound, repeats included; `admit_watches(watches)` (`RoomWatchAdmit`: `{pending, scope}`) admits them all or none against the per-connection watch bound — the connection's watches plus the rooms the batch adds, each counted once — answering each one's occupancy in order, `null` for one an eviction reached in flight. `reserve_watch` and `admit_watch` are the batch halves over one room. The Rust spine's `fuz_realtime::RoomRegistry::reserve_watches` / `admit_watches` are their twins
- feat: ICE servers for room joins, with a TURN REST credential per seat ([fed25ff](https://github.com/fuzdev/fuz_app/commit/fed25ff))
  
  - `actions/room_ice.ts`: `create_ice_join_extra(env)` is a `join_extra` answering `{ice_servers}`, an `RTCIceServer` list, at each join: the STUN URLs in one entry, the TURN URLs in one with a credential minted for the seat (coturn's `use-auth-secret` scheme, `turn_credential`: username `<expiry>:<member_id>`, credential `base64(HMAC-SHA1(secret, username))`)
  - the env: `IceEnvVars` declares `FUZ_ICE_URLS` (comma-separated `stun:`/`turn:`/`turns:` URLs, refusing any `RTCPeerConnection` would throw on; unset lists none), `SECRET_FUZ_TURN_SECRET` (at least `TURN_SECRET_MIN_BYTES` bytes, required with a TURN URL and refused without one), and `FUZ_TURN_TTL_SECONDS` (default 12 h, `TURN_TTL_SECONDS_MIN` to `TURN_TTL_SECONDS_MAX`); `parse_ice_env` validates them, each refusal naming the var. The secret is a `TurnSecret`, which logs and serializes redacted. `ice_servers` and the hook throw on a clock reading that isn't whole Unix seconds. The Rust spine's `fuz_actions::room::IceEnv` reads the same vars by the same rules
  - breaking: `RoomJoinExtraInput` drops `auth`; a `join_extra` gets the seat (`room_id`, `member_id`) only
  - the reference spines' room joins answer a test ICE env (`testing/cross_backend/test_room_ice.ts`), and the `rooms_ws` cross suite pins the join's `extra` on both, the TURN credential checked against `turn_credential`
- feat: `RoomRegistry.publish`, a server-originated notification to everyone in a room ([56c6658](https://github.com/fuzdev/fuz_app/commit/56c6658))
  
  - `actions/room_registry.ts`: `publish(room_id, method, params)` sends the consumer's own notification to each seat's and each watcher's connection once, in one step with `evict`, and answers how many connections took it; it throws on a method under `ROOM_RESERVED_METHOD_PREFIX` (`room_`). The Rust spine's `fuz_realtime::RoomRegistry::publish` is its twin
  - `_testing_room_publish` (`testing_room_publish_action_spec`, `create_testing_room_publish_action`, `TESTING_ROOM_PUBLISHED_METHOD`) on the reference spines, and a `rooms_ws` case holding the two twins to one audience
  - `testing/cross_backend/spine_surface_constants.ts`: `ROOM_TESTING_BACKDOOR_METHODS` (`_testing_room_evict`, `_testing_room_publish`), the room backdoors as one list, spread into `TESTING_BACKDOOR_METHODS`
  - breaking: `describe_spine_cross_suites` requires `ROOM_TESTING_BACKDOOR_METHODS` of a backend declaring `rooms`, naming each one missing, so one declaring `rooms` must now mount `_testing_room_publish`
  - breaking: `TESTING_BACKDOOR_METHODS` gains `_testing_room_publish`; a backend without rooms that filtered `_testing_room_evict` out by hand should filter with `TESTING_BACKDOOR_METHODS.filter((m) => !ROOM_TESTING_BACKDOOR_METHODS.includes(m))`, which keeps up as the list grows
- feat: `watch_rooms`, the spine's watch flow for a consumer verb that watches many rooms at once ([6228044](https://github.com/fuzdev/fuz_app/commit/6228044))
  
  - `actions/room_actions.ts`: `watch_rooms(ctx, method, deps, room_ids)` (`WatchRoomsDeps`: `{registry, authorize}`) reserves the batch, asks a `RoomWatchAuthorize` once for every room (`authorize_watches(input, db)`, `RoomWatchAuthorizeInput`: `{actor_id, account_id, room_ids}`, one `RoomVerdict` per room), then admits the allowed watches all or none, answering each room's occupancy in order, `null` for a room denied or evicted in flight. `room_watch` runs on it over one room. The Rust spine's `fuz_actions::room::watch_rooms` is its twin
  - `room_watch` reads its request's signal before it answers a denial, so a watch denied after the client cancelled it (or its socket closed) answers `request_cancelled` where it answered `room_not_found`; both twins alike

### Patch Changes

- fix: an aborted HTTP request answers `request_cancelled`, not `internal_error` ([2a49096](https://github.com/fuzdev/fuz_app/commit/2a49096))
  
  - `actions/transports_http.ts`: a request whose caller's `signal` aborted it, during the fetch or the body read, answers `request_cancelled` (a refusal, logged at `debug`) where it answered `internal_error` (`error sending request`, logged at `error`), as `FrontendWebsocketTransport` does
- fix: `KeyedAsyncSlot`'s writes read its map untracked ([974076d](https://github.com/fuzdev/fuz_app/commit/974076d))
  
  - `ui/keyed_async_slot.svelte.ts`: `run`, `abort`, `abort_all`, `delete`, and `reset` read the map inside `untrack`, so an `$effect` calling one no longer depends on the map and reruns on every later write to it; a consumer wrapping them in `untrack` for that can drop the wrapper. `AsyncSlot.reset` already read nothing reactive
- fix: a received `remote_notification` drops keys its spec doesn't declare ([083ad1f](https://github.com/fuzdev/fuz_app/commit/083ad1f))
  
  - `actions/action_event.ts`: `parse` reads a pushed notification's params with `safe_parse_dropping_unknown_keys`, as it reads a response's `result`, so a server that adds a key to a notification no longer breaks an older tab's `receive` handler; a missing or mistyped key still fails it, and every other input stays strict
- fix: `FrontendWebsocketClient` heeds a revocation or supersede that reaches a socket it already tore down ([a16e9c7](https://github.com/fuzdev/fuz_app/commit/a16e9c7))
  
  - `actions/socket.svelte.ts`: a socket `connect()` drops before its close event arrived (while it was closing, or crossing the server's close) keeps a listener for that event; a `WS_CLOSE_SESSION_REVOKED` there, or a `WS_CLOSE_CONNECTION_LIMIT` on a socket the server was already closing, closes the socket opened since and sets `revoked` or `superseded`, where before the client reconnected into a 401 or a connection-limit loop. The requests in flight on the socket opened since reject as that close does: `unauthenticated` for a revocation, `service_unavailable` for a supersede. A supersede crossing the client's own close (the teardown's, or the heartbeat timeout's) is ignored, since at the cap it can be the reconnect evicting its old socket, as is one still on its way once a `connect()` has cleared a supersede; a close that reaches any dropped socket after `disconnect()` is still ignored
  - a revocation clears `superseded`, so the two are never both set
- fix: `FrontendWebsocketClient` rejects in-flight requests whenever it drops a socket ([1af7e68](https://github.com/fuzdev/fuz_app/commit/1af7e68))
  
  - `actions/socket.svelte.ts`: a `connect()` that drops a socket already closing (after the heartbeat timeout's close, or the server's, before its close event arrived) rejects the requests in flight on it with `service_unavailable`, where before they never settled; `disconnect()` now rejects them as torn down too, with the same code; the close it records is still only one this client sent

## 0.197.0

### Minor Changes

- feat: page the admin invite and session lists by keyset cursor ([96516ca](https://github.com/fuzdev/fuz_app/commit/96516ca))
  
  - breaking: `invite_list` takes `{acting?, limit?, cursor?}` and answers `{items, next_cursor}`, newest first with the id breaking ties, in place of `{invites}`. `limit` defaults to `INVITE_LIST_LIMIT_DEFAULT` (50), at most `INVITE_LIST_LIMIT_MAX` (200); `cursor` is the previous page's `next_cursor`, absent or `null` for the first page. It returned every invite: a caller that wants them all walks `next_cursor` until it's `null`
  - breaking: `admin_session_list` takes `{acting?, limit?, cursor?}` and answers `{items, next_cursor}` over the live sessions, in place of `{sessions}`, with `ADMIN_SESSION_LIST_LIMIT_DEFAULT` (50) and `ADMIN_SESSION_LIST_LIMIT_MAX` (200). It returned the newest 200: a caller that wants them all walks `next_cursor`
  - breaking: `query_invite_list_all_with_usernames(deps, limit, after)` and `query_session_list_all_active(deps, limit, after)` take the page size and the position to read after (`ListPagePosition | null`) and return a `ListPage`; the session query's `limit` default is gone
  - a malformed `cursor`, or one over the other list's id kind, is refused with `invalid_params` and the new declared reason `ERROR_CURSOR_INVALID` (`cursor_invalid`); an out-of-range `limit` carries `limit_invalid`, as on the other paged reads
  - `ListPager<T>` (`ui/list_pager.svelte.ts`) is the client of a keyset-paged list: `items`, `next_cursor`, `has_more`, the `list` and `more` slots, `fetch()` (the first page, dropping a page in flight), `fetch_more()`, and `remove()` for rows a write removed
  - breaking: `AdminInvitesState` and `AdminSessionsState` hold their list as `pages`, a `ListPager`: `state.fetch()`, `state.list`, and `state.invites` / `state.sessions` become `state.pages.fetch()`, `state.pages.list`, and `state.pages.items`. `AdminInvites` and `AdminSessions` offer "load more"; deleting an invite or revoking an account's sessions drops their rows and keeps the loaded pages, and a token revoke no longer reloads the sessions. `AdminOverview`'s session and invite counts read the first page, `N+` while more pages exist, and `AdminInvites` says `N+ total` there
  - breaking: `ADMIN_ACCOUNT_LIST_DEFAULT_LIMIT` is renamed `ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT`, and `AUDIT_LOG_DEFAULT_LIMIT` `AUDIT_LOG_LIST_LIMIT_DEFAULT`, beside the `*_LIMIT_MAX` consts
  - `SPINE_LIST_PAGING` declares both `cursor`; `admin_session_list`'s `cursor` declares `id_access: {kind: 'admin', gate: 'role'}` (its id is a session digest, which the id-access census reads as an id field), and the Rust spine declares the same
  - `generate_valid_value` (`testing/schema_generators.ts`) generates a well-formed list cursor for a cursor field
- feat: `BaseServerEnv` refuses a blank `DATABASE_URL` or `FUZ_BOOTSTRAP_TOKEN_PATH` ([0b0a0f7](https://github.com/fuzdev/fuz_app/commit/0b0a0f7))
  
  - a whitespace-only `DATABASE_URL` is refused, as an empty one was
  - breaking: a blank (empty or whitespace) `FUZ_BOOTSTRAP_TOKEN_PATH` is refused rather than read as the path `''`; a deploy with `FUZ_BOOTSTRAP_TOKEN_PATH=` deletes the line for no bootstrap. The Rust spine's `BaseServerEnv` refuses both the same way
  - breaking: a blank `HOST` reads as unset (`localhost`), as on the Rust spine; it reached `listen` as `''`, every interface. A deploy relying on `HOST=` to bind every interface sets `HOST=0.0.0.0`
  - blank means empty or only Unicode `White_Space`, the set the Rust spine's `trim` strips (`env_value_is_blank`, `EnvNonBlankString` in `env/env_schemas.ts`)
- feat: the keyset list-page shape and the list-paging census ([3cf9b0c](https://github.com/fuzdev/fuz_app/commit/3cf9b0c))
  
  - `db/list_page.ts`: the `{limit?, cursor?}` → `{items, next_cursor}` page shape (`list_page_output`), the server-minted `v1.<micros>.<id>` cursor (`encode_list_page_cursor`, `parse_list_page_cursor`), and the SQL a paged query builds from (`list_page_micros_sql`, `list_page_order_sql`, `list_page_after_sql`, `to_list_page`), newest first with the id breaking ties. The cursor's id is the table's id kind (`ListPageIdKind`): a UUID (`ListPageCursor`) or a 64-hex digest (`ListPageHashCursor`), each refusing the other's. Twin of the Rust `fuz_db::list_page`
  - `testing/cross_backend/list_paging_census.ts`: every `*_list` method a backend mounts is named in a paging table with its shape (`cursor`, `offset`, `natural_key`, `capped`, `unbounded`, `bounded`) and, but for `cursor`, a reason; `SPINE_LIST_PAGING` is the spine's, inherited by consumers. A backend runs it with `assert_list_paging_census(methods, {table})` (or the pure `check_list_paging_census`) over its mounted method names; `describe_spine_cross_suites` doesn't run it. Twin of `fuz_testing::list_paging_census`
- fix: order the orphan-fact sweep against a cell write naming a candidate ([e81c0b9](https://github.com/fuzdev/fuz_app/commit/e81c0b9))
  
  - breaking: `query_orphan_facts_select_for_delete` is replaced by `query_orphan_facts_delete(deps, older_than)`, which locks, rechecks, and deletes in the caller's transaction and returns the deleted rows in hash order. A select followed by per-row `query_delete_fact` let a cell write admit a ref to a fact the sweep then deleted (or one it was deleting), leaving a live ref to a missing fact. The sweep takes its candidates `FOR UPDATE SKIP LOCKED` (a fact being admitted is skipped), then its holders' accounts `FOR KEY SHARE` (so it waits out a purge rather than meeting its cascade), then rechecks in a fresh statement
  - cell ref admission (`require_new_refs_held`, `require_new_refs_held_by_actor`) locks each new ref's `fact` row `FOR KEY SHARE` before it reads possession, so a write racing a sweep either keeps the fact or is refused `cell_ref_not_held`; a global admin takes the lock too, still unchecked for possession. `query_fact_lock_key_share` is the lock
  - breaking: the `@fuzdev/pglet-wasm` peer range is `>=0.3.0`, the first that runs `SKIP LOCKED`
- feat: `role_grant_live_sql` and `role_grant_audit_metadata`, and every role-grant audit row names its scope's kind ([d9d63f1](https://github.com/fuzdev/fuz_app/commit/d9d63f1))
  
  - `role_grant_live_sql(grant, actor, account)` (`auth/role_grant_sql.ts`): an active grant held by a live actor of a live account; the spine's live-holder queries use it, as on the Rust spine
  - `role_grant_audit_metadata(grant, extra)` (`auth/audit_log_schema.ts`) builds a `role_grant_create` or `role_grant_revoke` row's metadata; every spine site emits through it, as on the Rust spine
  - breaking: `role_grant_create` and `role_grant_revoke` rows always carry `scope_kind` and `scope_id` (both `null` for a global grant); `role_grant_revoke`'s metadata schema declares `scope_kind`. A consumer asserting a row's exact metadata adds the field
  - `query_role_grant_find_active_role_for_actor` also returns `scope_kind`, as the Rust twin does, typed `ActiveRoleGrantForActor`
- fix: the role snapshot reconfirm always names its actor, and a db-admin row delete is attributed to it ([78e57ef](https://github.com/fuzdev/fuz_app/commit/78e57ef))
  
  - breaking: `query_role_grant_lock_active(deps, ids, self_actor_id)` (`auth/role_grant_queries.ts`) takes `self_actor_id: Uuid`, no longer `Uuid | null`: every reconfirm runs for an acting actor, as on the Rust spine
  - the `db_admin_row_delete` audit row now carries the acting actor (`actor_id`) the route's role gate admitted, beside its account, as on the Rust spine; it claimed none
- feat: align a few spine edges with the Rust twin ([87f1f12](https://github.com/fuzdev/fuz_app/commit/87f1f12))
  
  - breaking: `query_update_account_password(deps, id, password_hash, expected_hash)` drops its `updated_by` argument and leaves `account.updated_by` alone, as the Rust spine does — a password change is account-grain and names no editor
  - the audit retention delete locks each batch `FOR UPDATE` in `created_at` order before deleting it, so two sweepers on one database wait on each other rather than deadlock
  - the orphan-fact sample breaks `created_at` ties on `hash`
  - `WS_CLOSE_CONNECTION_UNREGISTERED_REASON` is shared with the Rust spine, which now closes a live connection removed without a close with the same 1011
  - breaking: `validate_server_env(env, home)` takes the process's `HOME` and expands a leading `~` in `FUZ_BOOTSTRAP_TOKEN_PATH`, as the Rust spine does (`~/.app/token` was read literally, a path under the working directory); `expand_tilde(path, home)` is exported from `server/env.ts`, the twin of `fuz_sys::expand_tilde`

### Patch Changes

- test: the spine cross suites gain two cases a backend must answer: a `peer/ping` reply echoing another nonce is refused `peer_ping_nonce_mismatch`, and `self_service_role_set` on a registered role outside the eligible list is 403 `role_not_self_service_eligible` ([932c9fc](https://github.com/fuzdev/fuz_app/commit/932c9fc))
- fix: stable list orders, and the census tables' one reason rule ([77e528a](https://github.com/fuzdev/fuz_app/commit/77e528a))
  
  - `query_cell_list`, `query_cell_list_by_kind`, `query_role_grant_offer_list`, `query_role_grant_offer_history_for_account`, the cell grant lists, `query_session_list_for_account`, and the account's token list order on `id` after their timestamp, so a page boundary between equal timestamps never repeats or skips a row (the Rust spine matches)
  - the db browser's table rows page by the primary key, qualified with the table so a bytea key orders by its bytes rather than its `<N bytes>` placeholder, and an offset never repeats or skips a row
  - `has_reason` is exported from `testing/cross_backend/rate_limit_census.ts`, the one rule the rate, id-access, and id-seeding censuses hold their reasons to, blank by Unicode `White_Space` as on the Rust spine
- fix: a binary WebSocket frame is heard and ignored, unanswered, as on the Rust spine (it was stringified, answering `parse_error` on Node); the cross envelope suite pins it, and `WsTransportClient` gains `send_binary` ([72768da](https://github.com/fuzdev/fuz_app/commit/72768da))

## 0.196.0

### Minor Changes

- fix: a mutation authorized on a role grant revoked before its commit is refused and rolls back ([cf53652](https://github.com/fuzdev/fuz_app/commit/cf53652))
  
  - the action dispatcher (`perform_action` — HTTP RPC, and the WS transport too, per message) and the REST route runner reconfirm the request's role snapshot last before a mutation's transaction commits: every grant in `RequestContext.role_grants` is locked `FOR SHARE` and must still be active — or revoked in this same transaction by the acting actor itself (`revoked_by` the acting actor and `revoked_at = NOW()`, the request's own revoke) — else the transaction rolls back and the request answers 403 `role_revoked`; account-grain and grantless contexts, `GET` routes and test preset contexts read nothing
  - a concurrent revoke of a grant in the snapshot can end one request with a 503 `service_unavailable` (a Postgres deadlock) instead of a 403
  - new 403 reason `role_revoked` (`ERROR_ROLE_REVOKED`, `REST_ROLE_REVOKED`), derived on every non-`GET` route with an acting actor (`auth.actor !== 'none'`)
  - new `query_role_grant_lock_active(deps, ids, self_actor_id)` and `confirm_role_grants_active(deps, ctx)`
  - fix: a Postgres deadlock (`40P01`) now answers 503 `service_unavailable` like a failed checkout or a timed-out statement (`is_pg_deadlock`, folded into `is_db_unavailable_error`); it was a 500
  - breaking: `AuthGuards` gains a required `before_commit` (`fuz_auth_guard_resolver` supplies it); a hand-written `AuthGuardResolver` returns `before_commit: null` for none
  - breaking: surfaces of actor-axis mutation routes gain `403 role_revoked`, so a consumer's surface snapshot moves on its next gate run
- fix: a `route_fail` from a transactional REST route rolls its transaction back ([b77a288](https://github.com/fuzdev/fuz_app/commit/b77a288))
  
  - breaking: a `route_fail` in a route transaction now rolls it back (it committed): the handler's writes and queued post-commit effects are discarded, failure audit rows (written on the pool) stay — the twin of the Rust dispatcher rolling back on a handler's `Err`. A consumer route that writes before refusing and needs the write kept moves it to the pool
- feat: a transaction a `transaction: false` route opens reconfirms its role snapshot ([62ab55e](https://github.com/fuzdev/fuz_app/commit/62ab55e))
  
  - `transaction_with_post_commit_rollback(route, fn)` runs `RouteContext.before_commit` — the guards' role snapshot reconfirm, set on a `transaction: false` mutation route — after `fn`, last before that transaction's commit, so its writes are held to the authority the route was admitted on; a refusal rolls it back and answers 403 `role_revoked`. A route writing on the pool with no transaction gets none
  - breaking: `RouteContext` gains a required `before_commit` (a hand-built route context in a test adds `before_commit: null`); `RequestEffectsContext` gains an optional one
- feat: a role snapshot refusal is audited as `role_snapshot_refused` ([30a5cbc](https://github.com/fuzdev/fuz_app/commit/30a5cbc))
  
  - a refusal of the pre-commit role snapshot reconfirm (403 `role_revoked`) writes one `role_snapshot_refused` audit row on the pool — `outcome: failure`, the acting actor and its account, the client IP, and metadata `{surface: 'action' | 'route', name, revoked_grant_ids}` (the action method, or the route as `<METHOD> <path pattern>`); the refused request's own success rows roll back with its writes
  - new builtin audit event type `role_snapshot_refused` (`AUDIT_EVENT_TYPES`, its metadata schema, revocation scope `none`)
  - new `http/role_snapshot_refusal.ts` (`mark_role_snapshot_refusal`, `read_role_snapshot_refusal`, `RoleSnapshotRefusal`, `RoleSnapshotRefusalRecorder`) and `auth/role_snapshot_refused.ts` (`create_role_snapshot_refusal_recorder`); `create_app_server` hands the recorder to every dispatcher it mounts, and a hand mount passes `record_role_snapshot_refusal` (`create_role_snapshot_refusal_recorder(audit)`, or `null` for none)
  - breaking: `record_role_snapshot_refusal` is required on `PerformActionDeps`, `CreateRpcEndpointOptions`, `RegisterActionWsOptions` and `ApplyRouteSpecsOptions`
- fix: the review verbs re-read their caller's authority under the root's scope lock and the caller's account row ([3f455ca](https://github.com/fuzdev/fuz_app/commit/3f455ca))
  
  - `cell_review` and `cell_proposal_review` take the governing root's scope lock shared, then the caller's account row `FOR SHARE`, and judge the caller's review authority again from the database before they take any row (`reconfirm_review_authority` in `auth/cell_steward.ts`). A teardown of the root, a delete or purge of the caller's account, or a revoke of the grant it reviewed by, in flight, is waited for and then refused as the pre-commit reconfirm refuses: 403 `role_revoked` and the `role_snapshot_refused` row, naming the request's grants missing from the caller's current ones (none for a root owner, whose authority is no grant, nor for a removed account, whose grants a delete leaves as they were). The pre-commit reconfirm misses a teardown under a root owner's review and an account delete
  - a review waits behind a writer of its caller's account row (a login, a token mint, a revoke, a removal); a teardown of the root waits for the reviews in flight under it, and an admin's removal, or a revoke of an admin's grant, waits for that admin's reviews in flight
  - the re-read reads the database for any request context, a test harness's preset included (the pre-commit reconfirm skips those): a preset naming grants, an account or an actor no row backs is refused
  - new `role_revoked_refusal(ctx, revoked_grant_ids)` (`auth/request_context.ts`): the 403 `role_revoked` the reconfirm throws, for a handler's own re-read of its authority. The action dispatcher and the REST route runner record any such refusal a dispatch throws as the one `role_snapshot_refused` row, as they record the reconfirm's; a `transaction: false` route that catches the refusal of a transaction it opened, and answers otherwise, now records none
  - breaking: `query_offer_grantor_context` is renamed `query_actor_authority_context` (its parameter `actor_id`): it reads any actor's current authority, the review verbs' caller's as well as an offer's grantor's
- a proposal apply reads its author's authority through `query_actor_authority_context` ([de7a1d9](https://github.com/fuzdev/fuz_app/commit/de7a1d9)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
  
  - breaking: `load_cell_proposal_author` (`auth/cell_proposal_staging.ts`) is removed; `require_cell_proposal_author_edits` reads the author with `query_actor_authority_context` (`auth/role_grant_offer_queries.ts`), which read the same rows, as the Rust twin does
- fix: the server judges role-grant expiry on the database's clock alone, as the Rust spine does ([3b05a90](https://github.com/fuzdev/fuz_app/commit/3b05a90))
  
  - breaking: `has_scoped_role` and `has_any_scoped_role` (`auth/request_context.ts`) lose their `now` parameter, and `cell_viewer_from_auth` (`auth/cell_authorize.ts`) its `now`. They match the request context's grants without judging `expires_at` or `revoked_at` against the app's clock: the snapshot's load (`role_grant_active_sql`, `expires_at > NOW()`) and a mutation's pre-commit reconfirm decide. The cell grant-admit and the self-service disable read the snapshot the same way
  - a read no longer denies a grant that expires between the snapshot's load and its check, and an app clock running ahead of the database's no longer denies a live grant; both spines now answer alike
  - a hand-built request context (a test preset) holding an expired or revoked grant now passes the checks: build the context from the grants the load returns
  - `is_role_grant_active` and `has_global_role` (`auth/account_schema.ts`) are unchanged, for the client's grants (`AuthState`, admin listings)

## 0.195.0

### Minor Changes

- feat: capability-keyed skip declarations — a backend declares each capability flag it lacks once, not every case the flag skips ([6212317](https://github.com/fuzdev/fuz_app/commit/6212317))
  
  - `requires(capabilities, flags, residue?)` returns a `CapabilityGate` (`{ok, missing}`), and `test_if` takes one beside a boolean: a gate's skip is tagged with the flags the backend lacks (`TaskMeta.fuz_gated_skip: {missing}`); a boolean, or a gate whose flags hold but whose residue fails, registers a skip with none missing, held by its path as before. Every shipped cross suite gates through it
  - new `GatingCapability` (every boolean `BackendCapabilities` flag but the answer-picking `AnswerCapability`s, `ws_refusal_body` and `runtime_resolves_dot_segments`), `ExpectedCapabilitySkips`, `read_gated_skip`, `assert_declared_capability_skips`
  - `check_declared_skips(expected_skips, {expected_capability_skips, capabilities}?)`: a skip lacking flags passes only when every one is declared; a declared flag no skip in the run lacks fails as stale; a declared flag the config holds `true` throws at collection; a path in `expected_skips` naming a capability skip fails
  - breaking: `describe_spine_cross_suites` takes a required `expected_capability_skips` (`{}` for none), and `expected_skips` keeps only the skips no flag explains (option-derived predicates, residues, backdoor suite skips, the rate census). `register_spine_suites` takes the two optional, together
  - breaking: `describe_session_cap_cross_tests` takes a required `capabilities` (`ws`, `ws_account_actions`) in place of its `ws_account_actions` option; its socket cases and `describe_testing_backdoor_cross_tests`' session-socket cases gate on `ws` by flag, a dropped `ws` target held by path
  - `assert_declared_capability_skips` refuses an `AnswerCapability` key (`ANSWER_CAPABILITIES`): it picks an answer and skips nothing
  - breaking: `find_declared_skip_problems(declared, tests)` takes `{expected_skips, expected_capability_skips}`; `CollectedTest.gated_skip` is a `GatedSkip | null`; `test_skip_gated` takes the missing flags as a third argument; `AccountRevocation.gate` is `needs` (the flags a row needs), and `create_account_revocations` no longer takes `capabilities`; `TransportCompositionCase.gate` is a `GatingCapability`
  
  To migrate: delete every capability `declare_skips` group from `expected_skips`, and add one `expected_capability_skips` line per flag your backend lacks, reusing the existing reason constants — a constant naming several flags goes on each of them (`expected_capability_skips: {cell_crud: NO_CELLS, cell_relations: NO_CELLS, rooms: NO_ROOMS}`); the closing check names any capability path left behind and any flag declared in excess. Your own `test_if(capabilities.X, …)` calls keep working, held by path; move them to `requires(capabilities, ['X'])` to declare them by flag.
- feat: `RoleSpec.scope_authority` — `'moderator'`, a role whose grant confers review authority over the cells under the root it is granted at ([204c1fa](https://github.com/fuzdev/fuz_app/commit/204c1fa))
  
  - a role with a `scope_authority` is scoped-only: `role_grant_offer_create` and `role_grant_assign` refuse a global grant or offer of it 400 `role_grant_scope_kind_not_applicable` (`grant_scope_kind_applies` answers `false` for its global scope), and the accept refuses such a pending offer as its grantor no longer authorizing it
  - `create_role_registry` throws on a `scope_authority` role that lists no `applicable_scope_kinds`, lists a kind with no `ScopeKindMeta.cell_kind`, or declares the `self_service` grant path; `create_self_service_role_actions` throws on an `eligible_roles` entry with one (a self-service grant is global)
  - `admin_account_list`'s `grantable_roles` leaves out a role with a `scope_authority`, since the admin UI's control offers globally
- feat: scoped moderators — an active grant of a `scope_authority: 'moderator'` role scoped to a root makes its holder a reviewer of the cells under it ([c78f27c](https://github.com/fuzdev/fuz_app/commit/c78f27c))
  
  - `RoleRegistry.moderator_roles` lists the registry's moderator roles; `root_reviewer(auth, root, roles)` answers `'manager'` (`can_manage_cell`), `'moderator'` (a live root and an active grant of one of them scoped to its id — a global grant row counts for nothing; a root with no owner is moderatable) or `null`
  - a moderator reviews (`cell_review`, `cell_proposal_review`), reads as a steward (`cell_get`, the review verbs' outputs, the cell-scoped fact route), lists both review queues (`cell_list`'s steward arm, `cell_proposal_list`) and sees `decided_by` and `cell_audit_list`'s reviewers; it gains no manage power and its own edits are still reviewed
  - new 403 reason `cell_review_own_contribution` (`ERROR_CELL_REVIEW_OWN_CONTRIBUTION`): a moderator deciding a contribution, a proposal, or a proposal on a contribution its own account authored; managers are not refused
  - new `query_actor_on_account(deps, actor_id, account_id)`
  - breaking: `RoleRegistry` gains a required `moderator_roles`; a hand-built `RoleRegistry` literal adds it (`[]` for none)
  - breaking: `create_serve_cell_fact_route_spec` must get the same registry the cell actions take, or a moderator's reads of a pending or rejected contribution's facts answer `404`
  - breaking: `cell_review_authority(deps, auth, cell, roles)` takes the registry and returns `{root, reviewer}` (`RootReviewer | null`) in place of `{root, is_reviewer}`
  - breaking: `can_steward_cell(auth, cell, root, roles)` and `cell_steward_admits(deps, auth, cell, roles)` take the registry
  - breaking: `create_cell_proposal_actions(deps, {roles})` and `create_cell_audit_actions({roles})` take `CellActionsOptions`; `create_all_cell_actions` passes its `roles` on
  - breaking: `create_serve_cell_fact_route_spec` takes `CreateServeCellFactRouteSpecOptions`, the serving options plus `roles`
  - breaking: `query_cell_list`'s `CellListParams` requires `moderator_roles`, and `query_cell_proposal_list`'s `viewer` is a `CellViewer` beside a required `moderator_roles`
  - testing: `spine_roles` gains `SPINE_MODERATOR_ROLE` (`moderator`, admin-grantable at `SPINE_SCOPE_KIND`, `scope_authority: 'moderator'`)
  - breaking: `describe_spine_cross_suites` runs a new `cell_moderator` suite (`describe_cell_moderator_cross_tests`), gated on `capabilities.cell_gated_create` (its fact case also on `fact_serving`). To migrate: a backend without `cell_gated_create` adds the suite's `cell moderator (parity) > …` name paths to `expected_skips` beside its other `cell_gated_create` skips; the closing `check_declared_skips` names each one

## 0.194.0

### Minor Changes

- break: `create_admin_actions` and `create_standard_rpc_actions` require `login_account_rate_limiter` (pass `ctx.login_account_rate_limiter`, or `null` where the account routes run with that limiter off), for the new admin action `account_lockout_clear` (and its `account_lockout_clear` audit event), which clears an account's login and password-change failure buckets once its audit row commits; the admin accounts UI gains a "clear lockout" control (`AdminAccountsRpc.clear_lockout`, `AdminRpcApi.account_lockout_clear`) ([f5b73fb](https://github.com/fuzdev/fuz_app/commit/f5b73fb))
- fix: the token and session caps never evict the credential their own mint answers with ([b1ed0e0](https://github.com/fuzdev/fuz_app/commit/b1ed0e0))
  
  - `created_at` is the transaction's start, so a token create or a login whose transaction began before another's but took the account lock after it carries the older timestamp, and at the cap could evict its own row and still answer with a dead credential; each cap now keeps the minted credential and the newest `max - 1` others
  - break: `query_api_token_enforce_limit(deps, account_id, keep_id, max_tokens)` and `query_session_enforce_limit(deps, account_id, keep_id, max_sessions)` take the minted credential's id (the token's public id, the session's token hash), which they never evict
  - break: `create_account_actions` throws unless `max_tokens` is `null` or a positive safe integer, and `create_account_route_specs` likewise for `max_sessions`
- feat: bound the Argon2 queue and refuse a stored hash off the production parameters ([fde8625](https://github.com/fuzdev/fuz_app/commit/fde8625))
  
  - every `argon2_password_deps` hash and verify waits behind one process-wide `WorkGate` (`argon2_permit_count`: a permit per core, fewer than libuv's thread pool; `ARGON2_QUEUE_PER_PERMIT` waiters per permit, `ARGON2_WAIT_MAX_MS`); a caller past either is answered the flat 503 `service_unavailable`, charges no rate-limit bucket, and writes no audit row
  - `verify_password` answers `false` for a stored hash naming other than Argon2id v19 at the OWASP cost with a 32-byte digest (`has_production_params`), before any Argon2 work
  - new `http/service_unavailable.ts`: `ServiceUnavailableError`, `is_service_unavailable_error`, `log_service_unavailable`; the route catch, `onError`, and the RPC core answer the 503 on either kind of unavailability
- feat: `cell_delete` of a cell-backed scope tears the scope down — its grants revoked and its offers superseded, `scope_destroyed` ([921c1bc](https://github.com/fuzdev/fuz_app/commit/921c1bc))
  
  - deleting a cell whose kind a registered scope kind's `ScopeKindMeta.cell_kind` names revokes every active grant at the cell and supersedes every pending offer there in the delete's transaction (`query_role_grant_revoke_for_scope`, reason `scope_destroyed`, `revoked_by` the deleter), for every consumer, with no opt-out. It writes a `role_grant_revoke` row per grant (the revokee as target, metadata `{role, role_grant_id, scope_id, reason}`) and a `role_grant_offer_supersede` row per offer (`cause_id` the cell) ahead of the `cell_delete` row. No notifications and no connection closes. The delete is not recursive: a scope cell beneath the deleted one keeps its grants. A kind whose `exists` is hand-written over cells, with no `cell_kind`, gets no teardown
  - break: `create_cell_actions(deps, {roles})` takes the role registry, the one `create_all_cell_actions` already takes, which now passes it to both
  - `create_cell_scope_kind(cell_kind, options?)` returns the whole `ScopeKindMeta` (`{exists, cell_kind}`, plus an optional `description`); `ScopeKindMeta.cell_kind`, `cell_kind_is_scope(roles, cell_kind)` (`auth/grant_scope.ts`), `emit_scope_teardown_audits` (`auth/role_grant_offer_actions.ts`, the teardown's audit rows, for a consumer's own teardown too) and `ROLE_GRANT_SCOPE_DESTROYED_REASON` (`auth/role_schema.ts`)
  - `query_role_grant_revoke_for_scope` locks the grants at its scope in id order and returns them in id order
- break: cell moderation becomes review, bound to a content revision: an admitted contribution's content changes only through a reviewed proposal, and every verdict is a recorded decision ([165aa10](https://github.com/fuzdev/fuz_app/commit/165aa10))
  
  - break: the `fuz_cell` namespace is rewritten in place — a database migrated by an earlier release re-bootstraps its cell tables (no data migration)
  - break: the column `cell.moderation` is `cell.review_state`, with the values `pending` / `admitted` / `rejected` (`approved` is `admitted`); `CellJson.moderation` is `review_state`, the `cell_list` filter `moderation` is `review_state`, `CellModeration` is `CellReviewState`, `db/cell_moderation.ts` is `db/cell_review.ts`, `CELL_MODERATION_*` are `CELL_REVIEW_*`, `cell_moderation_admits_audience(_sql)` / `cell_moderation_is_stewardable(_sql)` are `cell_review_admits_audience(_sql)` / `cell_review_is_stewardable(_sql)`, `query_cell_set_moderation` is `query_cell_set_review_state`
  - break: `cell_moderate` is `cell_review` (`CellModerateInput` / `Output` / `cell_moderate_action_spec` → `CellReviewInput` / `Output` / `cell_review_action_spec`), taking `{cell_id, verdict: 'admit' | 'reject', expected_revision, reason?}` in place of `moderation: 'approved' | 'rejected'` (`CellModerationDecision` is `CellReviewVerdict`, `auth/cell_proposal_schema.ts`) — `expected_revision` required, 409 `cell_review_stale` when the cell's revision moved; reason `cell_moderate_forbidden` → `cell_review_forbidden`; the audit event type `cell_moderate` is `cell_review`, and its metadata is `{cell_id, root_id, verdict, decision_id, revision, review_state}`
  - break: admission no longer publishes: `cell_review` never writes `visibility` (an approval set it `public`), and a gated create keeps the visibility asked for (it was born `private`)
  - break: the create authorizer is the contribution authorizer: `authorize_create` is `authorize_contribution`, `CellCreateAuthorize` / `CellCreateAuthorizeInput` / `CellCreateVerdict` are `CellContributionAuthorize` / `CellContributionAuthorizeInput` / `CellContributionVerdict` (`auth/cell_contribution_authorize.ts`); the input carries `op: 'create' | 'edit'`, the verdict's `moderation_required` is `review_required`
  - break: `cell_grant_create`'s refusal on an unreviewed-for-audience contribution is reason `cell_grant_unadmitted` (was `cell_grant_unapproved`)
  - break: on an admitted contribution, a content write (`cell_update` with `data`, `cell_field_set` / `_delete`, `cell_item_insert` / `_move` / `_delete`) the authorizer's `op: 'edit'` verdict gates — review required, or refused — is staged on the caller's open `cell_proposal` rather than applied (a `visibility` in the same `cell_update` patch applies at once); global admins and the root's manager write directly. A content write re-checks `can_edit_cell` on the locked row. The field and item outputs make `field` / `item` optional and add an optional `proposal`; a staged delete answers `deleted: false`; `cell_update`'s output adds an optional `proposal`. The audit rows of a staged write carry `proposal_id`, and a staged delete's omits `target_id` / `child_id`
  - feat: an `editor` grant reads and edits a pending contribution (a `viewer` grant still doesn't read it), in `can_view_cell` and its SQL twin alike
  - feat: `cell.revision`, the content version — `+ 1` per applied content write and once per applied proposal, whose bump stamps `updated_by` (the author) and `updated_at` whatever its ops touched; `CellJson.revision`
  - feat: `cell_proposal_list`, `cell_proposal_withdraw` and `cell_proposal_review` (`{proposal_id, verdict, expected_revision, reason?}`): admitting replays a proposal's ops as its author — who must still edit the cell, else 409 `cell_proposal_author_forbidden` with the proposal left open — in one transaction with one revision bump; reasons `cell_proposal_not_found`, `cell_proposal_not_open`, `cell_proposal_stale`, `cell_proposal_base_stale`, `cell_proposal_conflict` (with `op_index` / `op_reason`), `cell_proposal_ops_limit` (`CELL_PROPOSAL_OPS_MAX`)
  - feat: `cell_review_decision`, the append-only verdict record (stamped by the insert's `clock_timestamp()`; an outcome reads the new decision as the latest whatever the clock gave it), and `cell_review_list` to read it — `decided_by` is shown to a reviewer of the root and to global admins, `null` to everyone else
  - break: reviewers are pseudonymous to whom they review: a review-state write no longer stamps `cell.updated_by`, and `cell_audit_list` answers `actor_id: null` on `cell_review` / `cell_proposal_review` rows unless the caller reviews under the cell's root or is a global admin
  - break: `cell_review` and `cell_proposal_review` outputs carry `cell` only when the caller can view it or the steward rule admits it (a takedown leaves the cell rejected, which the steward rule reads) — `CellReviewOutput.cell` and `CellProposalReviewOutput.cell` are optional
  - feat: `CellContributionAuthorize.review_outcome`, the seam deciding what a target's decisions add up to (default `cell_review_outcome`: the latest verdict), over the decisions at the target's current revision only; a quorum rule counts distinct accounts, at the current revision
  - feat: `cell_review_authority` (`auth/cell_steward.ts`), the one root-authority check `cell_review` and `cell_proposal_review` share — the root's manager decides any contribution under it, a narrowed admitted one included
  - break: `CellActionDeps` (and so `AllCellActionDeps`), `CellProposalActionDeps`, `CellFieldActionDeps` and `CellItemActionDeps` take `authorize_contribution` as a required `CellContributionAuthorize | undefined` — a mount with no authorizer passes `authorize_contribution: undefined`, and one built without naming it is a type error
  - `cell_proposal` and `cell_review_decision` join `NON_DELETABLE_TABLES`; the audit event types `cell_proposal_review` and `cell_proposal_withdraw` join `cell_audit_events`
- break: `DaemonTokenState` loses `previous_token` and `rotated_at` — one daemon token per process, no rotation window, and `validate_daemon_token` accepts `current_token` alone; drop both fields from any `DaemonTokenState` literal ([480b88d](https://github.com/fuzdev/fuz_app/commit/480b88d))
- break: `cell` and `cell_grant` join `NON_DELETABLE_TABLES`: the db-admin row `DELETE` answers them 400 `table_not_deletable` and their table detail reports `deletable: false`, since a raw row delete hard-deletes past `cell_delete`'s scope lock and writes no `cell_delete` or `cell_grant_revoke` row — delete through those actions ([e7ec8a8](https://github.com/fuzdev/fuz_app/commit/e7ec8a8))
- feat: scoped role grants and offers must name a scope kind the role applies at and a scope that exists, checked by the spine whatever `authorize` decides ([d757ca4](https://github.com/fuzdev/fuz_app/commit/d757ca4))
  
  - `role_grant_offer_create` and `role_grant_assign` refuse a `scope_kind` no registry declares, or one the role's `applicable_scope_kinds` doesn't list (any kind, for a role listing none), with 400 `role_grant_scope_kind_not_applicable`, before the `authorize` callback and any read
  - both refuse a scope its kind's `exists` resolver denies with 404 `role_grant_scope_not_found`, after `authorize` admits the grant, under the scope lock; a caller `authorize` refuses never learns whether the scope exists
  - `role_grant_offer_accept` refuses a pending offer whose scope no longer exists with 404 `role_grant_scope_not_found` (audited, left pending), and one at a kind its role no longer lists as its grantor no longer authorizing it (403 `role_grant_offer_not_authorized`); a grant revoke supersedes the revokee's outgoing offers at a dead scope, and a resolver that throws during that re-check aborts the revoke
  - `create_cell_scope_kind(cell_kind, options?)` (`auth/grant_scope.ts`) is the `ScopeKindMeta` of a kind whose scopes are live cells of one `kind` (`query_cell_live_of_kind`)
  - break: `ScopeKindMeta.exists` is required — `(deps, scope_id) => Promise<boolean>`, reading through the request's transaction
  - break: `RoleSpec.applicable_scope_kinds` is enforced, no longer informative: a role that may be granted at a scope must list its kind, and `create_role_registry` throws when a role lists a kind and no `scope_kinds` registry is passed
  - break: `RoleRegistry` carries `scope_kinds`, and `create_offer_grantor_check` takes `roles: RoleRegistry` in place of `role_specs`; `OfferGrantorCheck` gains `scope_exists`. `builtin_role_registry` is the builtins-only registry
  - break: the scoped cross suites (`role_grant_participation`, `role_grant_offer_notification_ws`, `ws_role_gated`, `cell_grant_steward`, `actor_search`) and the spine's `actor_search` id seeder make a live scope per test through `create_scope` (default `create_spine_space_scope`, a `space` cell through `cell_create`); a backend scoping at another kind passes its own `create_scope`. `role_grant_participation` adds a scope-teardown case (`delete_scope`, skipped for a backend with its own `create_scope` and no `delete_scope`)
  - a backend that runs `role_grant_participation` with no scope kind (a builtin conferral role, or `scope_kind: null`) and declares its skips by name adds `… > a scope's delete revokes its {role} grants and supersedes its offers (scope_destroyed)` beside the scoped-assign one
  - consumers: a role granted at a scope lists its kind (`applicable_scope_kinds`), and `create_role_registry` takes a `scope_kinds` registry whose kinds carry `exists` — a classroom row read, or `create_cell_scope_kind('space')` for cell-backed spaces
- break: the context account is `AccountRow` (`{id, username}`, twin of the Rust `fuz_auth::AccountRow`) on `ResolvedAuth`, `RequestContext` and `RequestActorContext`, on every transport and credential leg, and in `build_request_context`, `apply_authorization_phase` and `get_public_account`; `query_account_by_id` projects `id, username` only, so no route or action handler holds the password hash — read more of the account with `query_account_summary` or the full-row reads ([9844261](https://github.com/fuzdev/fuz_app/commit/9844261))
  break: `Account` loses `password_hash`, and no account read returns it (`query_create_account`, `query_create_account_with_actor`, `query_account_by_username`, `query_account_by_email`, the admin listing)
  break: `query_account_by_username_or_email` is replaced by `query_account_with_password_hash(deps, username_or_email)` → `AccountWithPasswordHash` (`{id, username, password_hash}`), the login lookup: one case-insensitive username-or-email query over live accounts, the Rust twin's
  feat: `query_account_summary(deps, account_id)` → `SessionAccount` of a live account, what `GET /status` and `account_verify` now read (twin of the Rust `query_account_summary`); `GET /status` no longer answers from a preset request context without that read
  break: `testing/entities.ts`'s `create_test_account` builds an `AccountRow` (`TestAccountOverrides` takes `id` and `username`), and `create_test_resolved_auth`'s `account` is an `AccountRow`
  break: `seed_dev_account`, `create_test_account_with_credentials` (and so `_testing_reset`'s `extra_accounts`) and `create_test_account_with_actor` refuse a username containing `@`: these paths skip the `Username` grammar, and an `@` username could equal another account's email in the login lookup
  feat: `assert_username_not_email_shaped(username)` in `primitive_schemas.ts`, the guard those paths share
- fix: an actor-targeted offer is declined only by its target actor, an expired one not at all, and `cell_list {ids: []}` matches nothing ([376bb2e](https://github.com/fuzdev/fuz_app/commit/376bb2e))
  
  - `role_grant_offer_decline` refuses a sibling actor on the recipient account with 403 `role_grant_offer_actor_mismatch`, as accept does, and leaves the offer pending; a terminal offer still answers terminal first. Matches the Rust spine.
  - `role_grant_offer_decline` refuses a pending offer past `expires_at` with 400 `role_grant_offer_expired`, as accept does; the order is accept's: terminal, expired, then the actor mismatch
  - `RoleGrantOfferInbox` disables accept and decline on a row targeted to another of the account's actors (`RoleGrantOffersState.is_for_another_actor`)
  - break: `query_role_grant_offer_decline(deps, input)` takes a `DeclineOfferInput` (`{offer_id, to_account_id, actor_id, reason}`) in place of its positional arguments, and throws `RoleGrantOfferExpiredError` and `RoleGrantOfferActorMismatchError`
  - `cell_list` with an empty `ids` list answers an empty page; it was read as no filter, every visible cell, where the Rust spine answered none

### Patch Changes

- fix: the per-account login limiter keys each use in a space of its own (`auth/account_rate_keys.ts`): a login's resolved account, a missed login's submitted identifier, and `POST /password`, so failed logins against a username no longer block its owner's password change, and a miss submitting an account's id no longer charges that account's bucket; `docs/security.md` §Account lockout names the lockout trade-off ([09db06e](https://github.com/fuzdev/fuz_app/commit/09db06e))
- fix: `cell_delete` takes the cell's scope lock, so a grant racing a cell scope's delete commits first or sees the cell gone ([05c3523](https://github.com/fuzdev/fuz_app/commit/05c3523))
  
  - `cell_delete` takes `query_scope_lock_exclusive(cell_id)` after its edit gate, before its row: a `role_grant_assign` or `role_grant_offer_create` at a cell-backed scope (`create_cell_scope_kind`) either commits before the delete or waits for it and is refused 404 `role_grant_scope_not_found`, and a `role_grant_offer_accept` there that waits for it finds its offer superseded by the teardown and is refused 400 `role_grant_offer_terminal`; one that committed first is ended by the delete, which tears the scope down
- fix: the body limit's streamed `413` carries `Connection: close`, as its header refusals do ([0c352b7](https://github.com/fuzdev/fuz_app/commit/0c352b7))
  
  - a body with no declared length (or one beside `Transfer-Encoding`) refused once past the cap answered without the close, so `@hono/node-server` drained the rest of the body and kept the connection alive when it arrived within the adapter's drain bound, and closed it only once that bound ran out otherwise

## 0.193.2

### Patch Changes

- fix: `NON_DELETABLE_TABLES` adds `role_grant_offer` and `invite`, so the db-admin browser refuses a row delete there with 400 `table_not_deletable`; retract or delete through `role_grant_offer_retract` and `invite_delete`, which write their audit rows and notify the offer's recipient, and keep an accepted offer as the provenance of its grant ([f17bfc6](https://github.com/fuzdev/fuz_app/commit/f17bfc6))

## 0.193.1

### Patch Changes

- fix: `NON_DELETABLE_TABLES` adds `actor` and `role_grant`, so the db-admin browser refuses a row delete there with 400 `table_not_deletable`; revoke through `role_grant_revoke` and `account_delete`, which keep the keeper and last-admin guards and the revocation event ([4d15922](https://github.com/fuzdev/fuz_app/commit/4d15922))
- fix: a REST handler that throws `rate_limited` with a `data.retry_after` answers `Retry-After: ceil(retry_after)`, as a returned `route_fail` and the RPC 429 do ([4135527](https://github.com/fuzdev/fuz_app/commit/4135527))
- fix: signup reads `open_signup` again inside its transaction when the read before the hash found it open, so turning open signup off governs a signup already waiting on its hash: it needs a matching invite (403 `no_matching_invite` without one) ([ce2e221](https://github.com/fuzdev/fuz_app/commit/ce2e221))
- feat: every SSE response answers `X-Accel-Buffering: no` (`SSE_RESPONSE_HEADERS`), so an nginx in front passes events on unbuffered with no stream-specific location; `SseTransport` exposes the response `headers`, and the cross-process `sse_round_trip` suite asserts the header on every backend ([a449cb5](https://github.com/fuzdev/fuz_app/commit/a449cb5))

## 0.193.0

### Minor Changes

- break: `describe_spine_cross_suites` requires `id_seeders` and `id_seeding_skips` and runs the seeded-foreign id runner (`testing/cross_backend/id_seeding.ts`): each masked id field must answer a real row the caller can't reach exactly as it answers a nil id; the spine's seeders (`SPINE_ID_SEEDERS`) are inherited, and the `actor_search` reach suite reads its scopes from a backend's own `actor_search` seeder's world ([cd3bc9d](https://github.com/fuzdev/fuz_app/commit/cd3bc9d))

### Patch Changes

- fix: the pglet and PGlite adapters refuse a transaction a swallowed statement error aborted, as the pg adapter does, instead of resolving it as committed ([972c4bb](https://github.com/fuzdev/fuz_app/commit/972c4bb))
- feat: an HTTP RPC `rate_limited` refusal (`POST` and `GET`) answers `Retry-After: ceil(data.retry_after)`, as REST's 429 does (`jsonrpc_error_http_headers`), and the `ws_action_rate_limit` cross suite asserts it on every HTTP refusal, so a backend whose RPC 429 lacks it fails there ([78d7fbf](https://github.com/fuzdev/fuz_app/commit/78d7fbf))

## 0.192.0

### Minor Changes

- feat: `action_method_rate_limits` gives an action method a rate budget of its own, stacked on its class's ([2c68305](https://github.com/fuzdev/fuz_app/commit/2c68305))
  
  - feat: `AppServerOptions.action_method_rate_limits` maps a method to `RateLimiterOptions` or a `RateLimiter`. The budget is charged after the class limiters, keyed as the spec's class keys (the client IP's /64 for `'ip'`, the account id for `'account'` and `'mutation'`); a refusal on any axis records nothing on the others, and is the class refusal's `rate_limited` 429 with `retry_after`. Options build no limiter under `rate_limiters: 'disabled_for_testing'`; an instance is used as given
  - feat: assembly throws on a budget naming a method no RPC or WS endpoint mounts, on a spec with no `rate_limit` class or `'both'`, or on a method its endpoints mount with specs of different classes
  - break: `AppServerContext`, `PerformActionDeps`, `CreateRpcEndpointOptions` and `RegisterActionWsOptions` require `action_method_rate_limiters` (`ReadonlyMap<string, RateLimiter>`; pass `new Map()` for none); on `AppServerContext` it holds the resolved budgets
  - feat: the cross-backend action rate-limit suite takes `method_max_attempts`, and the backend configs `action_method_rate_limit_max_attempts` (`FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS`, on `cell_get`)
- feat: `cell_audit_list` pages, so newer rows naming a cell no longer push its older rows out of reach ([2c3e0dd](https://github.com/fuzdev/fuz_app/commit/2c3e0dd))
  
  - feat: `cell_audit_list` takes optional `limit` (an integer from 1 to `CELL_AUDIT_LIST_LIMIT_MAX`, 200; default `CELL_AUDIT_LIST_LIMIT_DEFAULT`, 50) and `seq_before` (an exclusive keyset cursor on `seq`, a safe integer at least 1). The output is unchanged, newest first; page on with the last event's `seq`. An out-of-range or `null` value, or an unknown key, is `invalid_params`, checked before the manage gate
  - break: `CELL_AUDIT_LIST_EVENTS_MAX` is renamed `CELL_AUDIT_LIST_LIMIT_DEFAULT`. To migrate: rename the import
  - break: `cell_audit_list` declares `rate_limit: 'account'`, so past the per-account action budget (`default_action_account_rate_limit`) it answers 429
  - break: `CellAuditListOptions.before` (`db/cell_audit_queries.ts`) is renamed `seq_before`
- fix: `cell_grant_create` refuses an actor principal that is missing or deleted with 404 `actor not found` ([81421ee](https://github.com/fuzdev/fuz_app/commit/81421ee))
  
  - fix: a grant to an actor that doesn't exist answered 500; it is now `not_found` with the message `actor not found` and no `data`, after the manage gate, so a non-manager still gets the `cell_not_found` mask
  - break: a grant to a tombstoned actor, or to an actor of a deleted account, succeeded and is now refused the same way, so no grant waits to wake on an undelete. A grant to a deleted owner's actor is now this refusal rather than `cell_grant_principal_is_owner`, and a consumer's `authorize_grant_create` only sees live actors
  - fix: the grant holds its grantee's account row `FOR SHARE` until it commits, so an account delete in flight is waited for and refuses the grant, and one arriving later waits for it
  - feat: `query_account_lock_live_parties` and `LockedParties` (`auth/account_queries.ts`) lock the live account rows of a write's parties, named by account or by actor, in one statement in id order, then read their actors under the lock; `query_role_grant_offer_create`, `query_create_invite` and `role_grant_assign` take their account locks through it, with unchanged answers
  - test: `describe_cell_relations_cross_tests` gains a case that needs the keeper's `account_delete` and an admin managing an orphaned cell; consumers running it with non-admin roots must exclude it
- fix: `cell_item_move` answers a slot whose child the caller can't view as an empty slot ([76ddd1b](https://github.com/fuzdev/fuz_app/commit/76ddd1b))
  
  - fix: an editor of a parent could move a slot holding a child they can't view and read that child's id in the answer; the move now reaches only the slots the forward `cell_item_list` shows the caller, so such a slot answers exactly as an empty one: 404 `cell_item not found`, reason `cell_not_found`, whether `new_position` is free or taken
  - break: a slot whose child is tombstoned is no longer movable, by anyone, admins included; it was already absent from `cell_item_list`
  - break: `query_cell_item_move` (`db/cell_item_queries.ts`) takes a `CellViewer` second, as the list queries do. To migrate: pass `cell_viewer_from_auth(auth)`, or `CELL_VIEWER_UNRESTRICTED` for a server-side move that filters nothing
  - test: `describe_cell_relations_cross_tests` gains a case where non-admin accounts create root cells, `item move reaches listed slots only: a hidden-child slot answers as an empty slot`; consumers running it with non-admin roots refused must exclude it
- break: the session cookie name must start with `__Host-`, and the default is `__Host-fuz_session` ([b817339](https://github.com/fuzdev/fuz_app/commit/b817339))
  
  - break: `create_app_server` throws on a `session_cookie_name` that does not start with `__Host-` (`HOST_COOKIE_PREFIX`): `session cookie name "<name>" must start with "__Host-": the session cookie is host-only (Secure, Path=/, no Domain)`. A browser stores a `__Host-` cookie only from a secure origin, with `Secure`, `Path=/` and no `Domain`, so no other host, a sibling subdomain included, can set or shadow it. The fixed attributes already qualify. To migrate: prefix your name (`my_session` → `__Host-my_session`), here and in the Rust server's constant. Users log in once more, and the old cookie is ignored until it expires
  - break: `SESSION_COOKIE_NAME` is `__Host-fuz_session` (was `fuz_session`), and so is the `cookie_name` default of the cross-backend configs in `testing/cross_backend/default_backend_configs.ts`
  - break: test helpers that assemble a server throw the same way, e.g. `create_test_app` given a `session_cookie_name` without the prefix
  - feat: export `HOST_COOKIE_PREFIX` from `auth/session_cookie.ts`
- feat: every id field an action takes declares how its access is checked, held by the id-access census ([ecf28ce](https://github.com/fuzdev/fuz_app/commit/ecf28ce))
  
  - feat: `id_access.ts` — `IdAccess` (`view`, `edit`, `manage`, `member`, `own` by `account` / `actor` / `connection`, `self_or_admin`, `admin` by `role` / `field`, `target`, `public`, `bound` to another field, `delegated`, `possession`), declared with `meta(field, {id_access})` at the object entry naming the field; `IdAccessGrain`, `IdAccessAdminGate`, `ID_ACCESS_TOKEN_REGEX`, `IdAccessToken`, `id_access_token` (`own:account`, `bound:cord_id`), `IdAccessOverride`, `ACTING_ID_ACCESS`, `IdAccessDetection`, `IdAccessField`, `find_id_access_fields` (a uuid, a hash, an API token id, or a string named `id`, `ids`, `*_id` or `*_ids`), `id_access_field_is_declared` and `id_access_column`. A spec module that declares one imports `import type {} from '@fuzdev/fuz_app/id_access.ts';`
  - feat: `testing/cross_backend/id_access_census.ts` — `check_id_access_census` / `assert_id_access_census` over request-response specs (`IdAccessCensusSpec`, `IdAccessCensusOptions`) with `exemptions` and `overrides` tables, `SPINE_ID_ACCESS_EXEMPTIONS` (empty), `ID_ACCESS_CENSUS_SKIPPED_PREFIX`, and `DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES` for a mounting that keeps the default role-grant offer predicate. `admin:role` needs an admin-gated method: at least one role, every one `admin` or `keeper`
  - feat: every spine spec's id fields declare their kind; the manifest's `id_access` column carries them, and the action-manifest diff reports `id_access_differs`
  - feat: `room_watch`'s input is `RoomWatchInput`, the same wire shape as `RoomIdInput`, which `room_leave` and `room_unwatch` keep
  - feat: `ID_ACCESS_CENSUS_TITLE` and `ID_ACCESS_CENSUS_TEST_NAME` in `testing/cross_backend/spine_suites.ts`
  - fix: the app-surface writer strips `$schema`, `default` and `id_access` by JSON Schema keyword, so a property literally named `default` (or `$schema`) stays in `properties` (before, it was dropped while `required` still listed it), and `const`, `enum` and `examples` values are copied as written
  - break: `describe_spine_cross_suites` requires `id_access_exemptions` and `id_access_overrides` (`{}` declares none) and registers the census over the specs of the mounted RPC surface (`rpc_endpoints` and `live_rpc_endpoints`). To migrate: declare `id_access` on your own specs' id fields, pass an exemption with its reason for one that names no row, and pass `DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES` (or your predicate's kinds) for the spine's `delegated` fields you mount; the census fails until each is declared
  - break: `ActionManifestEntry` requires `id_access`, so a Rust backend on an older fuz, or an older fuz_app parsing a newer backend, fails `capture_action_manifest`
- feat: an admin's revoke sticks against self-service, a role can be revoked with another, and an offer carries its grantor's authority ([f5030e5](https://github.com/fuzdev/fuz_app/commit/f5030e5))
  
  - feat: `self_service_role_set` refuses to enable a role (403 `role_self_service_revoked`, `ERROR_ROLE_SELF_SERVICE_REVOKED`, message `role was revoked by an admin`) while an actor outside the account has revoked the account's global grant of it and no one outside the account has granted it since (`query_account_global_role_revoke_stands`). An expiry and the account's own disable never stick; `role_grant_assign` or an accepted admin offer clears it. Each refusal writes a `role_grant_create` failure row (`self_service: true`, `reason`), whose metadata schema gains `reason`. The check reads the provenance stamps `revoked_by` and `granted_by`, and it reads history: an account that re-enabled a role after an admin's revoke before this release keeps it until its next disable, after which the revoke sticks
  - feat: `RoleSpec.revoked_with` names the role a role is revoked with: an admin's `role_grant_revoke` of an actor's global grant of that role revokes the actor's grants of the declaring role at any scope, in the same transaction, each audited as its own `role_grant_revoke` (`reason` `role_grant_revoked_with`, `ROLE_GRANT_REVOKED_WITH_REASON`; `cause_id` the anchor grant, declared on the metadata schema) and told to the revokee. A self-service disable never cascades. `create_role_registry` throws on an anchor that is unregistered, the role itself, or itself revoked with another role. New: `list_roles_revoked_with`, `query_role_grant_list_unrevoked_for_actor_roles`
  - feat: an offer carries its grantor's authority. `role_grant_offer_accept` re-runs the offer rules against the grantor's current grants for every role, not only an unscoped `admin` offer, and refuses an offer its grantor can no longer confer (403 `role_grant_offer_not_authorized`, `the offer's grantor can no longer confer this role`, a `role_grant_offer_accept` failure row; the offer stays pending), so an offer made under a grant that has since expired or been revoked confers nothing. The accept takes the grantor's account row `FOR SHARE` for every offer
  - break: a grant revoke (`role_grant_revoke`, the self-service disable, `query_revoke_role_grant`) no longer supersedes every pending offer the revokee's actor made, only those its remaining grants no longer authorize; an offer another kept grant authorizes stays pending. Account removal still supersedes every offer
  - break: `RoleGrantOfferActionOptions.reauthorize` (default `authorize`) is the re-check both run, so a mounting with offers made off the create verb gives one that admits them. `SelfServiceRoleActionsOptions` takes the same `authorize` and `reauthorize`, which its disable's revoke runs; a mounting with a custom `authorize` passes it there too, or the disable's re-check is admin-only
  - break: `SelfServiceRoleActionsOptions.roles` is required (and the options argument with it): the disable's re-check reads the registry, and without it would judge app-role offers against the builtins alone and end them. `eligible_roles` is always checked against it
  - break: `query_accept_offer(deps, input, check)` and `query_revoke_role_grant(deps, check, role_grant_id, actor_id, revoked_by, reason?)` take an `OfferGrantorCheck` (`admits(offer)`, and `admits_with(grantor, offer)` over a grantor context the caller read once — a revoke judging all of its revokee's offers), built per request by `create_offer_grantor_check(ctx, options)` with `OfferGrantorCheckOptions` (`{reauthorize, role_specs, log}`). The accept throws `RoleGrantOfferGrantorNotAuthorizedError` for a refused grantor; `BuiltinOfferRefusal` loses `'grantor_not_authorized'`. New: `admin_offer_authorize` (the default `authorize`), `query_offer_grantor_context`
  - break: `query_account_lock_for_offer_accept(deps, recipient_id, grantor_id)` takes the grantor's account as a required `string`; every accept locks it
  - fix: an admin's revoke of a global grant with `revoked_with` dependents locks every offer it and its cascade supersede in one id-ordered statement first (`query_role_grant_offer_lock_for_revoke_cascade`), so it can't deadlock with a scope teardown at a dependent's scope
  - test: the spine binaries mount `self_service_role_set` and register `participant_lead` (revoked with `participant`) and `volunteer` (admin and self-service); `describe_self_service_role_cross_tests` holds the twins to the refusal and the cascade
- feat: a revocation's connection closes run when its commit step fails, since a commit with no answer may have landed ([6999416](https://github.com/fuzdev/fuz_app/commit/6999416))
  
  - feat: `TransactionCommitError` (`db/db.ts`, the driver's error as `cause`) and `is_transaction_commit_error`, recognized across copies of fuz_app. The pg, PGlite and pglet adapters throw it when the commit step fails: the `COMMIT` rejects, refused or unanswered. A `COMMIT` PostgreSQL answers with `ROLLBACK` (a swallowed statement error) still throws a plain error. A throw from the transaction callback is never wrapped; one a transaction inside the callback threw is rewrapped as a plain error (`to_transaction_callback_error`), so it can't pass for the outer commit's
  - feat: `dispatch_with_post_commit_rollback` keeps the closes queued through `queue_connection_close` when the dispatch throws a `TransactionCommitError`, and discards every other effect; a handler throw still discards all of them. It takes optional `options: DispatchWithPostCommitRollbackOptions` (`{log, label}`) and warns `commit failed: closing the revocation's connections anyway` there. `emit_revocation_close` queues such a close; a close queued through a raw `emit_after_commit` thunk is discarded with the rest
  - feat: `POST /logout`, `POST /password`, and a `POST /login` whose session cap evicts close their session's, account's, or evicted sessions' connections on a failed commit step, then answer the same 500
  - break: an error from the commit step reaches a caller wrapped in a `TransactionCommitError`. `pg_error_code`, and so `is_pg_timeout` and `is_pg_unique_violation`, read through to its `cause`; code that reads `.code` off a caught commit error directly reads `err.cause` instead. The thrown error's name and message changed too (`TransactionCommitError: transaction commit failed: …`), for code matching error text

## 0.191.0

### Minor Changes

- break: bound inbound JSON by a token pre-scan and in-flight byte budgets, as the Rust spine does ([2e4e65c](https://github.com/fuzdev/fuz_app/commit/2e4e65c))
  
  - break: a JSON message past `MAX_JSON_TOKENS` (16,384 `{`, `[`, strings, numbers and literals) is refused before it is parsed, with the answer an unparseable one gets: `parse_error` on `POST /rpc` and a WebSocket frame, `invalid_params` on `GET /rpc` `?params=`, `invalid_json_body` on a REST body
  - break: each message is charged its bytes plus `JSON_TOKEN_HEAP_BYTES` (256) per token against one per-server budget of `INBOUND_BYTES_BUDGET_PER_PROCESS` (128 MiB), shared by the WebSocket endpoints, `/rpc` and REST bodies, and held until the response; past it `/rpc` answers 503 `service_unavailable` `server busy` (id null on `POST`), a REST body 503 `{"error":"service_unavailable"}`, and a WebSocket request `queue_overflow` `too many request bytes in flight on this server`
  - break: a WebSocket holds at most `max(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, one message's worst charge)` (16 MiB at the default cap) in flight; past it a request is answered `queue_overflow` `too many request bytes in flight on this connection` and the socket stays open
  - break: `create_app_server` throws on a `max_body_size`, and `register_action_ws` on a `max_message_bytes`, whose one message could be charged past the process budget
  - break: `apply_route_specs`'s options and their `inbound_budget`, and `register_action_ws`'s `inbound_budget`, are required — one `InboundBytesBudget` per server, so a hand mount can't multiply the process cap. To migrate: pass the server's budget (`AppServerContext.inbound_budget`), or in a test `new InboundBytesBudget()`
  - break: `AppServerContext` has a required `inbound_budget`, and `WsSocketEndpoint` required `inbound_budget` and `inbound_bytes_per_connection`. To migrate: add them where you build one
  - break: `JsonBodyResult`'s refusal carries `refusal: 'invalid_json' | 'server_busy'`; `JsonBodyRequest` reads `arrayBuffer` in place of `text` (a body is charged its raw bytes); and `read_json_body` throws on a request `apply_route_specs` didn't bind (`bind_inbound_json_budget`). To migrate: read bodies through the route pipeline (`RouteContext.read_json_body`)
  - break: a body with two leading BOMs is `invalid_json_body` on Node, as on Rust (one BOM is dropped, as the Fetch spec decodes; Node's `text()` dropped both)
  - break: on an actor route, a body the budget can't hold answers the 503 in the authorization phase, not `actor_required`
  - feat: `http/inbound_budget.ts` (`InboundBytesBudget`, `inbound_charge`, `inbound_charge_max`, `inbound_bytes_budget_per_connection`, `assert_inbound_cap_fits_process_budget`, the constants), `count_json_tokens`, `json_text_charge`, `admit_request_json_text`, `INBOUND_BUDGET_EXHAUSTED_MESSAGE`, `WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE`, `WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE`
  - test: `SERDE_REFUSED_PARAMS_JSON` gains a past-the-token-cap entry (left out of the `GET` envelope cases, whose URL a server's header limit would refuse first), and `describe_ws_inbound_dispatch_cross_tests` a per-socket byte-budget case (`max_message_bytes` option)
- break: a per-account login success budget, and audit-log retention in the auth cleanup ([23505b3](https://github.com/fuzdev/fuz_app/commit/23505b3))
  
  - feat: `default_login_success_rate_limit` (30 / 15 min) and the `login_success_rate_limiter` option on `AppServerOptions` and field on `AppServerContext`. `POST /login` reserves a slot keyed by the account's id before the password verify and records it only when a session is minted, so a wrong password never charges it; a full bucket answers 429 `rate_limit_exceeded` with `Retry-After`, a right password included. Nothing resets it, and the failure bucket still resets on success
  - break: `create_account_route_specs` requires `login_success_rate_limiter` on `AccountRouteOptions`. To migrate: pass `ctx.login_success_rate_limiter` (or `null` to disable)
  - break: `AppServerContext` has a required `login_success_rate_limiter`. To migrate: add it where you build one (`null` in a stub)
  - break: `describe_rate_limiting_tests` adds a success-budget group, which needs the account routes to pass `ctx.login_success_rate_limiter`
  - break: `AuthCleanupSchedule` is `{every_ms, audit_retention} | 'off'`, and `start_auth_cleanup` and `run_auth_cleanup(deps, {audit_retention})` take a required `audit_retention`. To migrate: pass `audit_retention: default_audit_retention` beside `every_ms`
  - feat: each auth cleanup pass deletes audit rows past their outcome's retention (`AuditRetention`, `default_audit_retention`: failures 90 days, successes 365), cut off by the database clock, in batches of `AUDIT_RETENTION_BATCH_SIZE` (1000), oldest first, and at most `AUDIT_RETENTION_MAX_BATCHES_PER_PASS` (10) per outcome per pass. Each day count is an integer from 1 to `AUDIT_RETENTION_MAX_DAYS` (36500), checked on every entry path. `AuthCleanupResult` gains `expired_audit_rows`; `cleanup_expired_audit_log` runs the sweep alone
  - break: the first pass after upgrading deletes failure rows older than 90 days and success rows older than 365 days. To keep that history: export it first, or pass a longer `audit_retention`
  - break: `query_audit_log_cleanup_before` is deleted. To migrate: `query_audit_log_delete_expired(deps, outcome, max_age_days, limit)`, or the scheduled sweep
  - feat: the `audit_log_retention_index` auth migration adds `idx_audit_log_outcome_created_at` on `audit_log (outcome, created_at)`. Its plain `CREATE INDEX` holds a SHARE lock on `audit_log` until the migration chain commits, blocking audit inserts, logins included. For a large log or a live shared database, first run `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_outcome_created_at ON audit_log (outcome, created_at)` out of band and check that `pg_index.indisvalid` is true for it; the migration is then a no-op
  - test: `describe_login_security_cross_tests` covers the success budget: the full budget then a 429 with `Retry-After`, wrong passwords left uncharged, and a wrong password at a full bucket answering 429
- break: a `'mutation'` rate class on the cell writes, `account` on the revokes, and a rate census in `describe_spine_cross_suites` ([8d362ba](https://github.com/fuzdev/fuz_app/commit/8d362ba))
  
  - feat: `RateLimitKey` gains `'mutation'`, charged by the action dispatchers to a third per-account limiter, `action_mutation_rate_limiter` (`AppServerOptions`, `AppServerContext`; default `default_action_mutation_rate_limit`, 2400 / 15 min). Like `'account'`, a spec declaring it needs `auth.account: 'required'`
  - break: `cell_update`, `cell_delete`, `cell_grant_create`, `cell_grant_revoke`, `cell_field_set`, `cell_field_delete`, `cell_item_insert`, `cell_item_move` and `cell_item_delete` declare `rate_limit: 'mutation'`; `account_session_revoke`, `account_session_revoke_all`, `account_token_revoke`, `role_grant_offer_decline` and `role_grant_offer_retract` declare `rate_limit: 'account'`. Each is refused 429 past its budget, and the action manifest reports the class
  - break: `create_rpc_endpoint`, `register_action_ws` and `perform_action`'s deps take a required `action_mutation_rate_limiter`. To migrate: pass `null`, or the server's (`AppServerContext.action_mutation_rate_limiter`)
  - break: `describe_spine_cross_suites` takes a required `rate_limit_exemptions` (method → reason, `{}` for none) and runs a rate census over the backend's live action manifest: every method with side effects or callable without an account (`auth.account` `'none'` or `'optional'`), `_testing_*` aside, declares a `rate_limit` or is exempted with a reason; a stale entry, or one repeating `SPINE_RATE_LIMIT_EXEMPTIONS`, fails. On a backend not declaring `_testing_action_manifest` the census is a gated skip, declared in `expected_skips` by `RATE_LIMIT_CENSUS_TEST_PATH`. To migrate: give your unclassed side-effecting specs a class (`'mutation'` for content writes), and list the rest with their reasons
  - break: `describe_ws_action_rate_limit_cross_tests` drives `cell_update` on the mutation budget, beside `cell_create` on the account one. A test binary honoring `FUZ_ACTION_RATE_LIMIT_ENABLED` / `FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS` must build `action_mutation_rate_limiter` under that cap too (fuz_forge's `resolve_testing_action_rate_limiters`). To migrate: build it as you build the account limiter and pass it to `create_app_server`
  - feat: `testing/cross_backend/rate_limit_census.ts` — `SPINE_RATE_LIMIT_EXEMPTIONS`, `check_rate_limit_census`, `assert_rate_limit_census`, `rate_limit_census_requires_class`

## 0.190.0

### Minor Changes

- break: a non-admin `actor_search` reaches only scopes its account holds an active grant on ([3b92ca6](https://github.com/fuzdev/fuz_app/commit/3b92ca6))
  
  - break: `actor_search` drops a non-admin's `scope_ids` on which no active actor of its account holds an active grant (any role), where it used to list any named scope's members; naming only such scopes answers `[]`. To migrate: nothing, unless a caller searches a scope it holds no grant on
  - break: `actor_search`'s `scope_ids` only narrows: a non-admin omitting it searches every scope its account holds a grant on (it was refused; `ERROR_ACTOR_SEARCH_SCOPE_REQUIRED` is gone), and an empty list matches no one, for an admin too (it was everyone). To migrate: omit `scope_ids` where an admin passed `[]`
  - break: `actor_search` refuses more than `ACTOR_SEARCH_SCOPE_IDS_MAX` `scope_ids` with `invalid_params`
  - break: `query_actor_search` takes `reach: ActorSearchReach` in place of `scope_ids`, so an empty list no longer means everyone. To migrate: `{kind: 'all'}` for the unbounded search, `{kind: 'scopes', scope_ids}` for a trusted list, `{kind: 'held_scopes', account_id, scope_ids?}` to limit it to what the account holds
  - feat: `actor_search` cross-backend suite (`describe_actor_search_cross_tests`), run by `describe_spine_cross_suites`. To migrate: a backend mounting no `actor_search` adds `actor_search: '<reason>'` to its `exclude`, and one whose `suite_roles.conferral` is a builtin role declares its skipped cases in `expected_skips`; one whose conferral role is global-only passes `overrides: {actor_search: {role, scope_kind}}` naming a scopable admin-grantable role, or `{scope_kind: null}` and declares the skips
  - feat: export `DUMMY_HASH` from `auth/password_argon2.ts`
- break: bound every pooled Postgres session, and answer a timed-out statement 503 ([49b481c](https://github.com/fuzdev/fuz_app/commit/49b481c))
  
  - break: `create_pg_pool` sets `statement_timeout` 30 s, `lock_timeout` 10 s and `idle_in_transaction_session_timeout` 30 s (`session_timeouts` overrides them), and throws on a URL that sets one. To migrate: remove the parameter from the URL, and don't wait inside a transaction
  - break: a statement ended by a timeout, a cancel or `NOWAIT` (`57014`, `55P03`) answers 503 `service_unavailable` where it answered 500
  - break: the server logs `database unavailable:` where it logged `pool checkout failed:`. To migrate: update a test that expects the old text
  - feat: `is_pg_timeout` and `is_db_unavailable_error`
  - fix: the migration runner is exempt from the limits, but for a 60 s lock wait
- break: `ctx.request_client` is `undefined` in a `side_effects: true` action ([1d19149](https://github.com/fuzdev/fuz_app/commit/1d19149))
  
  - break: a WebSocket handler that runs in a transaction no longer gets `ctx.request_client`, which could hold the transaction open while its client was silent. To migrate: ask the client from a `side_effects: false` action
- break: `SetupLogger` requires `warn`; feat: `seed_dev_account` warns when it leaves bootstrap closed with no live keeper or admin ([851e569](https://github.com/fuzdev/fuz_app/commit/851e569))
  
  - break: `SetupLogger` has a required `warn(msg)`, which `default_setup_logger` writes to `console.warn` as `  [warn] msg`. To migrate: add `warn` to a hand-written `SetupLogger`
  - feat: `seed_dev_account` logs one `warn` when its transaction commits a database that is bootstrapped (the seed flips `bootstrap_lock`) with no live holder of the global `keeper` role, of the global `admin` role, or of both, naming each missing role. Bootstrap then refuses, so nothing will grant it; the line says to seed an account with `roles: ['keeper', 'admin']` or reset the database

### Patch Changes

- feat: `declare_skips(reason, paths)` in `testing/cross_backend/declared_skips.ts` ([a4e47fa](https://github.com/fuzdev/fuz_app/commit/a4e47fa))
  
  - feat: `declare_skips(reason, paths)` (`testing/cross_backend/declared_skips.ts`) — each test name path mapped to one reason, the entries an `expected_skips` spreads in per cause. To migrate: replace a local `declare_skips` helper in `spine_suites.cross.test.ts` with the import
- feat: `SetupFlowLogger` and `default_setup_flow_logger` in `dev/setup.ts`, and the `create_recording_setup_flow_logger` test double in `testing/setup_logger_helpers.ts` ([fcfbf0a](https://github.com/fuzdev/fuz_app/commit/fcfbf0a))
  
  - feat: `SetupFlowLogger` extends `SetupLogger` with `print` (a plain line to stdout) and `print_error` (a plain line to stderr), the sink of a consumer's setup flow, passed to the `dev/setup.ts` helpers as their `SetupLogger` too; `default_setup_flow_logger` is `default_setup_logger` plus `console.log` and `console.error`
  - feat: `create_recording_setup_flow_logger()` (`testing/setup_logger_helpers.ts`) records each call as `[method, msg]` in `entries`, and `setup_flow_log_messages(log, method)` reads one method's messages. To migrate: a consumer with its own copy deletes its local `SetupFlowLogger` module and recorder, imports these, and renames `console_setup_flow_logger` → `default_setup_flow_logger` and `messages_of` → `setup_flow_log_messages`
- fix: `FrontendWebsocketClient.disconnect(code)` throws on a close code a browser refuses, before any state changes ([72715b1](https://github.com/fuzdev/fuz_app/commit/72715b1))
  
  - fix: `FrontendWebsocketClient.disconnect(code)` throws an `Error` for a `code` other than 1000 or an integer in 3000–4999, before it touches any state. A browser's `WebSocket.close` throws `InvalidAccessError` for such a code, and the client caught and logged it after dropping its listeners and recording the close, so the socket stayed open and untracked while the client read `closed`. To migrate: a caller passing another code (1001 going away, 1006, a code under 3000) passes 1000 or a 3000–4999 application code

## 0.189.0

### Minor Changes

- break: `create_pglet_wasm_factory` migrates once per `init_schema` and forks that base per `create()`, and the test apps and fixtures close the databases they create ([8fe8620](https://github.com/fuzdev/fuz_app/commit/8fe8620))
  
  - break: `create_pglet_wasm_factory` (the default `create_default_db_factory` driver) runs `init_schema` once per function, on a base shared by every pglet-wasm factory built with that function, and each `create()` returns a copy-on-write `fork()` of it, isolated from the base and every other fork. A `create()` no longer resets a shared instance, so two databases from it are independent. A fork stays in memory until `close(db)`, which closes it; a second close is a no-op, and closing a database the factory did not create throws. An `init_schema` that leaves a `BEGIN` open makes `create()` reject `25001`. `reset_public_schema` stays exported, but only `create_pglite_factory` calls it per `create()` now. To migrate: pair every `factory.create()` with `factory.close(db)` (`create_describe_db` already does), and hoist `init_schema` to module scope so factories share a base rather than each migrating its own
  - break: `TestAppServer.cleanup()` and the backend `create_test_app_server` builds without a `db` now close that database, so reading it after `cleanup` rejects. `create_test_app` closes it with the app, or, for an app built in a test, after the invariant check when the test finishes; a failed keeper bootstrap or `create_app_server` closes it before rethrowing. To migrate: read the database before `cleanup`, and for an app built in `beforeAll` run the check ahead of the close — `check_db_invariants_after_suite` inside the `afterAll` that calls `cleanup`; an `afterAll(cleanup)` that runs before `check_db_invariants_after_all`'s hook (vitest runs `afterAll` hooks in reverse registration order) now fails the check on a closed database
  - break: `TestFixture` gains `close()`: in-process it closes the test app and its database, cross-process it is a no-op. The shipped round-trip, RPC round-trip, data-exposure, middleware-gate and credential-deadline suites close their `beforeAll` fixture after its check. To migrate: a hand-built `TestFixture` adds `close`
  - feat: `check_db_invariants_and_close_after_all(get_fixture)` in `testing/db_invariants.ts` — one `afterAll` that checks a fixture, then closes it whatever the check found, a violation thrown ahead of a failing close; its body is `check_db_invariants_and_close(suite, fixture)`
  - feat: `testing/app_server.ts` exports `init_test_auth_schema`, the auth-only `init_schema` the shipped suites share, and `testing/close_after_error.ts` `close_after_error(close, error)`, which runs a close after a failure and rethrows it, aggregating a failing close after it
- break: the test surface shares the server's assembly, test apps and `describe_db` check audit drift and database invariants by default, one auth reset, and a static daemon-token file ([0f6b450](https://github.com/fuzdev/fuz_app/commit/0f6b450))
  
  - fix: `create_test_app_surface_spec` assembles through `assemble_app_surface` (`server/app_surface_assembly.ts`), the function `create_app_server` builds its routes, middleware list and surface with, so the two can't drift. It had no way to list the audit event specs a server with `audit_log_sse` lists, so a committed surface snapshot built from it misses them (fuz_forge's `auth_attack_surface.json`, whose server sets `audit_log_sse: true`, lists no events). To migrate: pass `audit_log_sse` as the server does, regenerate the snapshot, and review the added events. Two errors moved with the shared assembly: when several assembly misconfigurations meet, `create_app_server` now refuses a bad `transform_middleware` after resolving the daemon-token keeper, the endpoint auth-scope checks before a missing `upgrade_websocket`, and surface generation before the WS path checks; and the stub surface's refusal of a WS endpoint with no `allowed_origins` reads `assemble_app_surface:` where it read `create_test_app_surface_spec:` — a test matching either message updates it
  - feat: `create_test_app_surface_spec` takes `audit_log_sse` (a stub audit stream on the context, so `require_audit_sse` passes, and the audit event specs) and `post_route_middleware`, each its `AppServerOptions` namesake. To migrate: pass the same values both entry points get
  - feat: `create_stub_app_server_context(session_cookie_name, audit_sse?)` takes the context's `audit_sse` (default `null`)
  - break: `create_test_app` zero-checks the audit drift counters (`assert_no_audit_drift`) when the test that built the app finishes, resetting them at the test's first app, so every suite over apps built in its tests gets the check without `install_audit_drift_guard`. To migrate: a test that fails an audit write or writes a success row outside a transaction on purpose resets the counter once it has asserted it (`reset_audit_write_failures`, `reset_audit_success_outside_transaction` and kin); any other newly failing test has a real drift to fix
  - feat: `reset_audit_drift_counters()` (`testing/audit_drift_guard.ts`) — reset every counter the drift check reads
  - break: `describe_db` over a truncate list holding `account` restores the auth singleton rows between tests (`app_settings` defaults, `bootstrap_lock` unset), so a test that opens signup no longer leaks into the next, and holds each test to the database invariants (`assert_db_invariants`) when it finishes — all but `account_without_bootstrap` (`DESCRIBE_DB_DEFAULT_INVARIANT_EXCLUSIONS`: query-level suites write accounts without the spine's bootstrap; `include_db_invariants` checks it after all), and none for a test that built a `create_test_app` app on the suite's database, whose own check with the test's exclusions runs instead. To migrate: a suite whose tests write other rows the spine never would — a tombstone by query — passes `describe_db(name, fn, {exclude_db_invariants: {[invariant]: reason}})`; a test that relied on the lock or `open_signup` carrying over sets them itself
  - feat: `reset_auth_singletons(db)` and `reset_auth_state(db)` (`testing/db.ts`) — the one auth reset: `describe_db`, `create_test_app_server` on a supplied `db`, and the `_testing_reset` backdoor all run it
  - break: `auth_truncate_tables` lists `role_grant_offer` first, an order a `DELETE` per table runs in. To migrate: nothing, unless a consumer read the list's order
  - break: `create_test_app_server` on a supplied `db` also unsets `bootstrap_lock` before the keeper bootstrap sets it again
  - feat: `create_test_account_with_credentials` and `bootstrap_test_keeper` return `api_token_id` (`TestAccountCredentials`) and take `api_token_scope` (default `token_scope_full()`); `TestAppServer` carries `api_token_id`, and `TestApp.create_account` returns a `TestAppAccount` with `api_token_id` and takes `api_token_scope`. To migrate: drop a test's `SELECT … FROM api_token ORDER BY created_at DESC LIMIT 1` lookup and raw scope `UPDATE` for these (fuz_forge's `scoped_token_helpers.ts`)
  - break: `testing/daemon_token_rotation.ts` is replaced by `testing/daemon_token_file.ts`: `create_daemon_token_file(runtime, deps, token_path)` writes one static token at mode `0600` and returns `{state, stop}`, its `stop` removing the file (a file already gone counts as removed; any other failure rejects) and safe to call twice. Rotation is gone (`start_daemon_token_rotation`, `DaemonTokenRotation`, `DaemonTokenRotationOptions`, `DEFAULT_ROTATION_INTERVAL_MS`): both callers pinned it never to rotate, and a rotation's write could recreate the file after `stop` removed it. To migrate: `create_daemon_token_file(runtime, {db}, token_path)` in place of `start_daemon_token_rotation(runtime, {db}, {token_path, rotation_interval_ms}, log)`, and the type `DaemonTokenFile` for `DaemonTokenRotation` (fuz_forge's `app_assembly.ts`)
- break: `describe_spine_cross_suites` requires `expected_skips`; feat: action-spec registry invariants, frontend test doubles, the cross gate, a Cargo-binary shorthand and the unit DB guard ship from `testing/` ([2a8f4cb](https://github.com/fuzdev/fuz_app/commit/2a8f4cb))
  
  - break: `describe_spine_cross_suites`' `expected_skips` is required, and a call without it throws, so its closing `check_declared_skips` always runs: a gated skip nobody declared (a capability flipped by mistake, a suite gating on a new flag) fails the run. To migrate: pass `expected_skips: {}` when the backend owes none; when the check then fails, add each skip it names, by the name path in the message, with its reason. `register_spine_suites` takes it optional (`SpineSuiteRegistrationOptions`)
  - feat: `describe_action_spec_invariants({specs, method_enum?, collections?})` (`testing/action_spec_invariants.ts`) — the registry invariants every consumer copied: methods unique, the generated `ActionMethod` naming exactly the specs' methods, the generated `ActionSpecs` holding exactly the specs, and every input accepting `{}` also accepting `undefined` (the `empty_input_handler_guarded` inputs exempt, and held to accepting `{}` and refusing `undefined`). To migrate: replace a hand-copied `action_spec_input_invariants.test.ts`, the method-enum and collection checks of `action_collections.test.ts` / `action_specs.test.ts`, and a "methods unique" test with one call over the registry the frontend client carries
  - feat: `create_stub_api<TApi>(methods)` and `rpc_error(reason, code?)` (`testing/stub_api.ts`) — a stub API holding only the methods a test supplies, throwing `create_stub_api: unexpected call to '<name>'` on any other (`then`, `toJSON` and symbol keys read `undefined`), and the error a `ThrowingApi` call throws for a refusal (`data: {reason}`, `code` default `forbidden`). To migrate: replace a local `stub_api` / `rpc_error` pair, or a partial object cast to the API type
  - feat: `MockWebSocket` and `install_mock_websocket()` (`testing/mock_websocket.ts`) — a `WebSocket` the test plays the server for, swapped in as `globalThis.WebSocket` with a per-install record of the sockets constructed and a `restore()`; as a browser's, `close(code, reason)` leaves it `CLOSING` and fires no close event until the test fires one, and throws an `InvalidAccessError` `DOMException` for a code other than 1000 or 3000–4999. To migrate: replace a local mock socket class; a fake that re-encodes `FrontendWebsocketClient`'s close-code rules can run the real client over it instead
  - feat: `to_rpc_call_error(error)` (`actions/rpc_client.ts`) — the `Error` `create_throwing_api` throws for a JSON-RPC error, now one function
  - feat: `cross_backend_enabled(env?)` and `FUZ_TEST_CROSS_BACKEND_ENV` (`testing/cross_backend/make_cross_backend_project.ts`) — the cross-project gate: `FUZ_TEST_CROSS_BACKEND=1` on, unset, empty or `0` off, any other value throws. To migrate: in `vite.config.ts`, replace `process.env.FUZ_TEST_CROSS_BACKEND ? … : []` (or `!!process.env…`, under which `0` turned the projects on) with `cross_backend_enabled() ? … : []`
  - feat: `create_cross_backend_global_setup`'s `cargo_binaries` — by backend name, a `CargoBinaryOptions` that builds the binary before the spawn and provisions its `pglet_server` database from the same workspace and profile; a name in it and in `databases` or `before_spawn` throws. To migrate: replace `databases: {rust: BIN}` (or a separate `*_PGLET_SERVER` const) plus `before_spawn: {rust: () => prepare_cargo_binary(BIN)}` with `cargo_binaries: {rust: BIN}`, one entry per backend name
  - break: `CrossBackendGlobalSetupDeps` gains a required `prepare_cargo_binary`. To migrate: a caller building its own deps for `create_cross_backend_global_setup` adds `prepare_cargo_binary` (`testing/cross_backend/cargo_binary.ts`'s, or a recording fake)
  - feat: `install_unit_db_guard()` (`testing/db.ts`) — refuses the default database factory in a unit project, so a test opening a database without the `.db.test.ts` suffix fails naming the fix. To migrate: call it from the unit project's `setupFiles` module
  - break: the `skip_methods` of `create_rpc_envelope_cases`, `generate_rpc_auth_conformance_cases` and `describe_rpc_adversarial_cross_tests` throw on an entry naming no method — on the endpoint, on the declared or live endpoints, or at the RPC path declared or live-mounted, respectively. To migrate: delete the entries the error names
- break: testing skip lists refuse entries that name nothing, `create_test_context` grants no role by default, and suites report missing subjects as skips ([c3d90f7](https://github.com/fuzdev/fuz_app/commit/c3d90f7))
  
  - break: `describe_round_trip_validation`'s `skip_routes`, `describe_rpc_round_trip_tests`' `skip_methods`, `describe_data_exposure_tests`' `skip_routes` (and the `skip_routes` of `assert_output_schemas_no_sensitive_fields` / `assert_non_admin_schemas_no_admin_fields`), and the adversarial suites' `skip_routes` (`describe_standard_attack_surface_tests`, `describe_adversarial_auth` / `_input` / `_404`) throw at collection on an entry naming no route, method or output on the surface; the round trip's `skip_routes` also throws on a `raw_body` route, which it skips itself. To migrate: delete the entries the error names — the cross-backend `round_trip_skip_routes`, `rpc_skip_methods` and `data_exposure_skip_routes` forward to these
  - break: `create_route_skip_filter(owner, skip_routes, routes)` takes the suite name and the surface's routes, and throws on an entry naming none of them. `assert_skip_entries_known` (`testing/integration_helpers.ts`) is the shared check
  - break: `create_test_context()` (`testing/entities.ts`) grants no role by default — it granted `admin`. To migrate: pass `[{role: ROLE_ADMIN}]` where a test needs the admin role
  - break: `create_test_request_context` (`testing/auth_apps.ts`) is removed. To migrate: `create_test_context(role ? [{role}] : [])`. Its context carried ids `acc_1` / `act_1` / `perm_1` and username `testuser`; `create_test_context` carries `create_test_account` / `create_test_actor` / `create_test_role_grant`'s defaults (`acct-test` / `actor-test` / `role-grant-test`, username `test_user`). The contexts built from it moved with it: `create_auth_test_apps`' apps (and the adversarial and RPC attack-surface suites over them), and the role-only contexts of `create_ws_test_harness` and `create_fake_hono_context`. A test asserting one of those ids or the username updates it
  - break: removed exports — the `BootstrapTestKeeperOptions` alias (use `CreateTestAccountWithCredentialsOptions`), `create_bearer_auth_mocks` (use `describe_bearer_auth_cases` / `create_bearer_auth_test_app`), `TEST_SUITE_NAME_LENGTH_MAX`, `format_migration_tracker_diffs` (use `assert_migration_trackers_equal`), `RPC_ENVELOPE_PROBE_ID`, `RPC_NON_OBJECT_PARAMS`, `SSE_FRAME_READ_TIMEOUT_MS`, `RAW_WS_OPCODE_CLOSE`
  - fix: with no RPC endpoints, `describe_rpc_attack_surface_tests` registers one skipped test naming the reason (it registered nothing); `describe_rpc_round_trip_tests`' POST and GET tests register as skipped, named with the reason, when they have no method to drive; and both round trips' "declared success fixtures" test registers as skipped (`… (no success_fixtures declared)`) without fixtures, where it passed empty
  - fix: a shipped suite test whose subject is missing reports a skip with its reason instead of passing without asserting — the round trip's `raw_body` and `skip_routes` routes (skipped tests named `… (reason)`) and a route answering an SSE stream, the integration suite's signup invite tests without signup or `invite_create`, the audit suite's signup test without signup, and the admin suite's audit-completeness test without the login, logout or password route
  - fix: `describe_sse_route_tests` opens the stream and revokes the sessions of one principal (`pick_sse_route_principal`); a session-only route was opened as the authed account and the keeper's sessions revoked. Its `trigger({account})` now receives that authed account for a session-only route, where it received the keeper's
  - break: `describe_sse_route_tests` opens a route admitting both the daemon token and a session with a session, and throws on a route opened by the daemon token alone or with no credential while `assert_closes_on_revoke` is left `true` — no session revoke closes that stream, so the test could not pass. To migrate: set `assert_closes_on_revoke: false` on such a route
  - feat: `pick_sse_route_principal(label, auth, assert_closes_on_revoke)` (`testing/sse_round_trip.ts`) — the principal the SSE suite opens a route as, and `test_or_skip(name, skip_reason, fn)` (`testing/integration_helpers.ts`), which registers a test or a skipped one named with its reason
  - fix: `describe_rate_limiting_tests` holds every login under the limit to the 401 `invalid_credentials` refusal (a 500 passed as "not limited"), and checks another client IP is not limited, unless `app_options.proxy` replaces the trusted loopback proxy
  - fix: `create_sse_frame_reader` clears its per-read timer, keeps a timed-out read in flight until a read consumes it (a second `read()` would have lost the chunk the first one took), so the stream stays usable after a timeout, consumes a chunk once when `read_frame` and `wait_for_close` run together, and `cancel()` releases the reader's lock
  - feat: `create_ws_waiters` (`testing/transports/ws_client.ts`) — the `wait_for` / `wait_for_close` state both `WsClient` impls share
  - fix: `create_noop_stub`'s `toJSON` answers `"[noop_stub:label]"`

## 0.188.0

### Minor Changes

- break: tests opt into PostgreSQL through `FUZ_TEST_POSTGRES_URL`, and cross-backend Rust backends run on a `pglet_server` of their own ([15a07fc](https://github.com/fuzdev/fuz_app/commit/15a07fc))
  
  - break: `FUZ_TEST_POSTGRES_URL` (`FUZ_TEST_POSTGRES_URL_ENV`, `testing/db.ts`), the variable the Rust spine's `fuz_testing` reads, replaces `TEST_DATABASE_URL`. It names a PostgreSQL server and a role with `CREATEDB`. Anyone still setting only `TEST_DATABASE_URL` silently loses the `pg` leg, which now skips. To migrate: rename the variable in CI and scripts; an old URL that names a database still works as the admin connection
  - break: `create_pg_factory(init_schema, postgres_url, {suite})` creates a database of its own per `create()` (`fuz_testing_<suite>_<pid>_<thread id>_<n>`, from `template0`; the prefix is the Rust spine's, the form differs by the thread id, which keeps names apart under a threads pool) and drops it `WITH (FORCE)` on `close()`; it no longer resets a database you name. `suite` is lowercase ASCII, digits and `_`, starting with a letter, at most `TEST_SUITE_NAME_LENGTH_MAX` (24) bytes. A role without `CREATEDB` fails saying so. A run killed before its `close()` leaves `fuz_testing_*` databases; drop them by that prefix. To migrate: `create_pg_factory(init_schema, process.env[FUZ_TEST_POSTGRES_URL_ENV], {suite: 'my_app'})`
  - feat: `testing/db.ts` adds `TEST_DATABASE_PREFIX`, `TEST_SUITE_NAME_LENGTH_MAX`, `create_test_postgres_database`, `drop_test_postgres_database` and `assert_test_database_name_part`, for a test that needs a scratch database of its own
  - break: a cross-backend Rust backend's database is provisioned by its global setup. `create_cross_backend_global_setup` replaces `ensure_databases` with `databases` (by backend name, the Cargo workspace and profile its `pglet_server` is built in, or `null` for PostgreSQL only), and its `configs` factories take the provisioned URL (`'memory://'` for a backend `databases` doesn't name). `create_dual_spawn_global_setup` takes `databases` per side (`DualSpawnDatabase`, `{name, pglet_server}`) and its `configs` factories take the URL the same way. `CrossBackendGlobalSetupDeps` is `{open_test_database, bootstrap_backend, postgres_url}`. To migrate: `databases: {rust: MY_CARGO_BINARY}` in place of `ensure_databases: true`, and a Rust config factory `(database_url) => …` that passes it on; delete the hardcoded test URL and any override variable
  - feat: `testing/cross_backend/test_database.ts` — `open_test_database({name, postgres_url, pglet_server_bin})` → `TestDatabase` (`{url, engine, empty(), close()}`): a native `pglet_server` of its own (`spawn_pglet_server`, `--port 0`, its process group killed on `close()` and at exit), or under `FUZ_TEST_POSTGRES_URL` a PostgreSQL database `fuz_testing_<repo>_<name>` (`to_test_database_name`) dropped if a killed run left it and again on `close()`; `pglet_server_bin: null` runs it only on PostgreSQL, failing naming the variable when it is unset. Also `empty_test_database(url)`, and `prepare_pglet_server_binary({workspace_dir, profile?, bin_override?})`, which builds `cargo build -p pglet_server --bin pglet_server` in the backend's own workspace unless `PGLET_SERVER_BIN` (`PGLET_SERVER_BIN_ENV`) names a prebuilt one
  - break: `make_default_rust_backend_config`'s `database_url` is the provisioned database, and `rust_spine_stub_backend_config` requires it. Removed: the `reset_db_on_startup` option on both (the builder no longer writes `FUZ_TESTING_RESET_DB_ON_STARTUP`; every database starts empty), `RUST_SPINE_STUB_DATABASE_URL_ENV` (`FUZ_TESTING_RUST_SPINE_STUB_DATABASE_URL`) and `RUST_SPINE_STUB_DEFAULT_DATABASE_URL`, and `to_shared_database_problems`' startup-reset check
  - break: `testing/cross_backend/postgres_database.ts` is removed (`ensure_database`, `ensure_database_for_url`, `empty_owned_database`, `is_postgres_url`, `POSTGRES_URL_PROTOCOLS`, `EnsureDatabaseDeps`, `EmptyOwnedDatabaseOptions`). `with_database_name` and `redact_database_url` move to `db/postgres_url.ts`. To migrate: a shared-database suite's `empty_database` is the `TestDatabase`'s `empty()`, or `empty_test_database(database_url)`
  - fix: `read_shared_database_snapshot` digests each table's rows client-side from every column cast to text, so the backend swap and both-live suites run on a `pglet_server`, which has no whole-row cast, `string_agg` or aggregate `ORDER BY`; the digest is now SHA-256 over the sorted rows
- break: `create_app_backend` refuses a database not at READ COMMITTED, before it migrates ([97f0baa](https://github.com/fuzdev/fuz_app/commit/97f0baa))
  
  - break: `create_app_backend` reads `current_setting('default_transaction_isolation')` once, after `create_db` and before any migration, and throws the new `TransactionIsolationError` (its `found` is the setting; the message names the required `read committed` and where the setting is changed) for anything else — `repeatable read`, `serializable`, and `read uncommitted`. The migration lock, the scope lock and the row-lock rules read after a lock and see a commit made during the wait only under READ COMMITTED, the Postgres default. pg, PGlite and pglet all answer the setting. To migrate: set `default_transaction_isolation` back to `read committed` wherever it was changed (postgresql.conf, `ALTER DATABASE ... SET`, `ALTER ROLE ... SET`). Twin of the Rust spine's guard
  - feat: `server/app_backend.ts` exports `ensure_read_committed`, `check_transaction_isolation`, `REQUIRED_TRANSACTION_ISOLATION` and `TransactionIsolationError`
- break: the backend swap and both-live suites share one order type, `SharedDatabaseOrder` ([eaf3efa](https://github.com/fuzdev/fuz_app/commit/eaf3efa))
  
  - break: `BackendSwapOrder` (`testing/cross_backend/backend_swap.ts`) and `BackendBothLiveOrder` (`testing/cross_backend/backend_both_live.ts`) are replaced by one `SharedDatabaseOrder` in `testing/cross_backend/shared_database_backends.ts`, the same shape (`label`, `first`, `second`). To migrate: import `SharedDatabaseOrder` from `testing/cross_backend/shared_database_backends.ts` in place of either old name

### Patch Changes

- feat: `baseline` takes an optional `log` (`BaselineOptions`) for the tolerated `schema_version` DDL race ([4cb10d2](https://github.com/fuzdev/fuz_app/commit/4cb10d2))
  
  `baseline(db, ns, names, options?)` logs a concurrent boot's `23505`, `42P07` or `42710` on the `schema_version` DDL at `debug` through `options.log`, with the line `run_migrations` logs through its own `log`; it was tolerated silently before. Callers passing nothing are unchanged. The Rust spine's `baseline` logs it too
- feat: `default_in_process_suite_options` takes `audit_factory`, `migration_namespaces` and `get_db` ([357ee0b](https://github.com/fuzdev/fuz_app/commit/357ee0b))
  
  `DefaultInProcessSuiteOptions` gains all three, passed to the `default_in_process_setup` it builds, so a suite needing the consumer's own audit config, tables beyond auth, or its own database no longer rebuilds the setup by hand. `get_db` is read on each `setup_test` call (pass `describe_db`'s), and is refused beside `migration_namespaces`
- fix: a failed migration lock throws `MigrationError` `migration-lock-failed` naming the namespace ([03d863c](https://github.com/fuzdev/fuz_app/commit/03d863c))
  
  `run_migrations` and `baseline` now wrap a failure of the namespace's advisory lock statement in a `MigrationError` of the new kind `migration-lock-failed`, with the namespace in its message and on `.namespace`, and the driver error as its `cause` (its SQLSTATE stays there); the raw driver error came through before. Twin of the Rust spine's `MigrationError::LockFailed`
- fix: a failed `ROLLBACK` no longer replaces the error that failed the transaction, and a lost Postgres connection no longer crashes the process ([f64e5b6](https://github.com/fuzdev/fuz_app/commit/f64e5b6))
  
  - fix: `Db.transaction` on pg rethrows the transaction's own error when its `ROLLBACK` fails too, as it does when the connection dies mid-transaction, and releases the client as broken so the pool destroys it; pg's generic "not queryable" error came through before, hiding a `MigrationError` or a route's own error. PGlite's transaction keeps the callback's error the same way when its native `ROLLBACK` fails
  - fix: a pg client that loses its connection, checked out by a transaction or idle in the pool, no longer emits an unheard `error` event, which Node threw as an uncaught exception and ended the process. The transaction fails with its statement's error; the pool drops the idle client and the next checkout connects a fresh one
  - feat: `create_db` and `create_pg_pool` take an optional `log`, where the pool reports at `warn` a lost connection, an idle client's or a transaction's, and a failed transaction `ROLLBACK`; `create_app_backend` passes its own. `DbCheckoutPool` carries it as `connection_log`

## 0.187.0

### Minor Changes

- feat: `describe_backend_both_live_tests`, two spines serving one database at once ([1b13765](https://github.com/fuzdev/fuz_app/commit/1b13765))
  
  - feat: `testing/cross_backend/backend_both_live.ts`: `describe_backend_both_live_tests({orders, database_url, empty_database, offer_role?, gated_ws_path?})` (`BackendBothLiveOrder`, `BackendBothLiveTestOptions`) runs, per order over an emptied database, the first backend's bootstrap and the second's boot over it, then both at once: a session logged out and one revoked by id, an API token revoked, a password changed and an account deleted on the second are refused on the first at once, each credential proven live on both first, and an offer the first made and the second accepted confers on the first; each revoke's changed tables are compared by content digest after both drain, and each test ends with both backends' invariant check. The per-process limits are pinned by name (`docs/security.md` § Single-Process Architecture), so a cross-process close or notification that lands within the watch window fails them: a socket on the first outlives the second's password change, logout and token revoke and keeps answering per-message calls; a role-gated socket outlives the second's role revoke and keeps receiving the account's pushes, while a per-message call needing the role is refused; an offer made on either notifies no socket on the other; and a second backend booted before the first's bootstrap keeps advertising bootstrap on `/status` until it restarts or a valid bootstrap attempt on it is refused by the database's lock, which closes its window, and resolves no keeper for its daemon token until it restarts. The configs must share what the swap's do.
  - feat: `testing/cross_backend/shared_database_backends.ts`, the pieces the swap and both-live suites share: `to_shared_database_problems` (the config checks), `read_shared_database_snapshot`, `SharedDatabaseSnapshot`, `SharedDatabaseTableContent`, `to_changed_tables`, `SHARED_DATABASE_BACKDOORS`, `LiveBackend`, `with_live_backend`, `teardown_live_backend`, `backend_transport`, `backend_rpc`, `backend_rpc_as`, `backend_daemon_rpc`, `drain_backend_effects`, `assert_backend_invariants`, `backend_post_json`, `BackendJsonAnswer`, `verified_account_id` and `passes_admin_gate`. `describe_backend_swap_tests` runs on them; its config refusals now read "no config sets `SECRET_FUZ_COOKIE_KEYS`" and "is not the shared database"
  - feat: `STANDALONE_CROSS_SUITES` names `backend_both_live`
- break: the `@fuzdev/pglet-wasm` peer floor is 0.2.1 ([c6327b0](https://github.com/fuzdev/fuz_app/commit/c6327b0))
  
  - break: `@fuzdev/pglet-wasm` (the `memory://` database and the default test database) needs `>=0.2.1`, which has `pg_advisory_xact_lock_shared`, the form the scope lock's writers take; on 0.2.0 a scoped grant or offer write fails as unsupported. Upgrade it beside fuz_app
- fix: `role_grant_assign` takes both parties' account rows, refusing a removed recipient or caller ([40b0729](https://github.com/fuzdev/fuz_app/commit/40b0729))
  
  `role_grant_assign` locks its recipient's and its caller's account rows in one statement, in id order (`query_account_lock_live_many`, `FOR SHARE`, the lock offer-create takes), after its authority gates and before it reads the recipient's actors. A recipient deleted or purged since is refused as a missing one — `not_found` (`account`), or `invalid_params` (`role_grant_offer_actor_account_mismatch`) when an actor was named — and a caller deleted or purged since its credential was read answers `unauthenticated` (`authentication_required`), now among the spec's `error_reasons`; neither writes an audit row. Before, an assign racing a delete of the recipient left a grant and a success row on the tombstone (back on an undelete), one racing a purge answered 500, and one by a caller removed after its credential was read still committed. A removal of either party still to commit waits for the assign. Twin of the Rust spine.
- fix: a scope's teardown and the writes into the scope take turns at a scope lock ([4b1a90d](https://github.com/fuzdev/fuz_app/commit/4b1a90d))
  
  - fix: `query_role_grant_revoke_for_scope` takes the scope's advisory lock exclusive as its first statement, and the scoped writes take it shared: `role_grant_offer_create` and `role_grant_assign` before the consumer's `authorize` callback runs, `query_role_grant_offer_create` and `query_create_role_grant` first thing, and `query_accept_offer` after its unlocked head read, before any row. Before, an offer or an assign authorized against a scope before or during its teardown could insert after the teardown committed, leaving a pending offer or a live grant at a dead scope. Now a callback that reads the scope reads it after any teardown that committed first and refuses the dead scope — the existing 403 `role_grant_offer_not_authorized` with its failure row — and a teardown that starts after a write waits for it, then revokes its grant or supersedes its offer. An accept of an offer at a torn-down scope waits and then answers `role_grant_offer_terminal`. Unscoped writes take nothing new. A consumer teardown must call `query_role_grant_revoke_for_scope` before it touches its scope row (or take `query_scope_lock_exclusive` first): one that locks the row first deadlocks with a callback that locks it, and one that deletes the row first leaves the window open. Twin of the Rust spine
  - feat: `auth/role_grant_queries.ts` exports `query_scope_lock_shared` (for a consumer path that reads its own scope row and then brings something into the scope: the lock, then the read), `query_scope_lock_exclusive`, `scope_advisory_lock_key` and `SCOPE_ADVISORY_LOCK_CLASS` (`fuzs`, the two-`int4` key's first half, reserved to scope locks)

### Patch Changes

- fix: concurrent boots over one database take turns migrating, TS and Rust alike ([58c78bb](https://github.com/fuzdev/fuz_app/commit/58c78bb))
  
  - fix: `run_migrations` and `baseline` take each namespace's advisory lock with `pg_advisory_xact_lock` at the top of its chain transaction, in place of a session `pg_advisory_lock` and `pg_advisory_unlock` sent through the pool, which could land on two different clients and leave the lock held on an idle one. The lock conflicts with the Rust spine's session lock on the same `bigint` key, so a TS and a Rust boot serialize too. A failed lock now fails the run rather than proceeding unlocked; pg, PGlite and pglet all take it
  - fix: the `schema_version` DDL tolerates a concurrent boot creating the table first (`23505`, `42P07` or `42710`, as the Rust runner does), logged at `debug` through the new optional `run_migrations` option `log` (`RunMigrationsOptions`); the losing boot exited before
  - fix: `namespace_lock_key`, now exported, hashes the namespace's UTF-8 bytes, as the Rust twin does; a namespace name outside ASCII hashed differently on the two spines

## 0.186.0

### Minor Changes

- break: `query_audit_log` logs its drift on an injected logger; the RPC attack-surface stubs answer schema-valid outputs ([9e5c4cb](https://github.com/fuzdev/fuz_app/commit/9e5c4cb))
  
  - break: `query_audit_log` takes `AuditLogQueryDeps` (`QueryDeps` plus `log`) and logs an unknown `event_type` or a metadata mismatch with `deps.log.error`, where it called `console.error`. `query_accept_offer`, which writes its audit rows through it, takes the same deps. A direct caller passes its logger: `query_audit_log({db, log}, input)`; `AuditEmitter` and the auth cleanup pass theirs
  - fix: the "correct auth passes" stubs `describe_rpc_attack_surface_tests` mounts answer a value generated to pass each action's output schema (`null` for a null output) instead of `null`, which failed every non-null output schema and logged a DEV output mismatch per action. An output the generator can't reach makes the stub throw, naming the action
- feat: a spawned test backend's output is kept, and its teardown fails on an error line no allowance names ([6ce6228](https://github.com/fuzdev/fuz_app/commit/6ce6228))
  
  - feat: `BackendConfig.log` (`{path, allow_errors}`): `spawn_backend` tees the child's stdout and stderr into `path`, and `teardown` rejects, listing the lines, on each error-level line (a fuz_util `Logger` error, a `tracing` `ERROR` event, or a Rust panic's first line) no `allow_errors` entry names, and on a log that failed to write. Each stream is written whole lines at a time, decoded across chunks. The Rust stub's stdout, which carries its `tracing` output, was discarded before
  - feat: `make_default_ts_backend_config` and `make_default_rust_backend_config` set it to `backend.log` under the backend's temp root, allowing `SPINE_CROSS_SUITE_BACKEND_ERRORS` (what the shipped cross suites provoke on purpose) and the new `log_allow_errors` option; `log_path: null` keeps no log. A consumer whose suites make its backend log other errors on purpose allows them there, or its cross run fails at teardown. A Rust spine's request tracing (`fuz_http::request_tracing_layer`) reports a 5xx at `WARN`, so a designed 5xx needs an allowance only for the error its cause logs, if it logs one
  - feat: `testing/cross_backend/backend_log.ts`: `BackendLogConfig`, `BackendLogAllowance`, `is_backend_error_line`, `find_unexpected_backend_errors`, `format_unexpected_backend_errors`, `with_backend_log_allowances`, `create_log_line_splitter`, `SPINE_CROSS_SUITE_BACKEND_ERRORS`
- feat: `describe_backend_swap_tests`, the one-database swap between two spines ([11d67e6](https://github.com/fuzdev/fuz_app/commit/11d67e6))
  
  - feat: `testing/cross_backend/backend_swap.ts`: `describe_backend_swap_tests({orders, database_url, empty_database, declined_role?})` runs, per order, a mint on the first backend (keeper bootstrap, a second keeper session and a keeper API token, invite, signup, login, a member API token, two pending offers), the second booting over that database — no migration applied and every table's content digest unchanged — honoring every credential, password and offer, then logging the keeper session out, revoking the keeper token, accepting one offer, declining the other and changing the member's password, and the first booting again and honoring each of those writes; each phase spawns and stops its own backend, and an `afterEach` tears down one a timed-out phase left running. Both configs must set the same `DATABASE_URL` (the exact `database_url` string), session cookie name and `SECRET_FUZ_COOKIE_KEYS`, keep `FUZ_TESTING_RESET_DB_ON_STARTUP` unset or a false stringbool, and declare `_testing_drain_effects` and `_testing_db_invariants`; the suite checks each first. `declined_role` defaults to `SPINE_PARTICIPANT_ROLE`, which a backend that doesn't register it overrides, and may not be `admin`
  - feat: `make_default_rust_backend_config` and `rust_spine_stub_backend_config` take `reset_db_on_startup` (default `true`); `false` writes `FUZ_TESTING_RESET_DB_ON_STARTUP=false`, so the binary boots over the database another backend left
- break: a throw after the request's `signal` aborted answers `request_cancelled` ([fe6c0ec](https://github.com/fuzdev/fuz_app/commit/fe6c0ec))
  
  - break: `perform_action` answers a throw that is no `ThrownJsonrpcError`, made once the request's `ctx.signal` has aborted (a WS `cancel`, the socket closing, an HTTP client gone), with `request_cancelled` (-32010, 499), in the authorization phase and the handler alike, where it logged `unhandled action handler error: …` at `error` and answered a masked `internal_error` (500). A throw that is the cancellation itself (the signal's reason, as `ctx.signal.throwIfAborted()` throws, or an `AbortError`) is logged at `debug`; any other throw after the abort may be a fault that landed after the cancel and is logged at `warn`. A test asserting the old error line or `internal_error` there drops it. A throw with the signal live is unchanged
  - fix: the Rust dispatcher answers a handler's `Err` as returned, so a Rust handler that bails with `internal_error` after a cancel still answers `internal_error` (logged where it is built); it traces an `Err` settled after its request was cancelled at `debug`
- break: `describe_data_exposure_tests`' 2xx sweep sends each public route as an authenticated account too, fails a non-public route's request whose credential didn't authenticate, and fails when it saw no data to check ([f2b03d3](https://github.com/fuzdev/fuz_app/commit/f2b03d3))
  
  - feat: a public route is swept anonymously and again as an authenticated account (a fresh account for a mutation) — a public route may answer an authenticated caller with more, as the status route names the account, and before only its anonymous answer was checked
  - fix: a mutation sent as the authed principal runs on a fresh account (`round_trip_uses_fresh_account`, the round trip's rule), so one that ends its session (`POST /logout`) no longer leaves every later authenticated route sent on a revoked session
  - break: a non-public route's request whose credential is refused as unauthenticated (`is_unauthenticated_refusal`: a 401 reading `authentication_required` or naming no reason) fails the test, naming the route and principal — before it was skipped as a non-2xx, so a dead credential left its route unchecked. A public route's 401 is its own answer and isn't read this way, on either pass
  - break: `all 2xx responses pass field blocklists` fails when no 2xx JSON response carried data (a key besides `ok` at any depth, what the blocklists walk). A sweep whose every request was refused or acknowledged with `{ok: true}` alone passed with nothing checked; a suite now failing this way has path params no route accepts (`param_values`) or nothing but acknowledgments to sweep
- break: the `expired_session` principal is a session that authenticated and then expired ([fe6c0ec](https://github.com/fuzdev/fuz_app/commit/fe6c0ec))
  
  - break: `TestFixture.mint_expired_session` mints a fresh account (`create_account`, so the keeper's credentials live on), proves its session authenticates (`assert_credential_authenticates`, which needs `account_verify` mounted) and expires it as `mint_expired_token` expires a token: `query_shorten_credential_expiry` to `EXPIRED_CREDENTIAL_SHORTEN_SECONDS`, then cross-process a wait of `EXPIRED_CREDENTIAL_WAIT_MS` (over `_testing_shorten_credential_expiry`, which the backend must mount) and in-process a backdate of the account's rows. It throws when the shorten rewrote no session. It minted a session row born expired with `_testing_mint_session`, so nothing showed the session had ever been live
  - break: the `expired_session` principal presents that account's cookie alone and carries no `actor_id`, like the other dead credentials: a conformance case binding `acting` to it throws
  - break: `EXPIRED_TOKEN_SHORTEN_SECONDS` and `EXPIRED_TOKEN_WAIT_MS` are renamed `EXPIRED_CREDENTIAL_SHORTEN_SECONDS` and `EXPIRED_CREDENTIAL_WAIT_MS`; `EXPIRED_SESSION_OFFSET_SECONDS` is removed. `_testing_mint_session` stays, for a dead session no wire path leaves
- break: the cross-process fetch transport refuses to send its jar's cookie beside a request's own credential, and the keeper's daemon-token transport carries no cookie ([b781c1c](https://github.com/fuzdev/fuz_app/commit/b781c1c))
  
  - break: `create_fetch_transport`'s transport throws when a request names `Authorization` or `X-Daemon-Token`, names no `Cookie`, and the jar holds a cookie. The jar's cookie rode along before, so a dead bearer or daemon token beside it authenticated as the jar's principal (the keeper, on the fixture's transport) and the refusal a test expected was never reached. Send such a request over a cookie-free transport (`fixture.fresh_transport()`), or pass `Cookie` explicitly to send both credentials on purpose
  - break: `BootstrappedBackendHandle.keeper_daemon_transport` is cookie-free: `bootstrap_backend`, `reconstruct_bootstrapped_handle` and the per-test fixture build it with no `initial_cookies`, so a daemon-token call carries that credential alone. A consumer building its own handle drops `initial_cookies` from that transport, as the `BootstrappedBackendHandle` example now does
- feat: `testing/logged_errors.ts`, a per-test gate that fails a test on an error it logs ([c5d8f6e](https://github.com/fuzdev/fuz_app/commit/c5d8f6e))
  
  - feat: `install_logged_error_gate(options?)`, called from a vitest `setupFiles` module, counts every `Logger.prototype.error` call (whatever the logger's level) and every `console.error`, and fails a test, once it ends, on an error it did not declare; an error logged outside any test fails the file
  - feat: `expect_logged_error(pattern)` declares an error the test provokes and asserts it was logged (refused in a concurrent test, whose errors go to the file); `allow_logged_error(pattern, reason)` tolerates one for a test, a `describe` or a file, with its reason, is refused in a concurrent test too, and is a no-op without the gate
  - feat: `LOGGED_ERROR_BANNERS`, the test-mode banners allowed everywhere; `options.allow` adds a consumer's own
- fix: `POST /password` verifies against the hash its session lives under, and writes only while that session lives ([cb5d4aa](https://github.com/fuzdev/fuz_app/commit/cb5d4aa))
  
  The password change reads the hash it verifies `current_password` against through its own session (`query_session_live_password_hash`), not off the credential leg's account row, so it never verifies against a later change's hash. Its transaction then takes the account row (`query_account_lock_live`) and reads the session again (`query_session_is_live`) before the conditional `UPDATE`. A change, a delete or a purge, or a logout or a session revoke of the session the change was made on, committed before that lock was granted, now makes it a lost race — `401 invalid_credentials`, charged to both login limiters, audited `concurrent_change` — an undelete since included. Before, a change landing between the leg's session and account reads made it verify against the new hash (a plain failure row for the old password, a committed change by the revoked session for the new one), and a delete then an undelete, or a logout, after the read let the revoked session's change commit. A session hash missing on the session-only route is now a 500 with an error log, as on `/logout`. Twin of the Rust spine.
- break: the `@fuzdev/pglet-wasm` peer floor is 0.2.0 ([ac3b855](https://github.com/fuzdev/fuz_app/commit/ac3b855))
  
  - break: `@fuzdev/pglet-wasm` (the `memory://` database and the default test database) needs `>=0.2.0`, which has `ALTER TABLE … DROP CONSTRAINT` and session-level advisory locks; upgrade it beside fuz_app
- break: provenance stamps carry no foreign key, and a purge takes an advisory lock in place of every admin's account row ([e9106c2](https://github.com/fuzdev/fuz_app/commit/e9106c2))
  
  - break: the `fuz_auth` migration `drop_provenance_stamp_foreign_keys`, appended (twinned by name and statements on the Rust spine), drops the foreign keys of `actor.updated_by` / `deleted_by` and `role_grant.granted_by` / `revoked_by` / `source_offer_id`. A stamp keeps the id it was written with after its actor or offer is purged, where `ON DELETE SET NULL` nulled it. A purge's cascade no longer writes other accounts' rows through a stamp, so an admin revoking a grant they granted, or an owner's first edit of their own cell, no longer deadlocks with that account's purge
  - break: the migration runs `ALTER TABLE … DROP CONSTRAINT`, which `@fuzdev/pglet-wasm` 0.1.x refuses (`0A000`): a database on pglet-wasm, the default test database among them, needs 0.2.0, the new peer floor
  - break: `fuz_cell`'s `full_cell_schema` is rewritten in place (pre-stable): `cell.updated_by` and `cell_grant.granted_by` carry no foreign key, so a cell grant by a purged granter is written rather than failing with `23503`. `cell.created_by` keeps its foreign key. A database that recorded `full_cell_schema` before keeps the two foreign keys — drop and re-bootstrap it, or, for a long-lived one, run by hand: `ALTER TABLE cell DROP CONSTRAINT IF EXISTS cell_updated_by_fkey; ALTER TABLE cell_grant DROP CONSTRAINT IF EXISTS cell_grant_granted_by_fkey;`
  - break: `query_account_lock_admins_for_purge` is removed. A purge takes `query_account_purge_advisory_lock` first — `pg_advisory_xact_lock` on `ACCOUNT_PURGE_ADVISORY_LOCK_KEY`, taken only by purges — so two purges whose cascades cross (offers between their accounts, accepted or declined, and invites each claimed) take turns, and a purge no longer locks every admin's account. A consumer calling the removed query (a test playing a purge) takes the advisory lock instead; one that relied on it holding the target's account row also calls `query_account_lock_for_purge`
  - fix: a purge and a delete run their keeper and last-admin guards again once they hold the target's row — the purge's `query_account_lock_for_purge`, the delete's `query_account_lock_live`, each taken after the first guard. Whether the target is an admin is read unlocked, and with no row of a non-admin target held before its own, an accept making it an admin could commit while the removal waited, and a revoke it let pass end every other admin — the removal then removed the last admin
- break: the conformance `scoped_token` principal proves its narrowed token authenticates as the keeper before any case is sent as it ([3579f8b](https://github.com/fuzdev/fuz_app/commit/3579f8b))
  
  - break: `resolve_conformance_principal`'s `scoped_token` mint checks the token alone on the method it admits (`SCOPED_TOKEN_ADMITTED_METHOD`) with `assert_credential_authenticates`, and throws naming `scoped_token` unless it answers as the fixture's keeper — as the revoked and expired credential mints do — so a refusal a case pins can only be the token's scope or channel. A token minted on another account passed every scope row before
  - break: the setup's `rpc_endpoints` must register `SCOPED_TOKEN_ADMITTED_METHOD` beside `account_token_create`; the principal throws at resolution when it doesn't
- fix: `self_service_role_set` refuses a removed account with the dead credential's 401 ([cb5d4aa](https://github.com/fuzdev/fuz_app/commit/cb5d4aa))
  
  `self_service_role_set` takes the caller's account row first (`query_account_lock_live`), as the token mint does: a toggle authorized before its account was deleted or purged answers `unauthenticated` (`authentication_required`) and writes nothing — before, an enable left a grant and a success row on the tombstone (back on an undelete), a disable revoked one, and an enable after a purge answered 500. A removal still to commit waits for the toggle. Both branches take it, the idempotent no-ops included, so a toggle now costs one row lock.
- break: the shared revocation table gains `account_session_revoke` of the caller's own session ([96e6a87](https://github.com/fuzdev/fuz_app/commit/96e6a87))
  
  - feat: `create_account_revocations` has an `account_session_revoke` row (`closes: 'session'`): the target lists its sessions, revokes the one its list marks current, and the WS and SSE round-trip suites each hold its close to the session's own connections, the account's bearer socket and a second session's connection staying open
  - break: a backend that closes nothing, or the whole account, on a revoke of the caller's own session now fails `describe_cross_process_ws_tests` and `describe_cross_process_sse_tests` on the new row
  - feat: `cross_session_revoke_current(fixture, rpc_path, account)` (`cross_backend/revocation_drivers.ts`), the row's driver, exported with the others
- break: an app `create_test_app` builds inside a test is closed when that test finishes, failing it on a give-up ([314a2fa](https://github.com/fuzdev/fuz_app/commit/314a2fa))
  
  - break: built in a test's body or a `beforeEach` — and so every in-process fixture `default_in_process_setup`'s `setup_test()` builds there — the app is closed when the test finishes, after its database invariant check, in one `onTestFinished` hook. The close fails the test when it gave up on work still in flight, unless the test already failed or closed the app itself. Apps built in a test were never closed unless the test called `cleanup`, so work left running went unseen. An app shared between tests must now be built in `beforeAll` (which registers nothing) and closed by its suite; one built in a test and reused by a later test answers 503 `service_unavailable` there
  - break: `create_test_app` throws when called inside a concurrent test (`describe.concurrent`, `test.concurrent`): vitest names whichever concurrent test started last as current, so the close at one test's finish would land on a sibling's app. Build a concurrent suite's app in `beforeAll` and close it in `afterAll`
  - break: `TestApp.server` is the assembled `AppServer` with its `close` wrapped to mark the app closed by the test, so the close at the test's finish leaves the outcome to the test — `server.close()` still resolves the `ShutdownDrainGivenUp` report. It is no longer the object `create_app_server` returned
  - fix: `describe_middleware_gate_tests` builds its in-process fixture in `beforeAll`, so it outlives each probe's test, and checks it against the database invariants once the probes are done
- break: `TestApp.cleanup` throws when its shutdown drain gave up, and resolves `void` ([20a40c9](https://github.com/fuzdev/fuz_app/commit/20a40c9))
  
  - break: `create_test_app`'s `cleanup` throws, naming the `ShutdownDrainGivenUp` report, when the server's `close` gave up on work still in flight — a request, WS message or audit write the test left running — and resolves `Promise<void>` otherwise. It resolved the report before, which no caller read, so a leak passed silently. A test that gives up on purpose reads the report from `test_app.server.close()`
  - feat: `TEST_SHUTDOWN_DRAIN_TIMEOUT_MS` (`testing/test_app.ts`), the shutdown drain bound `create_test_app` sets, under vitest's per-test timeout so a give-up fails as one rather than as a timeout; `app_options.shutdown_drain_timeout_ms` overrides it. The bound was `DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS`, longer than the timeout

### Patch Changes

- fix: the Bun test-server adapter finishes a request in flight on a clean shutdown ([8722c1a](https://github.com/fuzdev/fuz_app/commit/8722c1a))
  
  - fix: `create_bun_testing_adapter`'s `shutdown` awaits `server.stop(false)`, as the Node adapter awaits `server.close()`. It called `server.stop(true)` without awaiting it, which reset a request still in flight when the SIGTERM landed: the client got no response while the binary exited `0`, so teardown's exit check passed
  - fix: Bun 1.4.4 is the tested floor (was 1.4.3) — CI's `cross-ts` job pins it, since the clean shutdown that finishes a request in flight is verified on 1.4.4 only
- perf: the in-process `mint_expired_token` backdates rather than sleeps ([047a4d7](https://github.com/fuzdev/fuz_app/commit/047a4d7))
  
  - perf: `default_in_process_setup`'s `mint_expired_token` no longer waits `EXPIRED_TOKEN_WAIT_MS` for the shortened token to expire. Once the token is proven live and its expiry shortened, the account's session and token rows move back by that wait, every timestamp of each row, so `expires_at` stays after `created_at` and before the database's `NOW()`. The cross-process fixture still waits
- fix: a password change never lands on a deleted account ([1452a12](https://github.com/fuzdev/fuz_app/commit/1452a12))
  
  - fix: `query_update_account_password` matches only a live account (`deleted_at IS NULL`). A delete committing between `POST /password`'s authorization and its write left the tombstoned account's password changed and audited as a success; the route now answers 401 `invalid_credentials` and audits the failure as `concurrent_change`, as the Rust spine does
- fix: `create_stub_app_deps`'s `db` is a fresh `create_stub_db()` ([99ecf30](https://github.com/fuzdev/fuz_app/commit/99ecf30))
  
  - fix: the stub deps carried a shared no-op proxy as `db`, whose `transaction` resolved without calling its callback and whose `in_transaction` read truthy, so work on stub deps that opened a transaction (an auth cleanup pass) silently skipped its body. Each call now gets a `create_stub_db()`: the callback runs on a transaction-scoped stub, and the pool-level `Db` reads as outside a transaction
- fix: `create_test_app_from_specs` flushes each request's effects ([9e5c4cb](https://github.com/fuzdev/fuz_app/commit/9e5c4cb))
  
  - fix: the attack-surface apps (`create_test_app_from_specs`, `create_auth_test_apps`) set `pending_effects` and `post_commit_effects` and never drained them, so a handler's deferred effects never ran and its eager ones were left unawaited. Each request now flushes both before its response returns (`flush_request_effects`), as `create_test_app` with `await_pending_effects: true` does
  - fix: a "correct auth passes" failure of `describe_rpc_attack_surface_tests` names the response body, so a stub with no generated output says why
- fix: a spawned TS test backend logs at `warn` ([9fecfc5](https://github.com/fuzdev/fuz_app/commit/9fecfc5))
  
  - fix: `make_default_ts_backend_config` sets `PUBLIC_LOG_LEVEL` to the new `TS_BACKEND_LOG_LEVEL` (`'warn'`). The spawned binary inherits `VITEST`, under which fuz_util's default log level is `'off'`, so every `Logger` in a TS backend — the app's own included — stayed silent through a cross run and only `console` banners reached its output. Override it with `extra_env`
- fix: a malformed WebSocket frame is logged at `debug`, not `error` ([9e5c4cb](https://github.com/fuzdev/fuz_app/commit/9e5c4cb))
  
  - fix: the WS endpoint answers a frame that is no JSON (or JSON the spine refuses) `parse_error` and now logs it at `debug`. The frame is the client's to send, so an error-level line for it raised a production alarm on client input; the HTTP RPC endpoint and the Rust spine log nothing for one

## 0.185.0

### Minor Changes

- break: `auth_cleanup` is a required choice, and a shutdown that gives up surfaces in `AppServer.close`'s result and the test server's exit code ([dbd0d10](https://github.com/fuzdev/fuz_app/commit/dbd0d10))
  
  - break: `AppServerOptions.auth_cleanup` is required, an `AuthCleanupSchedule` (`auth/cleanup.ts`): `{every_ms}` schedules `start_auth_cleanup` on that interval, `'off'` schedules nothing — twin of the Rust `fuz_auth::AuthCleanupSchedule` (`Every` / `Off`). There is no default: a server that omitted it (off) writes `auth_cleanup: 'off'`, one that passed `true` writes `{every_ms: DEFAULT_AUTH_CLEANUP_INTERVAL_MS}`, and `{interval_ms}` becomes `{every_ms}`. `create_test_app` passes `'off'`, which `app_options` can override. Assembly checks it with the other options, before acquiring anything, as the Rust backend build refuses a zero `Every`: anything but `'off'` or `{every_ms}` with a positive finite number of ms no greater than `PERIODIC_INTERVAL_MS_MAX` throws `create_app_server: auth_cleanup must be …` — an old-shape `true` or `{interval_ms}` included
  - break: `AppServer.close()` resolves `ShutdownDrainGivenUp` — what its drain gave up on at `shutdown_drain_timeout_ms`, every count `0` when it drained everything; a second call resolves the same report. A caller that serves the app reports a give-up as a failed exit (`shutdown_gave_up(report)`), as the Rust spine's `StartupError::ShutdownGivenUp` exits `1`
  - break: the auth cleanup's pass in progress is waited for within the drain bound rather than before it with no bound: `close` stops the schedule, closes every live connection, then waits for the pass, the requests and the audit writes under one bound; a pass still running at the bound is left to finish and counted
  - break: `ShutdownDrainGivenUp` gains `upkeep` (upkeep tasks still running at the bound — the auth cleanup's pass), twin of `ServeShutdown`'s `upkeep_given_up`, and the give-up log names it
  - break: `ShutdownDrainGivenUp`, `drain_effects_on_shutdown` and `DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS` move from `server/app_server.ts` to `server/shutdown_drain.ts`, which loads no server framework, so a process that serves the app reads the report without the server
  - break: `drain_effects_on_shutdown(requests, audit, upkeep, timeout_ms, log)` takes the upkeep stops to wait for, ahead of the requests, under the same bound
  - feat: `shutdown_gave_up(report)` (`server/shutdown_drain.ts`), twin of the Rust `ServeShutdown::gave_up`
  - break: `BuiltTestingApp.close` resolves `ShutdownDrainGivenUp` (return `AppServer.close`'s report); `start_testing_server` exits `1` when the report gave up on anything or the close threw, `0` otherwise — it exited `0` either way — and after a give-up it exits without awaiting the listener's drain, which a given-up request's connection would hold past teardown's SIGKILL
  - break: `TestApp.cleanup` resolves the server's `ShutdownDrainGivenUp`
  - break: `ts_spine_node_backend_config`'s `start_command` is `['node', '--conditions=development', TS_SPINE_NODE_ENTRY]` (plain Node type stripping), not `['gro', 'run', …]`
  - break: a TS test binary spawned through `gro run` now fails teardown — gro's CLI passes a SIGTERM on to the task's process but then dies by the signal itself, without waiting for the server's exit code, rather than exiting with the server's code. Spawn it as `['node', '--conditions=development', entry]` (or `bun run`), as `ts_spine_node_backend_config` now does
  - break: `BackendHandle.teardown` (`spawn_backend`) rejects unless the backend exits `0` on its SIGTERM — a non-zero exit code, an exit by signal (the SIGKILL escalation), an exit during the run, a clean exit whose process group outlived it and was killed, or a process group still running when teardown gives up — naming the backend, its exit and its stderr tail; a global setup that awaits it fails the run on an unclean shutdown. `create_dual_spawn_global_setup` tears both backends down before it throws, and `bootstrap_backend` logs a teardown failure beside a failed bootstrap rather than replacing its error
- break: `SseResponseOptions` is renamed `SseStreamOptions` (`realtime/sse.ts`), the options of `create_sse_stream` alone now that `create_sse_response` is gone; `RouteOpenSseOptions` extends it ([4f5d709](https://github.com/fuzdev/fuz_app/commit/4f5d709))
- break: the middleware-gate probes are a suite of their own, and the standard cross suite splits in two ([42cc3a4](https://github.com/fuzdev/fuz_app/commit/42cc3a4))
  
  - break: `describe_standard_integration_tests` no longer runs the middleware-gate probes; `describe_middleware_gate_tests` (`testing/middleware_gate_probes.ts`) does, over the same counted routes — an in-process caller (fuz_forge's `server.integration.db.test.ts`) adds `describe_middleware_gate_tests(default_in_process_suite_options({...}))` beside it, the same options it passes the integration suite
  - break: `StandardIntegrationTestOptions` drops `base_url`, `max_body_bytes` and `rpc_max_body_bytes`, which `MiddlewareGateTestOptions` takes
  - break: the integration suite's error coverage leaves out the gate refusals (`MIDDLEWARE_GATE_ERROR_CODES`: `forbidden_origin`, `forbidden_host`, `payload_too_large`, `invalid_content_length`), which the gate suite probes — a `check_uncovered_errors` list naming one of them drops it
  - break: `describe_spine_cross_suites` registers the standard suites as two: `standard_auth` (new — `describe_standard_auth_cross_tests`, `cross_backend/standard_auth.ts`: integration, and admin with `roles`) and `standard` (`describe_standard_cross_tests`: the gate probes, round trip, RPC round trip, data exposure); an `overrides`, `exclude` or `exclude_cases` entry for the integration or admin suite (`check_uncovered_errors`, `error_coverage_min`, `admin_prefix`, their tests' name paths) moves from `standard` to `standard_auth`, while the round-trip, data-exposure and gate options stay on `standard`; the gate probes' tests now sit under a top-level `middleware gates` describe, not `standard_integration > middleware gates`
  - break: `describe_standard_cross_process_tests` and `StandardCrossProcessTestOptions` move to `cross_backend/standard_bundle.ts` (a standalone suite), still running every standard suite, the gate probes included; `cross_backend/standard.ts` exports `describe_standard_cross_tests` and `StandardCrossTestOptions`
  - feat: `is_standard_integration_route` and `MIDDLEWARE_GATE_ERROR_CODES` (`testing/integration_helpers.ts`); `CoverageFilterOptions.ignore_codes`
  - feat: `create_dual_spawn_global_setup` takes `after_bootstrap(handle, side)`, run once each backend's bootstrap succeeds and before any test
  - fix: `_testing_reset` stamps each seeded account's session `created_at` at the wall clock (`RESET_SESSION_CLOCK_STAMP_SQL`, byte for byte the Rust reset's), so the keeper's and the extra accounts' sessions list in seed order instead of tying on the reset transaction's `NOW()` and ordering by the random session hash
  - break: `describe_standard_integration_tests`' `non-admin cannot access admin routes` and `describe_standard_admin_integration_tests`' `exercises 401/403 on admin routes for error coverage` (renamed `exercises 401 on admin routes for error coverage`) are registered only when the surface has the admin REST route they drive, rather than passing with nothing sent; on a surface without it, an `exclude_cases` entry naming one fails as naming no collected test, and a `-t` filter matches nothing. The admin test now sends without a credential (it sent through the fixture's transport, which carries the keeper's admin cookie, so the routes answered as admin and nothing was recorded) and requires a 401 from each route; it drives only the admin routes a bare request reaches the 401 on — no params, and no query field it requires — since params and query validate ahead of the 401
  - feat: `describe_middleware_gate_tests` throws at collection when a gate refusal a counted route declares has no planned probe

### Patch Changes

- fix: `AppServer.close` waits for a WebSocket still opening — its admission re-read and `on_socket_open` — before it closes the database ([0643af4](https://github.com/fuzdev/fuz_app/commit/0643af4))
  
  - fix: each WebSocket's open is held on the `request_tracker` (`AppDeps.request_tracker` through `create_app_server`; `register_action_ws`'s option on a hand mount) from before its pending registration until its credential re-read, `on_socket_open`, and the start of its queued frames' dispatch are done, released on every path (a refusal, a failed re-read, a hook that throws), so a shutdown landing in the re-read waits for it within `shutdown_drain_timeout_ms` and the database closes after it, as the Rust spine's upgrade hold does; before, the database could close under the re-read; an `on_socket_open` that never returns now holds `AppServer.close` up to `shutdown_drain_timeout_ms`
  - fix: an upgrade still opening at the drain bound is counted among the requests the give-up log names; its re-read, failed by the closing database, is still refused going-away with nothing more sent

## 0.184.0

### Minor Changes

- break: a bootstrap sets the daemon-token keeper itself; `on_bootstrap` is gone ([479f47f](https://github.com/fuzdev/fuz_app/commit/479f47f))
  
  - break: remove `OnBootstrap`, `BootstrapRouteOptions.on_bootstrap`, `BootstrapLiveOptions.on_bootstrap` (`AppServerOptions.bootstrap`) and `BootstrapAccountCreated`; `BootstrapAccountSuccess` no longer carries `role_grants`
  - break: `BootstrapRouteOptions` takes a required `daemon_token_state: DaemonTokenState | null`; once a bootstrap commits, the route sets its `keeper_account_id` to the new account (`create_app_server` passes its `daemon_token_state`), as the Rust spine's `on_keeper_resolved` wiring does — a rolled-back bootstrap sets nothing
  - break: the daemon-token middleware no longer re-reads the keeper from the database while `keeper_account_id` is null; `create_app_server` resolves it at assembly for a passed `daemon_token_state` whose keeper is null (as the Rust spine's boot runs `resolve_keeper_into`), and the bootstrap route sets it after its commit, logging the Rust spine's `daemon token: keeper account set by bootstrap` (`_testing_reset` sets it to its fresh keeper), so a keeper seeded by another process (`seed_dev_account`) authenticates by daemon token after a restart, as on the Rust spine
- break: `describe_capability_mounts_cross_tests` reads an unmounted route's `404` only as the spine's JSON `route_not_found` — a bodiless `404` under `/api` from a backend's own fallback now fails the unmounted control; a refused upgrade may still answer one, as a runtime that drops its body (`ws_refusal_body`) does ([828e507](https://github.com/fuzdev/fuz_app/commit/828e507))
- break: the bearer and daemon-token legs no longer send the DEV-only `X-Fuz-Auth-Debug` header on a browser-context discard ([bebed98](https://github.com/fuzdev/fuz_app/commit/bebed98))
  
  - break: DEV builds no longer send `X-Fuz-Auth-Debug`; a test or tool that read it reads the debug log instead (the line the Rust spine logs)
  - the two spines now answer a discarded credential identically in DEV too
- break: remove `create_sse_response` from `realtime/sse.ts` ([328c2d7](https://github.com/fuzdev/fuz_app/commit/328c2d7))
  
  - break: a handler outside the route system that answered with `create_sse_response(c, log, options)` defines a route instead — `route.open_sse(options)` (`create_sse_stream`) and `route_sse(stream)`, which builds the response after the commit with `SSE_RESPONSE_HEADERS`; no library code or consumer called it
  - `create_sse_stream`'s framing, outbound budget, keep-alive and client-disconnect tests now pin it directly; the stream's bytes are unchanged
- break: `query_create_invite` carries the issuer rule and throws typed errors ([047774b](https://github.com/fuzdev/fuz_app/commit/047774b))
  
  - break: `CreateInviteInput.created_by` is a required `Uuid` — an invite always names its issuing actor; a caller that passed `null` passes a real issuer
  - break: `query_create_invite` locks the issuer's account row (`query_account_lock_live_many`, `FOR SHARE`) and throws `InviteIssuerNotActiveError` when the actor is missing or tombstoned or its account soft-deleted, inserting nothing — a delete in flight is waited for and seen, one after waits and then deletes the invite; run it inside the caller's transaction, before the transaction locks any actor or `role_grant` row (or after locking the issuer's account row itself), the last-admin guard's order
  - break: a unique violation on the unclaimed-invite indexes throws `InviteDuplicateError` where the raw `23505` database error surfaced; a consumer that matched `is_pg_unique_violation` matches the class
  - the `invite_create` RPC action's wire and audit rows are unchanged; its handler maps the two errors to the same 401 and 409 `invite_duplicate` it answered
- fix: `AppServer.close` waits for every request and WS message accepted — handler, then effects — and refuses what arrives after ([cc217ff](https://github.com/fuzdev/fuz_app/commit/cc217ff))
  
  - fix: every HTTP request and every WS message accepted for dispatch is held on `AppDeps.request_tracker` from acceptance until its handler has returned and its effect flush has settled, so `AppServer.close` waits for a handler still running when it starts, then for its flush — a WS message's eager `pending_effects` and async post-commit thunks, run after its reply, included — within `shutdown_drain_timeout_ms` and counted in what it logs giving up; before, only the audit emitter's pool writes and an HTTP request's flush already started were waited for
  - fix: once `AppServer.close` starts draining, a request that arrives is refused, never run against the closing database: HTTP answers 503 `{"error": "service_unavailable"}`, and a WS message on a socket the close-all didn't end (a hand mount) the `service_unavailable` JSON-RPC error (`WS_SHUTTING_DOWN_MESSAGE`)
  - fix: `_testing_drain_effects` waits for every request's effect flush as well as the audit emitter's writes, repeating until both are empty — a WS message's post-commit thunks and eager `pending_effects` (the bearer token touch among them) still running after its reply, as the Rust spine's drain does; never for a handler still running, its own included
  - fix: under `await_pending_effects: true` an HTTP request's flush is held too, so a shutdown during one waits for it
  - feat: `RequestTracker`, `AcceptedRequest`, `create_request_tracker` and `create_request_tracker_view` (`http/pending_effects.ts`): `accept()` holds a request (`null` once closed) and its `finish(flush)` ends it once the flush settles; `close()` refuses later requests; `drain_inflight` / `inflight_count` cover handlers and flushes, `drain_flushes` / `flush_count` the flushes alone — never await `drain_inflight` from inside a request
  - break: `AppDeps` requires `request_tracker: RequestTracker` — `create_app_backend` creates it; a hand-built `AppDeps` adds `request_tracker: create_request_tracker()`
  - break: `register_action_ws` requires `request_tracker: RequestTracker | null` — `create_app_server` passes its view of `deps.request_tracker`; a hand mount passes `deps.request_tracker`, or `null` when it owns its shutdown otherwise
  - break: `drain_effects_on_shutdown` takes a `RequestTracker` (its `drain_inflight` and `inflight_count`) in place of a `Set` of flushes
  - break: `ShutdownDrainGivenUp.request_flushes` is renamed `requests`, counting requests whose handler or flush still runs, and the give-up log says so
  - break: `create_testing_drain_effects_action` takes `{request_tracker, audit}` (`TestingDrainEffectsDeps`, which `AppDeps` satisfies) in place of the emitter — pass `ctx.deps`
- break: the session cookie is a bare `session_cookie_name: string`, in the Rust spine's shape ([2430e7f](https://github.com/fuzdev/fuz_app/commit/2430e7f))
  
  - break: `SessionOptions<TIdentity>` is gone — its `encode_identity` / `decode_identity` codec and its `max_age` with it; every `session_options: SessionOptions<string>` option (`AppServerOptions`, `AppServerContext`, `AuthMiddlewareOptions`, the account, signup and bootstrap route options, `BootstrapAccountOptions`, and the testing suites, setups and helpers) is `session_cookie_name: string`; pass the name `create_session_config(name)` was given
  - break: `create_session_config` and `fuz_session_config` are removed; the default name is `SESSION_COOKIE_NAME` (`'fuz_session'`), as on Rust
  - break: `session_cookie_header(value, options)` → `sign_session_cookie(keyring, session_token, cookie_name): Promise<string>`, which signs and formats; `clear_session_cookie_header(options)` → `format_session_clear_cookie(cookie_name)`
  - break: `parse_session`, `process_session_cookie`, `ParsedSession` and `ProcessSessionResult` → `parse_session_from_cookies(cookie_lines, keyring, cookie_name, now_seconds?)`, answering `SessionCookieRead` — `{kind: 'absent'} | {kind: 'invalid'} | {kind: 'valid', cookie: SessionCookie}` with `SessionCookie` `{token, expires_at}`; `get_session_cookie` is removed (read the `Cookie` lines with it)
  - break: `create_session_cookie_value(keyring, session_token, now_seconds?)` drops its options argument
  - break: `create_capped_session({deps, account_id, max_sessions?})` takes no keyring or options and returns `{token, evicted}` (`CappedSession.token`, the raw session token) in place of the signed `cookie_value`; the caller signs with `sign_session_cookie`
  - break: `create_session_middleware(keyring, session_cookie_name)`
  - break: `check_bootstrap_status` → `is_bootstrap_available(deps, {token_store}): Promise<boolean>` (`CheckBootstrapStatusDeps` → `IsBootstrapAvailableDeps`); `create_app_server` builds the `BootstrapStatus` ref from it
  - break: `BootstrapAccountSuccess` is `{ok, session_token, account, actor, set_cookie}`, the Rust `BootstrapSuccess`; the `POST /bootstrap` wire body is unchanged
  - break: `create_app_server` no longer mints a sample cookie at assembly; it refuses a `session_cookie_name` that is no RFC 6265 cookie-name, as before
  - break (testing): `CreateTestAccountWithCredentialsOptions`, `MintTestSessionOptions`, `TestAppServerOptions` and `CreateTestingActionsOptions` drop their unused session option (`CreateTestAppOptions` declares `session_cookie_name` itself); the `_testing_credential_read` reading schema `SessionCookieRead` is renamed `SessionCookieReadKind`, the name `SessionCookieRead` now `auth/session_cookie.ts`'s
  - break (testing): `spine_session_options` is removed — the spine binaries use `SESSION_COOKIE_NAME`; `TestingCredentialReadDeps.session_options` → `session_cookie_name` (`create_testing_credential_read_action`)
  - no wire bytes move: the cookie value, its attributes and `Max-Age` (`SESSION_AGE_MAX`) are as they were
- feat: `to_api_token_id(token)` in `auth/api_token.ts` derives a raw API token's public id — `API_TOKEN_ID_PREFIX` (`tok_`) and the first `API_TOKEN_ID_BODY_LENGTH` (12) characters of the body — and throws on a value not `is_api_token_shaped`; `generate_api_token` derives its `id` through it, and `API_TOKEN_ID_REGEX` is built from the two constants (the same pattern) ([43746aa](https://github.com/fuzdev/fuz_app/commit/43746aa))

### Patch Changes

- fix: `format_audit_metadata` shows a `logout` row's `metadata.session_id` as `session: <truncated>`, as it does a `session_revoke` row's, where it showed nothing ([43746aa](https://github.com/fuzdev/fuz_app/commit/43746aa))

## 0.183.0

### Minor Changes

- break: `describe_spine_cross_suites` probes every observable mount flag, holding `false` to the backend as well as `true` ([f4a0a7e](https://github.com/fuzdev/fuz_app/commit/f4a0a7e))
  
  - feat: `describe_capability_mounts_cross_tests` (`testing/cross_backend/capability_mounts.ts`) probes each mount flag a request can observe — `ws`, `sse`, `cell_crud`, `cell_relations`, `fact_serving`, `fact_serving_admin_hash`, `ready`, `account_status`, `ws_account_actions`, `ws_role_gated` — with one cheap request (anonymous where that tells the two apart) and asserts the observation equals the declaration in both directions; every other capability shows as a skipped test naming why (`UNPROBED_CAPABILITIES`), `ProbedCapability` with `UNPROBED_CAPABILITIES` is exhaustive over `BackendCapabilities` by type, and each flag's probe runs again as an unmounted control (its surface moved under `CAPABILITY_MOUNTS_ABSENT`), holding the classifier to reading an absent surface as unmounted
  - break: the suite is in `SUITE_NAMES` as `capability_mounts`, so every `describe_spine_cross_suites` caller runs it: a flag declared `false` for a surface the backend mounts now fails, as does a `true` for one it doesn't
  - break: a consumer with a catch-all route under `/api` or an RPC dispatcher answering unknown methods (forwarding them) now fails the unmounted controls, with no exclusion — the suite rests on the spine's `404` / `route_not_found` and `method_not_found` for what isn't mounted
  - break: `UNEXCLUDABLE_SPINE_SUITES` names the suites the one call refuses to exclude (by suite or by case) — `testing_backdoor` and now `capability_mounts` — and an override of either is held to an allowlist: any key passes unchanged, and beyond that `testing_backdoor` takes `extra_methods` and `ws: undefined` (dropping its socket cases; a moved `ws` is refused, as is a changed `capabilities` — every flag now, not the backdoor list alone — or `rpc_path`), `capability_mounts` nothing; the mount suite probes the gated WS and readiness paths `ws_role_gated` and `ready` run with
  - break: `describe_request_target_conformance_wire_cross_tests` drops its `account_status_path` option — the account status route is `SPINE_ACCOUNT_STATUS_PATH` there as in `query_shape` and `token_scope_surface`, the three suites gated on `account_status`, and the path the mount suite probes
- break: `resolve_conformance_principal` moves to `testing/cross_backend/conformance_principal.ts` ([73be1b6](https://github.com/fuzdev/fuz_app/commit/73be1b6))
  
  - break: `resolve_conformance_principal`, `ResolvedConformancePrincipal` and `ConformancePrincipalConfig` are imported from `testing/cross_backend/conformance_principal.ts`, no longer `conformance_table.ts` — apart from the table's WebSocket leg, so a suite resolving principals over HTTP (`rpc_adversarial`) reaches no socket transport
- break: the cross-backend setups check the auth schema's database invariants after every test, through a new `_testing_db_invariants` backdoor cross-process ([a721f42](https://github.com/fuzdev/fuz_app/commit/a721f42))
  
  - feat: `testing/db_invariant_queries.ts` — `DB_INVARIANTS`, named SQL checks one set of which serves both spines, run as one statement (`DB_INVARIANTS_SQL`): no session or API token of a tombstoned account; no pending role-grant offer with a dead party; no unclaimed invite from a dead or purged issuer (resolved through its `invite_create` audit row once a purge has nulled `created_by`); a bootstrapped database keeps a live keeper and a live admin, and an unbootstrapped one has no account; an actor's tombstone agrees with its account's; an offer's recipient actor belongs to its recipient account; a claimed-by invite records its claim time; and, over `audit_log` so an undelete hides nothing, no pending offer, unclaimed invite, or credential older than a successful removal of its account (ordered by the audit `seq` of the row's create event where both spines write one). `query_db_invariant_rows` and `query_db_invariant_violations(deps, exclude?)` read them, `to_db_invariant_violations` groups rows a backend answered. Vitest-free, so a test binary mounts it. `db_invariants.gen.sql.ts` writes the statement to `testing/db_invariants.sql`, which the Rust spine's `fuz_testing` embeds byte for byte
  - feat: `testing/db_invariants.ts` — the hooks: `assert_db_invariants(deps, label, exclude?)` over a database, `assert_db_invariant_rows` over rows a backend answered, `register_db_invariants_check`, `check_db_invariants_after_all` and `check_db_invariants_after_suite`, the per-test and per-describe checks
  - feat: `_testing_db_invariants` (`testing_db_invariants_action_spec`, `create_testing_db_invariants_action`) — a read-only daemon-token backdoor, void input, writing no audit row, answering every row that breaks an invariant as `{rows: [{invariant, row}]}`; bundled by `create_testing_actions` (and by the Rust `fuz_testing::testing_reset_specs`), listed in `TESTING_BACKDOOR_METHODS`
  - break: `default_cross_process_setup` and `default_in_process_setup` run the check when each test that called `setup_test()` finishes (skipped when the test already failed) — in-process on the fixture's database, cross-process over the backend's `_testing_db_invariants`, whatever its database. A backend whose `capabilities.testing_backdoors` doesn't declare `_testing_db_invariants` makes `default_cross_process_setup` and `describe_spine_cross_suites` throw: mount it (a Rust server on `testing_reset_specs` gets it with the fuz bump) and declare it, or turn the check off with `exclude_db_invariants: {all: '<reason>'}`
  - break: a consumer suite whose tests leave a state the spine can't (rows written by hand without the cascade) fails until it passes `exclude_db_invariants: {[name]: reason}` — on both setups and `default_in_process_suite_options`, each reason non-empty, `all` alone or named invariants, logged once per setup and merged by name in `describe_spine_cross_suites`' `setup`
  - break: `TestFixture` gains `assert_db_invariants()`; the describe-scoped suites (`describe_round_trip_validation`, `describe_rpc_round_trip_tests`, `describe_data_exposure_tests`, the credential-deadline suite), whose fixture is built in `beforeAll`, check it once their tests are done
- break: the database diff compares a token's last use; `DB_STATE_UNCOMPARED_COLUMNS` is removed ([23b30ef](https://github.com/fuzdev/fuz_app/commit/23b30ef))
  
  - break: `DB_STATE_UNCOMPARED_COLUMNS` is removed; `normalize_db_state` compares every column now that the Rust spine's drain awaits its token touch — `api_token.last_used_ip` as it is, and `api_token.last_used_at` as `<set>` or `null`, outside the timestamp ranks, since the touch runs concurrently with its own request's transaction and neither spine orders it against that request's writes
  - docs: `_testing_drain_effects`'s `tracked` is documented as the constant `true` both spines answer, kept until consumers are on a release whose `cross_drain_effects` no longer reads it
- feat: every gated skip is declared — `check_declared_skips` and `describe_spine_cross_suites`' `expected_skips` ([2510268](https://github.com/fuzdev/fuz_app/commit/2510268))
  
  - `testing/cross_backend/declared_skips.ts` (new): `test_skip_gated` registers a skipped test tagged `TaskMeta.fuz_gated_skip` at registration (`is_gated_skip` reads it), and `check_declared_skips(expected)` registers a closing test holding every tagged skip under its suite to `expected` (name path → required reason) — an undeclared skip fails, as does an entry whose test runs or that names no test
  - `test_if` registers its skipped cases through `test_skip_gated`, and so do `describe_spine_cross_suites`' skipped-suite lines (`SPINE_SUITES_SKIPPED_TITLE`)
  - `describe_spine_cross_suites` takes an optional `expected_skips`; given, it ends with `check_declared_skips` over them, an `exclude` declaring its own suite's skip. Omitted, nothing changes
  - `describe_login_security_cross_tests` gates its concurrent-transactions and raw-socket cases with `test_if`, so they are gated skips
  - `describe_capability_mounts_cross_tests`' rows with no WebSocket endpoint to probe are gated skips (row mode `'gated_skip'`); the `UNPROBED_CAPABILITIES` rows stay plain skips
  - `describe_session_cap_cross_tests` lists the sessions over a socket in a case of its own, "the session list over a socket marks the socket's own session current", gated on `ws` and `ws_account_actions`, instead of an early return inside the HTTP case
  - `describe_transport_composition_cross_tests` registers the multi-actor rows as gated skips when `multi_actor` is omitted, rather than registering nothing
  - a `check_declared_skips` in a nested suite owns its subtree: an outer check neither collects nor needs declared what sits below it
- break: signup audit rows name the new actor; sessions expire on the database clock; the cross-backend differential compares the database each case leaves ([4f1d4ea](https://github.com/fuzdev/fuz_app/commit/4f1d4ea))
  
  - feat: `testing/cross_backend/db_state_diff.ts` — `create_db_state_probe(handle)` reads every table of a backend's database directly (a PostgreSQL `DATABASE_URL` the test process reaches) after draining its audit writes, `normalize_db_state` maps the rows onto a form two backends share when they wrote the same things (ids and generated usernames as positional placeholders numbered by a canonical walk — `DB_STATE_TABLES`, `DB_STATE_SORT_KEYS` — so references, `metadata` included, compare; tokens and digests as constants; a `password_hash` as its argon2 parameter prefix; an `expires_at` as its offset from the row's `created_at`, other timestamps as their rank; audit `seq` as an offset, beside how far the audit sequence moved, so a rolled-back insert shows; `DB_STATE_UNCOMPARED_COLUMNS` left out, each with its reason), and `diff_db_states` lists the differences under `db.`
  - feat: `DifferentialBackend.db_state` — with a probe on both backends, `describe_differential_conformance_tests` adds each case's database differences to its answer's, matched by the same known-divergence ledger
  - feat: `diff_differential_values` (`differential_normalize.ts`) — the leaf-path diff `diff_differential_responses` runs over bodies, for any normalized value
  - feat: `GENERATED_USERNAME_PATTERN` (`cross_backend/setup.ts`) — matches the usernames `fixture.create_account()` generates
  - break: a successful signup's `signup` audit row now sets `actor_id` to the new account's actor (it was `null`), as the Rust spine and `bootstrap` write it — an audit reader or filter keyed on `actor_id` sees signups it didn't before
  - break: `query_create_session(deps, token_hash, account_id)` drops its `expires_at: Date` — the row now expires `AUTH_SESSION_LIFETIME_MS` of elapsed time after the database's `NOW()` (`AUTH_SESSION_LIFETIME_SQL`, `INTERVAL '2592000 seconds'`), as the Rust spine's insert does, instead of on the app clock, so the expiry sits a whole lifetime past `created_at` and sessions one transaction creates share it. A caller that passed another expiry inserts its row itself, or in tests through `create_test_session_row`
  - feat: `create_test_session_row(db, token_hash, account_id, expires_in_seconds)` (`testing/db_entities.ts`) — an `auth_session` row expiring that many seconds past `NOW()`, negative for one already expired; `mint_test_session` writes through it, and the cradle's seeded sessions (`create_test_account_with_credentials`) through `query_create_session`
- break: `_testing_drain_effects` answers `{ok: true}` — the constant `tracked: true` is gone from its output schema and handler, and `cross_drain_effects` requires exactly `{ok: true}` (an unknown key is refused); a consumer's Rust test server must answer the same (`fuz_testing`'s spec does), and a consumer still on a predecessor release refuses the new answer ([022d2d1](https://github.com/fuzdev/fuz_app/commit/022d2d1))
- break: invite audit rows carry the acting actor, a missing-invite delete is audited, and every revoke supersedes the revokee's outgoing offers ([db3ebc9](https://github.com/fuzdev/fuz_app/commit/db3ebc9))
  
  - feat: `invite_create` and `invite_delete` success rows set `actor_id` to the acting admin's actor, as the Rust spine writes them — and so do the `invite_delete` rows an account removal writes for the invites it voids, carrying the remover's actor
  - feat: `invite_delete` of an id naming no unclaimed invite writes an `outcome: 'failure'` row through the pool, surviving the refusal's rollback — `actor_id`, `account_id`, metadata `{reason: 'invite_not_found', attempted_invite_id}` — as the Rust spine does; the `invite_delete` metadata schema makes `invite_id` optional and declares `reason` and `attempted_invite_id`
  - break: `self_service_role_set` disabling a role supersedes every pending offer the caller's actor made, whatever its role, beside its incoming offers of the role — the rule the admin `role_grant_revoke` already followed — each with its `role_grant_offer_supersede` row (`reason: 'role_grant_revoked'`, the revoked grant as `cause_id`) and its notifications to both parties
  - break: `query_revoke_role_grant` and `RevokeRoleGrantResult` move from `auth/role_grant_queries.ts` to `auth/role_grant_offer_queries.ts` (the Rust twin's module), and the query now holds that rule for every caller: it locks the revokee's account row, then the incoming siblings and the actor's outgoing offers in one id-ordered statement, then updates the grant and supersedes both sets — `superseded_offers` lists the incoming siblings, then the outgoing offers. A consumer calling it directly gets the outgoing supersede too and emits a `role_grant_offer_supersede` row per entry, as before
  - feat: `emit_supersede_audits` (`auth/role_grant_offer_actions.ts`) — one `role_grant_offer_supersede` audit row per offer a cascade ended, the caller's, targeting the offer's recipient; the revokes and account removal emit through it (twin of the Rust `emit_supersede_audits`)
- feat: the login-security suite's concurrent correct-login burst asserts the account ends at exactly the session cap ([b87f220](https://github.com/fuzdev/fuz_app/commit/b87f220))
  
  - feat: `describe_login_security_cross_tests` takes `max_sessions` (default `DEFAULT_MAX_SESSIONS`) and `rpc_path` (default `SPINE_RPC_PATH`); a backend with `concurrent_transactions` that overrides the TS session cap passes it
- break: logout closes only the connections of the session it ends ([6524633](https://github.com/fuzdev/fuz_app/commit/6524633))
  
  - break: `POST /logout` closes the live connections (WebSocket and SSE) of the session it ends, `{kind: 'session', session_hash}`, no longer every connection of the account — the account's other sessions, its API tokens and the daemon token stay valid, and their connections stay open. A consumer that relied on logout ending every socket of the account closes them itself, or sends `account_session_revoke_all`
  - break: the `logout` audit row carries `metadata: {session_id}` (the ended session's blake3 hash, as a `session_revoke` row does) where it carried `null`; `audit_metadata_schemas.logout` is the `{session_id: SessionId}` object
  - break: `audit_event_revocation_scopes.logout` is `'session'`, so the revocation guard closes by the row's `metadata.session_id`, as for `session_revoke`; a `logout` row with no `session_id` closes nothing
  - break: `ResolvedSessionAuth.session_hash` is typed `SessionId` (the branded blake3 hash its producer, `hash_session_token`, already returned), and `resolved_auth_session_hash` returns `SessionId | null`; a consumer building a `ResolvedAuth` by hand passes a `SessionId`
  - change: `create_account_revocations` rows carry `closes: 'account' | 'session'` (`AccountRevocationCloses`); `describe_cross_process_ws_tests` asserts the logout row closes the logged-out session's socket and leaves the account's bearer socket and a second session's socket answering, and takes a `login_path` option (default `/api/account/login`) for that second session; `describe_cross_process_sse_tests` asserts the same of a second session's stream, which still receives a broadcast
- break: every success audit row is written in the transaction of the change it reports — fail-closed on audit errors ([b54272d](https://github.com/fuzdev/fuz_app/commit/b54272d))
  
  - break: `/login`, `/password`, signup, and bootstrap write their success row last in the transaction they open around their writes, and `db_admin_row_delete` in the route's transaction: a refused audit INSERT is a 500 that changed nothing (no session, no password change or revocation, no account, the bootstrap lock unflipped and its token unburned, the row not deleted), where it used to answer 200 with the row lost; the Rust spine does the same
  - break: `AuditEmitter.emit` refuses a success row with no transaction open — it throws and writes nothing, where it used to write it on the pool
  - break: `DbRouteDeps.audit` is `Pick<AuditEmitter, 'emit'>` (was a structural `emit_pool`); `ctx.deps` still satisfies it; remounted with `transaction: false`, the row delete opens its own transaction around the delete and its row
  - break: `bootstrap_account(deps, ctx, provided_token, input, options)` takes the request's context (`BootstrapAccountContext`: pool `db`, effect queues, `client_ip`), and `BootstrapAccountDeps` takes `audit` in place of `db`; `BootstrapAccountSuccess.set_cookie` (the `Set-Cookie` line, formatted inside the bootstrap transaction, so a refused value rolls the bootstrap back with its token unburned) replaces `session_cookie_value`
  - break: `CreateAuditEmitterOptions.track_inflight` and `AuditEmitter.is_tracking_inflight` are removed — every emitter counts its pool writes in flight, so a consumer drops `track_inflight` from its `create_audit_emitter` call (a test binary's `audit_factory` passing `track_inflight: true` no longer typechecks); `AuditEmitter.inflight_count` is new, and `_testing_drain_effects` always answers `tracked: true`
  - feat: `AppServer.close` waits for the effects still in flight before the database closes — the unflushed `pending_effects` of requests already answered (failure audit rows, the session touch, token usage) and the emitter's pool writes — bounded by the new `AppServerOptions.shutdown_drain_timeout_ms` (`DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS`, 10 s), logging what it gives up on (`drain_effects_on_shutdown`)
  - feat: `transaction_with_post_commit_rollback` (`http/pending_effects.ts`) runs a handler-owned transaction and discards the `post_commit_effects` queued in it when it rolls back, also when the handler catches the failure and answers a refusal
  - feat: signup writes its `internal_error` failure row when the settings load, the password hash, or the transaction's `BEGIN` fails, as the Rust spine does (no `invite_id`, no `open_signup`)
  - feat: `install_audit_drift_guard` fails a test that writes a success row outside a transaction (`get_audit_success_outside_transaction`), an `emit_pool` of one included
  - fix: `create_stub_db`'s transaction reads as one (`in_transaction`) and refuses a nested transaction, as a production transaction does
  - docs: an audit row's `seq` follows INSERT order, not commit order
- feat: `register_spine_suites` runs a chosen set of the spine cross suites as `describe_spine_cross_suites` builds them ([189bcc2](https://github.com/fuzdev/fuz_app/commit/189bcc2))
  
  - feat: `register_spine_suites(handle, options, {names?, wrap_setup_test?})` (`testing/cross_backend/spine_suites.ts`, `@internal`) — the one call over the suites `names` lists, each suite's `setup_test` passed through `wrap_setup_test` after the override merge (a setup an override supplies included); `describe_spine_cross_suites` is it with every suite and no wrapper. An empty, unknown or repeated name throws at collection, as does an `exclude` or override for a suite the registration neither runs nor reads beside one it runs (the mount suite reads its probes' siblings), or an `exclude_cases` entry for a suite it doesn't run
  - feat: each registry entry states whether fuz_app's transcript differential runs it (`SpineSuiteTranscript`: `'http'`, or `{excluded: {kind, reason}}` with the kind one of `websocket`, `raw_socket`, `sse` or `untriaged`), read with `get_spine_suite_transcript` (`@internal`); the transcript's suite list is the `'http'` entries, so it runs them with the options the one call derives
- feat: shipped cross suites cover the audit stream's role revoke and the re-offer ([933aaaa](https://github.com/fuzdev/fuz_app/commit/933aaaa))
  
  - `describe_cross_process_sse_tests` closes a second admin's stream on `role_grant_revoke` of its global `admin` grant, and leaves it open and receiving after a revoke of a global grant of a role the stream isn't gated on — the role-matched close, held until now only by unit tests. Scope matching stays with `describe_ws_role_gated_cross_tests`, as the stream's `admin` gate is global-only. New option `other_role` (default `SPINE_PARTICIPANT_ROLE`; `ROLE_ADMIN` skips the keep case); `describe_spine_cross_suites` passes `suite_roles.conferral` as `other_role`
  - `describe_role_grant_offer_lifecycle_cross_tests` holds the re-offer: the same grantor re-offering while the offer is pending answers the same offer with the new `message` and `to_actor_id` — naming the recipient's actor narrows it, naming none widens it back — and the inbox holds the one offer; after a decline, a re-offer is a new offer
- break: `create_test_app` checks the database invariants after the test that built it, and the test keeper holds admin by default ([bdce71f](https://github.com/fuzdev/fuz_app/commit/bdce71f))
  
  - break: `create_test_app` registers the per-test invariant check itself, so a consumer's direct `create_test_app` tests are now checked, not only `default_in_process_setup` fixtures; a test leaving a hand-written state (a tombstone set in SQL, an actor deleted without its account) fails until it passes `exclude_db_invariants: {[name]: reason}`, now an option of `CreateTestAppOptions` (moved up from `InProcessSetupOptions`, which extends it), validated on every call and logged once per distinct set. `TestApp` gains `assert_db_invariants()`; an app built in `beforeAll` registers nothing — check it with `check_db_invariants_after_all(() => test_app)`, or, when the describe closes the app in its own `afterAll`, `check_db_invariants_after_suite(suite, test_app)` inside that hook ahead of the close
  - break: the bootstrapped test keeper holds `ROLE_KEEPER` and `ROLE_ADMIN` when `roles` is omitted (`DEFAULT_TEST_KEEPER_ROLES` in `testing/app_server.ts`), as a production bootstrap grants — in `create_test_app_server`, `bootstrap_test_keeper` and `create_test_app`, not only the in-process setups. A test that passed `roles: [ROLE_ADMIN]` to get an admin keeper can drop it; one that needs a keeper without admin passes `roles: [ROLE_KEEPER]`
- `create_test_app` moves out of `testing/app_server.ts` so that module stays vitest-free ([9d5dd05](https://github.com/fuzdev/fuz_app/commit/9d5dd05)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
  
  - break: `create_test_app`, `TestApp`, `TestAccount`, `CreateTestAppOptions`, `CreateTestAppAccountArgs` and `SuiteAppOptions` are imported from `@fuzdev/fuz_app/testing/test_app.ts`; `create_test_app_server`, `bootstrap_test_keeper`, `create_test_account_with_credentials`, `mint_test_session`, `stub_password_deps` and `create_loopback_app_server_options` stay in `testing/app_server.ts`
  - break: `create_describe_db` and `assert_columns_match_live` move from `testing/db.ts` to `testing/describe_db.ts`, so `testing/db.ts` (which `testing/app_server.ts` imports) stays vitest-free too; the factories, `reset_public_schema`, the truncate-table lists and `log_db_factory_status` stay in `testing/db.ts`

### Patch Changes

- fix: the attack-surface harnesses test the gate, not the stub deps ([fca499d](https://github.com/fuzdev/fuz_app/commit/fca499d))
  
  - fix: `describe_adversarial_404`'s stub answers its 404 definition's fields beside the code, generated from the definition's schema, so a 404 whose body requires a field (a `message`) passes its own schema; fields the generator can't satisfy throw at collection, naming the route
  - fix: `describe_rpc_attack_surface_tests`' "correct auth passes" sends each protected method valid params (`input_overrides` or generated) to a rebuilt endpoint whose handlers are recording stubs, and asserts the handler was reached at 200 — a handler's own refusal over stub deps (`account_verify`'s live account re-read answering 401) no longer reads as the gate's. A consumer that filtered such methods out of the surface can drop the filter
- fix: an actor's role grants read in one order on both spines ([ad6125c](https://github.com/fuzdev/fuz_app/commit/ad6125c))
  
  - fix: `query_role_grant_find_active_for_actor` orders grants of one instant (bootstrap's keeper and admin) by role, scope and id, as the admin account list does, so `GET /api/account/status` and the request context list them in one order, the Rust spine's included
  - fix: the `cell_relations` and `cell_moderate` cross suites generate item positions without jitter, so every run and both backends send one key sequence
  - change: `SpineSuiteTranscriptExclusionKind` (`@internal`) drops `untriaged` and gains `embedded_secrets`

## 0.182.0

### Minor Changes

- break: the authorization phase builds on the account the credential leg read, and an account removed after that read answers 401, never 500 ([2cead6f](https://github.com/fuzdev/fuz_app/commit/2cead6f))
  
  - break: `ResolvedAuth`'s arms carry `account: Account` (the row the credential leg read) in place of `account_id`; the daemon-token leg reads its keeper's row per request (a missing keeper is no credential). `create_test_resolved_auth` takes `{account}`
  - break: `apply_authorization_phase(deps, account, auth, acting)` takes the `Account | null` the credential leg read, reading the account again only when it finds no actor; `resolve_acting_actor` answers the actor row (`{ok: true, actor}`) or `account_removed`; `build_request_context(deps, account, actor)` reads only the role grants and never answers `null`; `build_account_context` is removed. `get_public_account_id(route)` is now `get_public_account(route)`, answering the `Account`
  - break: `ERROR_ACCOUNT_VANISHED` and `REST_ACCOUNT_VANISHED` are removed with the 500 they named; surfaces no longer list it. An account-grain handler whose account is deleted after the credential leg runs on the row that leg read, as on the Rust spine. An actor-grain call finds no actor and answers the dead credential's 401 `authentication_required` (RPC `unauthenticated`) when the account was removed — `no_actors_on_account` stays the 500 for a live account with no actor. `derive_route_errors` declares that 401 on every route with an actor axis, actor-optional included, so consumers' surface snapshots move
  - fix: `account_verify` re-reads the account live and answers the dead credential's 401 for one removed since the credential leg, as account status already answered the anonymous 401 (the Rust spine now does both)
- fix: logins and token creations of one account take turns, so the session and token caps hold under concurrency, and no credential delete deadlocks another ([51cde57](https://github.com/fuzdev/fuz_app/commit/51cde57))
  
  - fix: concurrent logins to an account at its session cap each evicted against a stale count and committed above the cap (the token cap the same, for `account_token_create`); on Postgres the evictions could also deadlock and answer 500. The mint locks (`query_account_lock_verified` for login, `query_account_lock_live` for token creation) take the account row `FOR NO KEY UPDATE` in place of `FOR SHARE`, so two mints of one account take turns; they still wait on, and are waited on by, a password change or a delete as before
  - fix: every multi-row delete of `auth_session` or `api_token` rows — the revoke-alls, the cap evictions, the expiry sweep — locks its rows through an id-ordered subselect, so two of them never lock in opposite orders, whatever plan the database picks
  - fix: `account_purge` takes the account row before any of its other writes (`query_account_lock_for_purge`, new, `FOR UPDATE`, tombstoned or not), and revokes the account's sessions and tokens before its `DELETE`; a purge racing a login, a token creation, a password change or a delete of that account answered 500 on a deadlock
  - `invite_create` locks its issuer through `query_account_lock_live_many`, keeping the `FOR SHARE` it took before: invites by one issuer don't take turns, and an invite still waits on, and is waited on by, a login or token creation of its issuer
- fix: an admin-offer accept and a removal of its grantor no longer deadlock ([c43729b](https://github.com/fuzdev/fuz_app/commit/c43729b))
  
  - fix: the last-admin guard locked the counted account, actor and grant rows `FOR UPDATE`, which also blocks the foreign-key key share of an insert naming those rows; an accept of an admin offer inserting its grant while a removal of its grantor held the guard deadlocked, and one of them answered 500. The guard takes `FOR NO KEY UPDATE`: it still conflicts with another guard and with every write that can lower the count (a revoke's or a soft delete's `UPDATE`, a purge's `DELETE`), and with an admin-offer accept's `FOR SHARE` on its grantor's account row, so two removals of the last two admins still serialize and exactly one succeeds
  - break: `query_count_active_accounts_with_global_role_for_update` is renamed `query_count_active_accounts_with_global_role_locked`
- break: the WebSocket notification sender is the backend's, on every action's context, never a factory option ([30b95b5](https://github.com/fuzdev/fuz_app/commit/30b95b5))
  
  - break: `AppDeps.notification_sender` (required) is a `RealtimeNotificationSender` — `create_realtime_notification_sender`, the backend's one fan-out over every WebSocket registry, twin of the Rust `backend.notification_sender()`. `create_app_backend` builds it; `create_app_server` adds every registry it mounts and removes them on `close` or a failed assembly. Hand-built `AppDeps` add `create_realtime_notification_sender()`
  - break: `ActionContext.notification_sender` (never null) is how a handler sends; `create_rpc_endpoint` and `register_action_ws` take a required `notification_sender` (`deps.notification_sender`, or `noop_notification_sender`), and a hand mount of `register_action_ws` adds the returned registry to it itself (`RealtimeNotificationSender.add`)
  - break: `create_role_grant_offer_actions` no longer takes `notification_sender` (its deps are `RevokingActionFactoryDeps`); `StandardRpcActionsDeps` is deleted (`create_standard_rpc_actions(ctx.deps)`); `FullSpineMountOptions.notification_sender`, `SpineRpcEndpointsOptions` and `spine_rpc_endpoints`' second parameter are deleted
  - break: `NotificationSender` moves to `actions/notification_sender.ts`
  - feat: `queue_offer_notification` and `queue_supersede_notifications` (`auth/role_grant_offer_notifications.ts`), the post-commit send helpers, twins of the Rust ones
  - an action's notification reaches the account's sockets on every registry the server mounts, once per registry, as on the Rust spine; the DEV params check (`create_validated_notification_sender`) now covers every action's sends, applied once per dispatch. No wire change
- fix: an offer accept and the bulk offer writes no longer deadlock ([a049cfd](https://github.com/fuzdev/fuz_app/commit/a049cfd))
  
  - fix: two sibling accepts (one recipient, two grantors' offers for one role), an accept across a purge of its recipient, and the purge of a recipient whose actor granted the grantor's admin each deadlocked on both spines, one side answering 500. The accept locks both parties' accounts first, lower id first — the recipient's `FOR NO KEY UPDATE`, checked live, and for an unscoped `admin` offer the grantor's `FOR SHARE` (`query_account_lock_for_offer_accept`, new) in place of the share lock on the grantor's grant — reads the grantor's authority under it, then claims its offer with its pending siblings in one id-ordered statement. Accepts of one recipient take turns, and wait behind its logins and token creates (and, for an admin offer, the grantor's)
  - fix: a transaction writing more than one offer row locks them all first, in id order: delete and purge over both directions (`query_role_grant_offer_lock_for_account_removal`, new), a revoke before its grant update (`query_role_grant_offer_lock_for_revoke`, new; `query_revoke_role_grant` does it too), scope teardown, the expiry sweep, and the supersede queries; a purge against a revoke of the account's grant, or against the sweep, deadlocked
  - fix: a revoke locks its revokee's account first (`query_account_lock_for_revoke`, new; also at the head of `query_revoke_role_grant`), so an offer made and accepted in the window before its supersede no longer deadlocks it; revokes wait behind that account's logins, token creates, offers and accepts. `query_role_grant_revoke_for_scope` supersedes only the offers it locked — one made at the scope after that stays pending
  - fix: a purge first locks every account holding an unrevoked global admin plus its target, in one id-ordered statement (`query_account_lock_admins_for_purge`, new) — its cascade writes other admins' grant rows, and deadlocked any removal's guard and another purge. Purges wait behind admins' logins and token creates, and take turns
  - fix: an accept by a recipient deleted in flight answers the dead credential's 401 `authentication_required`, declared on the accept
  - `AcceptOfferResult` gains `from_account_id` (the accept reads it with the claim; the per-accept grantor lookup is gone)
- break: every live party to a superseded offer is told, and an account removal tells them too ([f378f18](https://github.com/fuzdev/fuz_app/commit/f378f18))
  
  - break: the `role_grant_offer_supersede` notification's `reason` gains `account_deleted` and loses `scope_destroyed` (declared, never sent; the audit reason set keeps it). A consumer that switches exhaustively on the reason breaks at compile time
  - feat: the notification has a second audience — an offer's recipient hears it when a revoke, a delete or a purge supersedes the offer, beside the grantor, who now also hears it when the recipient's account is deleted or purged or the recipient disables the role — and so does the disabling recipient, whose answer lists no offers. A removed account hears nothing (its sockets close), and an accept's own caller still gets only its accept answer. On a removal a recipient's `cause_id` is the offer's `from_actor_id` — a recipient never learns the grantor's account id; the audit row keeps the account
  - fix: `account_purge` supersedes the offers made to the account before its cascade, so each leaves a `role_grant_offer_supersede` audit row, as on a delete (they were deleted unaudited); the grantor's history no longer lists them once the account is gone
  - break: `queue_supersede_notifications(ctx, offers, reason, audience)` drops its `cause_id` argument: `SupersedeAudience` names each told party's `cause_id`, a `SupersedeCause` (an id, or `from_actor`) — both new exports; twin of the Rust helper
  - the `superseded_at` field's description names every cascade that sets it, so consumers' surface snapshots move
  - testing: the notification suite's revoke case opens every party's socket, and two cases cover a delete and a purge (gated on `ws` and `account_lifecycle`); `account_lifecycle` adds a purge case for the incoming offers' audit rows

## 0.181.0

### Minor Changes

- break: an account delete ends what was pending for the account — the offers made to it and the invites it issued — and an offer can't be made to a deleted account ([5d23f09](https://github.com/fuzdev/fuz_app/commit/5d23f09))
  
  - break: `account_delete` supersedes every pending role-grant offer made TO the account (`query_role_grant_offer_supersede_incoming`, reason `account_deleted`, an audit row each), as it already superseded the ones the account made. An offer made before a delete no longer waits it out and becomes acceptable after the undelete: an accept answers 400 `role_grant_offer_terminal`
  - break: `query_role_grant_offer_create` refuses a recipient that is not an active account (`RoleGrantOfferRecipientNotActiveError`) and a grantor that is not (`RoleGrantOfferGrantorNotActiveError`), treats a tombstoned actor of a live account as the mismatch, and takes `FOR SHARE` on both accounts in one statement (`query_account_lock_live_many`, id order) before its insert — so it runs inside the caller's transaction. `role_grant_offer_create` answers a deleted or missing recipient as `role_grant_assign` does: 404 `account not found`, or 400 `role_grant_offer_actor_account_mismatch` when an actor is named — a missing account was a 500, a deleted one a 200. A grantor or an invite's issuer deleted mid-request gets 401 `authentication_required` and nothing is created
  - break: `account_delete` and `account_purge` delete the unclaimed invites the account issued (`query_invite_delete_unclaimed_by_creators`, an `invite_delete` audit row each); a signup with one answers 403 `no_matching_invite`. Claimed invites are untouched. `invite_create` locks its issuer's account before its insert
  - role grants are kept through a delete and come back with the undelete; superseded offers and deleted invites do not. Every supersede cascade returns and audits its rows ordered by `created_at, id`; the last-admin guard locks its rows in account-id order
  - testing: `account_lifecycle` and `role_grant_offer_lifecycle` pin the above on both spines; `account_lifecycle` takes an optional `signup_path`. A consumer that calls `query_role_grant_offer_create` directly maps the two new errors; one that mints invites through `query_create_invite` for an issuer takes `query_account_lock_live` on the issuer first
- break: the `GET /verify` route is removed — the `account_verify` RPC action is the credential probe ([d593dd8](https://github.com/fuzdev/fuz_app/commit/d593dd8))
  
  - break: `create_account_route_specs` no longer mounts `GET /verify` (the empty-body nginx `auth_request` shim), which the Rust spine never served; the path answers 404 on both spines now. A deployment gating with `auth_request` needs a probe route of its own; `account_verify` answers the typed account over RPC
  - break: `create_account_route_shapes` returns `[login, logout, password]` — a positional destructure of four shapes loses its second slot
  - break: `TOKEN_SURFACES` no longer lists `account_verify`, and the `TokenSurface` type narrows with it; the spine mounts no route declaring `surface:account_verify`
  - break (testing): `rest_auth_route_suffixes` and `RestAuthRouteSuffix` lose `'/verify'`, so `find_auth_route(specs, '/verify', …)` throws
- break: bootstrap burns its token before the commit — a token file that can't be deleted refuses the bootstrap, and the token store replaces the filesystem deps ([10bd6b6](https://github.com/fuzdev/fuz_app/commit/10bd6b6))
  
  - break: the bootstrap token file is deleted inside the bootstrap transaction, last before the commit, where it was deleted after it. A file that can't be deleted answers the new 500 `token_file_undeletable` (`ERROR_TOKEN_FILE_UNDELETABLE`, `REST_TOKEN_FILE_UNDELETABLE`) with nothing created, the attempt charged and audited, and the window left open: give the server user write access to the token's directory and submit the same token again. The 500 that followed a successful bootstrap whose delete failed is gone, and so is `token_file_deleted` on `bootstrap_account`'s result. The burn unlinks the entry, counts a missing one as burned, and fsyncs the parent directory
  - break: `AppDeps` and `CreateAppBackendOptions` lose `read_secure_file` and `delete_file`. The live bootstrap options take `token_store: BootstrapTokenStore` in place of `token_path` — `create_file_bootstrap_token_store(runtime, path)` from the new `auth/bootstrap_token_store.ts` — and `BootstrapStatus` is `{available}`
  - break: `bootstrap_account(deps, token, input, {session_options})` takes `{db, token_store, password, keyring, log}`, mints the session inside its transaction through the new `create_capped_session` (`auth/session_queries.ts`, with `CreateCappedSessionOptions` and `CappedSession`), and returns `session_cookie_value` on success; `read_bootstrap_token` and `check_bootstrap_status` take the token store
  - break: `on_bootstrap(created)` receives a `BootstrapAccountCreated` (the account, actor and role grants) and no Hono context
  - break: `RuntimeDeps` gains `burn_secure_file` (`FsSecureBurnDeps`; `burn_secure_file_node`, and on the mock runtime)
  - break: the lock race loser closes its window and writes no audit row and no limiter charge; a missing `bootstrap_lock` row reads as unavailable, with an error log
  - break: `seed_dev_account` flips the bootstrap lock in the transaction that writes its account, so a seeded database is bootstrapped: seed after bootstrapping, or not at all on a database you mean to bootstrap
  - at boot `check_bootstrap_status` reads the lock first and warns about a token file left on a bootstrapped database (it would reopen bootstrap on an empty one), which a setup step that re-creates the token on every start now triggers
  - break: testing: `build_test_backend_paths().bootstrap_token_path` is `{root}/bootstrap/bootstrap_token`, a directory of its own. A test binary that took the harness root from the token's parent directory gets the wrong one: give its config a `daemon_token_dir_env` (an option of `make_default_ts_backend_config` and `make_default_rust_backend_config`) and read the root from that env var
  - testing: `create_dual_spawn_global_setup` takes an optional `before_bootstrap` hook
- feat: bootstrap refuses a token file with more than one hard link ([39ce9fc](https://github.com/fuzdev/fuz_app/commit/39ce9fc))
  
  - feat: `create_file_bootstrap_token_store` reads the token with `{require_single_link: true}`. A burn unlinks one name, so a token file with a second hard link would stay readable under the other; it is now refused as unreadable, like a symlink or a permissive mode: at boot the window reads unavailable with a warning naming the link count, and a bootstrap request answers 403 `already_bootstrapped`; a link made after boot answers 404 `token_file_missing` once and closes the window — either way nothing is created and the file is left in place. Both spines refuse alike
  - feat: `FsSecureReadDeps.read_secure_file(path, options?)` takes `SecureReadOptions` (`require_single_link`, `runtime/secure_file.ts`, with `assert_secure_link_count`); off by default, so every other secure read is unchanged — a hard-linked signing key still loads. A custom `FsSecureReadDeps` passed to the bootstrap token store must honor the option
  - testing: `MockRuntime.mock_fs_links` sets a mock file's link count (one when unset); `create_mock_runtime`'s secure read honors the option
- break: the conformance table pins the session cookie on every row, asserts the JSON-RPC error code, and gains the dead-credential principals ([91e22b2](https://github.com/fuzdev/fuz_app/commit/91e22b2))
  
  - break: `ConformanceCase.expect.set_cookie` (`SessionCookieEffect`: `'none' | 'clear' | 'set' | 'clear_then_set'`) states what a response does to the session cookie, and **omitted means `'none'`**: every HTTP row now fails on a `Set-Cookie` for the session cookie it doesn't declare. A row on a route that mints or clears (login, signup, bootstrap, logout, password change) states its effect, and so does any `/api` row whose request carries a session cookie that fails verification (`'clear'`, or `'clear_then_set'` on a login). The lines are compared byte for byte with `format_session_set_cookie` / `format_session_clear_cookie` (`cross_backend/session_cookie_effect.ts`: `classify_session_cookie_effect`, `find_session_cookie_mints`, `filter_session_set_cookies`)
  - break: a floor beside the fingerprint one: on the HTTP legs no response outside 2xx mints a session cookie (`assert_session_cookie`, exported), and a row expecting a mint on such a status is refused when the table is described
  - break: every RPC error row asserts `error.code`, on the HTTP and WS legs: the new `expect.error_code` when the row names one, else the code its status maps to (`http_status_to_jsonrpc_error_code`). A row whose refusal uses another code sharing that status (`invalid_request` at 400) now fails until it states it
  - `expect.error_reason: null` requires an RPC error to carry no `data.reason`, where a reason-less denial was pinned by status alone. `check_conformance_cases` (exported, run when the table is described) throws on `error_reason: null` or `error_code` on a REST row, whose error body always names its code
  - break: `ConformancePrincipal` gains `tampered_cookie`, `wrong_daemon`, `unknown_bearer`, `revoked_session`, `revoked_token` and `expired_token`, each on a transport carrying only that credential; none is a WebSocket case, and neither is a row whose `set_cookie` isn't `'none'`
  - break: `TestFixture` requires `mint_revoked_session`, `mint_revoked_token` and `mint_expired_token` (`default_cross_process_setup` and the in-process setup provide them; a hand-built fixture adds them). Each proves its credential authenticated before killing it (`assert_credential_authenticates`, exported — it needs `account_verify` mounted) and that the revoke removed a row. `mint_expired_token` mints an account of its own, shortens its token to `EXPIRED_TOKEN_SHORTEN_SECONDS` (`query_shorten_credential_expiry`, the statement behind `_testing_shorten_credential_expiry`, which a cross-process backend must mount) and waits `EXPIRED_TOKEN_WAIT_MS`, on both fixtures — one real-time wait per `expired_token` row, in-process too
  - break: `ConformanceCaseResponse`, `RpcCallRawResult` and `DifferentialRawResponse` carry `set_cookies`, every `Set-Cookie` line in order; `normalize_differential_response` takes the session cookie's name as a second argument and `DifferentialResponse` gains `session_cookie`, so the differential fails a row where one backend clears or mints and the other doesn't, at the path `session_cookie`
  - `mint_test_session` also returns the session's `session_hash`
- break: a route handler takes the route context and never the Hono context — `(route) => result` — with the validated `input`, `params` and `query`, `auth`, and the request readers on it; `RouteSpec.response_headers` declares a route's static headers ([26fa5c5](https://github.com/fuzdev/fuz_app/commit/26fa5c5))
  
  - break: `RouteHandler` is `(route: RouteContext) => RouteResult`; a handler written `(c)` or `(c, route)` no longer typechecks. What it read from `c` is a field of `route`: `get_route_input(c)` / `get_route_params(c)` / `get_route_query(c)` (all three removed) → `route.input` / `route.params` / `route.query`, typed from the spec's schemas (`params` and `query` are `undefined` on a route that declares none; `input` is `null` on one with no body); `get_request_context(c)` / `require_request_context(c)` → `route.auth`; `get_resolved_auth(c)` → `route.credential`; `get_client_ip(c)` → `route.client_ip`; `c.req.raw.signal` → `route.signal`; `has_test_context_preset(c)` → `route.has_test_context_preset`; `c.req.query(name)` → `route.query_first(name)`; `read_json_body(c.req)` → `route.read_json_body()`; `get_header_lines(c, name)` → `route.header_lines(name)`; `c.req.raw` → `route.request`; the socket's peer address → `route.connection_ip` (recorded by the trusted-proxy middleware, not normalized, `null` without it). Middleware, the authorization phase and the WebSocket upgrade keep the Hono context and their helpers
  - break: `route.auth` is typed from the spec's `auth` by `RequestContextForAuth` (`auth/request_context.ts`) — a `RequestActorContext` on an actor-required route, a `RequestContext` on an account-required one, else `RequestContext | null` — and a handler of a required tier throws (a 500) rather than run without the context its type promises, where a handler's own `?? null` fallback used to decide. A spec spread with its `auth` loosened answers 500 on every request. `HandlerForSpec` (`actions/action_types.ts`) narrows an action handler's `ctx.auth` by the same type
  - break: `get_public_account_id` takes the route context (`{credential}`), not the Hono context. A `reads_credential` handler reads the account through it and never off `route.credential`, so a scope-narrowed API token stays the anonymous caller
  - break: `TypedRouteHandler`, `RouteShape`, `define_route`, `define_route_shape` and `attach_route_handler` gain trailing type parameters for the input, params and query schemas; explicit type arguments to `RouteShape` need them
  - feat: `RouteSpec.response_headers` — static headers every answer of the route carries from its entry on: its own validation and guard refusals, the handler's result, the error catch's 500 and 503. Checked at registration (a raw result's header rules; `Content-Type`, `Content-Length`, `Set-Cookie` and the hop-by-hop names refused), listed on `AppSurfaceRoute.response_headers`, and a result that names a declared header itself is refused. The RPC `GET` declares its `Cache-Control: no-store` there in place of a write in its handler; its answers are unchanged
  - feat: `route.close_connection()` answers with `Connection: close` whatever the result, the error catch's included (a raw result may not carry the header); an SSE answer after it is refused
  - fix: on `HEAD` the spine releases what a stream body holds — it cancels a raw stream body and closes an SSE stream, running its close listeners — and answers the headers with no body. A `HEAD` on an SSE route used to leave the stream admitted with nobody reading it, and on Node kept the connection open; its answer now leaves out `Connection: keep-alive`. A raw stream's `cancel` must release its source. No other `HEAD` answer changes
  - break: `route_raw` refuses a `Content-Length` with a leading zero, one past the safe integer range, and one on a 204 or 205 — values Node sent as written and Bun rewrote or dropped — and a `Uint8Array` left out of bounds by a shrunk resizable buffer
  - break: `PerformActionInput.auth` (a `ResolvedAuth`) is renamed `credential`
  - break: `apply_route_specs` refuses at registration a `GET` spec whose `input` is not `literal(null)` (a `GET` carries no body, so nothing validated that input, and the handler's `input` and the surface's `input_schema` described a value that never arrived); declare its fields on `query`. `generate_app_surface` still describes such a spec without registering it, and `assert_mutation_routes_use_post` still flags it
  - feat: in DEV, a response that should lead with a `Set-Cookie` line a middleware recorded (`EXPECTED_FIRST_SET_COOKIE_KEY` in `hono_context.ts` — the session middleware's clear of an invalid cookie) and doesn't is logged naming the method and path (`create_dev_set_cookie_check`, `http/dev_set_cookie_check.ts`, mounted by `create_app_server`): a consumer's own middleware or raw Hono route answering under `/api` with a `Response` it made. An accepted WebSocket upgrade is skipped
  - testing: a hand-built `RouteContext` (a test calling a spec's `handler` itself) needs the new fields
  - migrate: a handler's `c.header(name, value)` for a header every answer carries becomes the spec's `response_headers`; one a single answer carries goes on a `route_raw` result's `headers`. `c.header('Connection', 'close')` becomes `route.close_connection()`. `c.req.param(name)` becomes a `params` schema on the spec and `route.params`. A header presence check ported from `c.req.header(name) === undefined` reads `route.header_lines(name).length === 0` (`route.request.headers.get(name)` answers `null`, not `undefined`). A `HEAD` branch that released a stream by hand is deleted
- break: one grammar for the three credential headers on both spines — the session cookie is written raw and read verbatim, so sessions minted before this stop verifying and every user logs in again ([286182f](https://github.com/fuzdev/fuz_app/commit/286182f))
  
  - break: the session cookie value is written raw, never percent-encoded, in the Rust spine's exact `Set-Cookie` string — `name=value; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=N` — and read back verbatim. A cookie minted by an earlier version is percent-encoded, reads as invalid, and is cleared: one forced re-login on deploy. A session cookie now verifies on either spine, whichever minted it
  - break: `SessionOptions.cookie_options`, `SessionCookieOptions` and `session_cookie_options` are removed, with the surface diagnostics that warned of a weakened cookie. The attributes are fixed (`SESSION_COOKIE_ATTRIBUTES`), as on the Rust spine, so `Secure` can't be turned off: a deployment on plain HTTP off localhost can no longer hold a session
  - break: the session cookie is read from the request's `Cookie` lines by `read_session_cookie_value` (`auth/credential_headers.ts`), not a framework cookie parser: several lines read as their `; ` join, each pair is stripped of SP and HTAB only, the first pair beginning `<name>=` wins, and its value is taken as sent. A percent-encoded or quoted value, `name = value`, and a valid cookie behind an invalid first pair of the same name no longer authenticate
  - break: an empty session cookie value (`name=`) is present and invalid — `parse_session('')` returns `null` and `process_session_cookie('')` answers `'clear'`, where both read it as no cookie. `get_session_cookie` returns `string | null`
  - break: `set_session_cookie` throws on a cookie name or value outside RFC 6265 (`is_cookie_name`, `is_cookie_value`), so a `SessionOptions.encode_identity` must emit cookie-octets (a non-string is refused too, so a test keyring whose `sign` returns `undefined` fails; `create_stub_app_deps().keyring.sign` now answers a string); `create_app_server` throws at assembly on a session cookie name that is no cookie-name, and on session options that can't mint: it mints one sample cookie through them, calling `deps.keyring.sign` once, so a keyring test double needs `sign`
  - fix: an `Authorization` or `X-Daemon-Token` header sent on two lines is discarded — the request continues without that credential. On a Node WebSocket upgrade a repeated `Authorization` authenticated with its first line, since `@hono/node-server` builds an upgrade's headers from Node's deduplicated view; the credential legs now read the request's raw header lines (`get_header_lines`, `http/header_lines.ts`) where the runtime provides them
  - the clearing `Set-Cookie` for an invalid session cookie is the fixed string `format_session_clear_cookie` gives (`format_session_set_cookie` gives the minting one), on every response the context builds and ahead of the route's own cookies
  - `auth/daemon_token.ts` adds `DAEMON_TOKEN_REGEX` and `is_daemon_token_shaped`; `read_bearer_token` and `read_daemon_token` (`auth/credential_headers.ts`) are the legs' readers
  - DEV only: `X-Fuz-Auth-Debug` reports a discarded bearer or daemon token only when the header read as a well-formed token
  - testing: `cross_backend/credential_conformance.json` is the shared table of raw header lines and their reading, run by `describe_credential_conformance_cross_tests` through the new `_testing_credential_read` backdoor (`testing_credential_read.ts`, in `TESTING_BACKDOOR_METHODS`) and by `describe_credential_conformance_wire_cross_tests` over raw sockets. Both are in `SUITE_NAMES`, so `describe_spine_cross_suites` runs them: the first skips itself where the backdoor is undeclared; the second needs `SECRET_FUZ_COOKIE_KEYS` in the config's env (or `cookie_keys` in `overrides`), `account_verify` on the RPC endpoint admitting all three credentials, the login route, and — with `capabilities.ws` — an upgrade that admits each credential with no `Origin`; it takes a `setup` with no `extra_actors`, with `capabilities.ws_account_actions` reads `account_verify` on the socket too, and seeds its own two `extra_accounts` (`CREDENTIAL_SESSION_ACCOUNT_USERNAME` with `CREDENTIAL_SESSION_ACCOUNT_PASSWORD`, `CREDENTIAL_BEARER_ACCOUNT_USERNAME`). `_testing_credential_read` takes at most `TESTING_CREDENTIAL_READ_LINES_MAX` lines of `TESTING_CREDENTIAL_READ_LINE_LENGTH_MAX` characters, and refuses any other `lines` `invalid_params` with `invalid_header_line`. A config declaring the whole `TESTING_BACKDOOR_METHODS` list must mount the new action on its binary
  - break: testing: `describe_credential_header_robustness_cross_tests` drops its two duplicated-header cases (`duplicate X-Daemon-Token (valid + conflicting) never escalates → one non-2xx response`, `duplicate Authorization bearer headers (both garbage) do not authenticate → one non-2xx response`), now exact rows of the wire suite, and `CredentialHeaderRobustnessCrossTestOptions.daemon_token` with them
  - testing: `transports/ws_raw_client.ts`'s `connect_raw_ws` takes `header_lines` (the upgrade's header lines as written, so a name can repeat) and returns the `handshake` head; `transports/raw_http.ts` adds `raw_http_request` (a request framed from an array of header lines, so a name can repeat) and `raw_http_header_values` (every value of one response header); the fetch transport's jar drops a cookie cleared with `Max-Age` of zero or less, as a browser does
- fix: a login or an API-token creation in flight across a password change or an account delete no longer mints a credential that survives it ([76185c8](https://github.com/fuzdev/fuz_app/commit/76185c8))
  
  - fix: a login verified the password outside any transaction and inserted its session in a fresh one that re-checked nothing, so a login racing a password change kept a session from the old password, and one racing a delete held a session that came back with the undelete; `account_token_create` raced the same way. Each mint now runs first, in its transaction, a locked re-check of the account row (`query_account_lock_verified` — live and still the verified hash — for login; `query_account_lock_live` then `query_session_is_live` for token creation). The lock is `FOR SHARE`, which the change's and the delete's write to that row waits on and waits for. A login that loses is refused exactly as a wrong password is (401 `invalid_credentials`, no cookie, the same rate-limit and audit treatment); a token creation that loses gets the dispatcher's 401 `authentication_required`. The Rust spine has the same fix
  - fix: the session and bearer legs resolve a credential whose account is tombstoned as no credential — the anonymous 401, where they answered 500 `account_vanished` — and such a token records no use
  - break: `query_validate_api_token(deps, raw_token)` no longer takes `ip` and `pending_effects` and no longer records a use; a caller that authenticates with it calls `query_api_token_touch(deps, id, ip)` itself once it accepts the token
  - testing: a suite that mocks `account_queries` and drives `POST /login` mocks `query_account_lock_verified`; one that mocks `api_token_queries` behind the bearer middleware adds `query_api_token_touch`; `BearerAuthMocks` gains `mock_touch`, and a bearer case with a valid token sets `mock_find_by_id_result`; a direct `account_token_create` call needs a live session on its context
- break: `xfail_until` requires the failure it expects, and the cross-backend harness's tests that couldn't fail now can ([d35e223](https://github.com/fuzdev/fuz_app/commit/d35e223))
  
  - break: `xfail_until(marker, name, fn)` takes an `XfailMarker` — `{tracking_id, reason, fails_with}` — in place of `(tracking_id, reason, name, fn)`. `fails_with` (`XfailMatcher`) is a `RegExp` tested against the thrown error's message or a predicate over the thrown value. The test passes only when the body throws a failure the matcher accepts; any other throw is red, naming the tracking id, with the original as `cause`; a matcher that throws is red, naming the tracking id and the body's failure, with the matcher's error as `cause`; and a body that passes is red with "gap closed — remove the marker". It registers a plain `test` (no longer `test.fails`), so a body that hits the test timeout is red where under `test.fails` it passed; the label is unchanged. `run_xfail(marker, fn)` and `xfail_matches(matcher, error)` are exported
  - break: `ConformanceCaseXfail` is removed — `ConformanceCase.xfail` is an `XfailMarker`. `RpcParamsXfail` extends `XfailMarker`, and `transport_composition`'s `multi_actor.xfail` takes one, so every xfail entry states its `fails_with`. An `RpcParamsXfail` case's body throws the case's failure text whole (status and body), so a `fails_with` regex can match the answer, not only the case label; the conformance table's and the front-door table's failure messages carry the values they compare for the same reason
  - break: renamed tests, for consumers keying `exclude_cases` on test-name paths: `cross-process websocket > anonymous upgrade is refused` is `cross-process websocket > anonymous upgrade is refused with 401`; `cross-process websocket > disallowed-origin upgrade is refused` is `cross-process websocket > disallowed-origin upgrade is refused with 403`; `per-account session cap parity > logging in N times evicts the oldest session (newest cookie resolves, first does not)` is `per-account session cap parity > logging in N times evicts the oldest session (the newest M resolve, the first does not)` (N the cap plus one, M the cap)
  - testing: `ws_transport.ts`'s `create_ws_transport` rejects a refused upgrade with `WsUpgradeRefusedError`, carrying the refusal's `status` and `body`; its message reads `ws upgrade to <url> refused: Unexpected server response: NNN` where it read `ws upgrade to <url> failed: Unexpected server response: NNN`. The refused connection is closed once the body is read, and a body that hasn't ended within `WS_REFUSAL_BODY_TIMEOUT_MS` is cut off, rejecting with what arrived. `ws_endpoint.ts` adds `assert_ws_upgrade_refused(open, status)`, which the WS suites use in place of matching the status in the message
  - testing: `integration_helpers.ts` adds `to_principal_transport(principal, fixture)` (and `PrincipalTransports`): the daemon-token principal goes cookie-free and without an `Origin`, the public principal cookie-free with the default `Origin`, and the session principals through the fixture's transport. The REST and RPC round trips and the data-exposure 2xx sweep send through it, so cross-process a daemon-gated call is no longer refused for its credential type behind the keeper's session cookie and passed as a refusal, and a public route or method is called anonymously on both legs (cross-process it was called as the keeper). An RPC success fixture's own `headers` go cookie-free with the default `Origin` and must carry a session `Cookie`
  - testing: the REST and RPC round trips fail a 403 `credential_type_required` to any credentialed principal (`assert_route_authenticated`, `assert_rpc_authenticated`, over the new `is_credential_type_refusal`): the principal was picked because the auth admits its credential type, so that refusal means the credential never arrived as sent. A method or route admitting neither a session nor the daemon token (an API-token-only one) can't be driven by the round trip and goes in its skip list
  - testing: `setup.ts` adds `match_testing_reset_seeds`, which `default_cross_process_setup` runs on every `_testing_reset` answer: seeded accounts are matched to the requested `extra_accounts` by username (lowercased) and `extra_actors` by name, never by position, and a missing, extra, or duplicated seed throws naming the backend
  - testing: the integration suite's bearer probes (a valid bearer authenticates, another account's bearer still works, a bearer before and after a password change) and the data-exposure suite's unauthenticated sweep send cookie-free, so the keeper's session cookie can't answer for them; the bearer-with-`Referer` probe sends no `Origin`, so the `Referer` is what discards the bearer
  - testing: `describe_cross_process_ws_tests` requires the anonymous upgrade refused 401 and a disallowed-origin upgrade carrying the keeper's valid session refused 403, with the refusal body's `error` `forbidden_origin` where the backend declares `capabilities.ws_refusal_body`; `describe_ws_role_gated_cross_tests` requires the re-upgrade after a revoke refused 403 by the refusal's status
  - testing: `describe_cross_process_sse_tests` proves each close case's stream admitted (a broadcast `app_settings_update` frame read on it) before revoking; the data-frame case requires the frame to be the `session_revoke_all` row naming the account it revoked; the session-scoped close has a second session revoke the first, closing the named session's stream while the caller's stays open and receiving; the per-session cap case, given `rpc_path`, proves every survivor open by a frame written after the overflow; `login_path` is a new option for the session-scoped case's second login
  - testing: `describe_session_cap_cross_tests` holds every one of the newest `max_sessions` sessions authenticating and the session list at exactly the cap, and its eviction case asserts the close reason and that a socket on a kept session stays open and dispatching; `describe_role_grant_offer_notification_ws_tests` asserts the permission-revoked close reason
  - testing: `cross_backend/session_login.ts` adds `login_fresh_session(fixture, options)`, one more session of an account on a jar of its own
- break: one strict reader per gate header, over the lines the client sent ([a62f9c6](https://github.com/fuzdev/fuz_app/commit/a62f9c6))
  
  - break: `Origin`, `Referer`, `Host` and `Content-Type` are read from the request's header lines (`get_header_lines`) by the pure readers of the new `http/request_headers.ts` — `read_origin`, `read_host`, `read_content_type`, each a `HeaderRead` (`absent`, `one`, `refused`). An empty line, a second line, a byte off the grammar, or a comma anywhere in the value reads `refused`, so a repeat is refused the same on a runtime that shows each line and on one that joins them. The Rust spine's `fuz_http::request_headers` reads the same rule; `testing/cross_backend/request_header_conformance.json` holds both to it
  - fix: on `@hono/node-server` a WebSocket upgrade's own `Headers` drop empty values and keep the first `Host` and `Referer` line, so an upgrade with an empty `Origin` passed the origin check, a bearer or daemon token beside an empty `Referer` authenticated, and a loopback `Host` ahead of a second one passed the host gate. The upgrade is now read line by line like every request: 403 `forbidden_origin`, the credential discarded, 403 `forbidden_host`
  - break: a `Content-Type` sent twice, empty, off the `type/subtype` grammar, or holding a comma is 415 `unsupported_content_type` on every `POST` route, `raw_body` routes included (two lines whose first carried a parameter read as JSON once joined; a `raw_body` route took two lines, or an empty one)
  - break: `is_browser_context` moves from `http/origin.ts` to `http/request_headers.ts` and takes `(origin_lines, referer_lines)`; `is_cors_simple_content_type`, `is_json_content_type` and `is_post_content_type_refused` take the `HeaderRead` of `read_content_type` in place of the header string; `allows_request_hosts` refuses a `Host` holding a comma
  - testing: the `request_header_conformance_wire` suite joins `describe_spine_cross_suites` (each table row as an RPC `POST` and as a WebSocket upgrade over a raw socket; it assumes the backend's own origin allowed, and `overrides` names another). `BackendCapabilities` gains the required `ws_upgrade_runtime_refusals` and `host_gate` — the family defaults carry both (`host_gate: true`), a hand-written capabilities literal adds them; a backend running with `host_gate: false` declares it and skips only the rows the host gate refuses. `RawHttpRequest.host` takes `null` and `connect_raw_ws` a `host` option, to send a request's own `Host` lines; the `CREDENTIAL_*_ACCOUNT_*` constants move to `testing/cross_backend/credential_wire.ts`. A consumer's Rust backend needs the fuz spine that refuses a repeated `Content-Type`
- break: the query string and path params are decoded strictly — an escape that doesn't decode is refused, never left literal ([032afd8](https://github.com/fuzdev/fuz_app/commit/032afd8))
  
  - break: every query and path-param read goes through the readers of the new `http/request_target.ts` — `read_query_pairs` and `read_path_segment`, each a `Result` refusing a `%` not followed by two hex digits (`malformed_escape`) and decoded bytes that are not UTF-8 (`invalid_utf8`). Hono left a whole run of escapes literal when one failed, so `%FF` and `%25FF` reached a handler as the same text; the Rust spine wrote U+FFFD. Both now refuse, by the same rule (`fuz_http::request_target`), held to `testing/cross_backend/request_target_conformance.json`. `+` is still a space and the first occurrence of a key still wins
  - break: a route with a `params` schema answers 400 `invalid_route_params` (no `issues`) to a param that doesn't decode, whatever the schema — a free-text param no longer receives `%FF` as text. A route with a `query` schema answers 400 `invalid_query_params` to an undecodable escape in any key or value. The RPC `GET` answers `invalid_request` on `id: null` with reason `undecodable query string` (`RPC_GET_UNDECODABLE_QUERY_REASON`), ahead of the method lookup and the per-action 401. A WebSocket upgrade answers 400 `invalid_query_params` after the 401 and the scope gate; `GET /account/status` the same after its anonymous 401, and declares it. A route that reads no query refuses nothing in it
  - break: `RouteContext.query_first(name)` is replaced by `RouteContext.query_pairs` (a `QueryPairsRead`), read with `query_first(pairs, key)` from `http/request_target.ts` — a handler reading an undeclared key decides how an undecodable query is refused in its own shape
  - testing: the `request_target_conformance_wire` suite joins `describe_spine_cross_suites` (each `wire` row sent over a raw socket as written); `create_rpc_envelope_cases` gains the GET undecodable-query case; `raw_http_error_code` reads a JSON refusal's `error`. A consumer's Rust backend needs the fuz spine of the same change
- break: route results are data and the spine builds the response after the commit — `route_raw` takes `{status, headers, body}`, a session cookie rides on `route_ok`, and an SSE route answers with `route_sse` ([9318bf7](https://github.com/fuzdev/fuz_app/commit/9318bf7))
  
  - break: `route_raw({status, headers?, body?})` replaces `route_raw(response)`; a handler can no longer return a `Response` (`RouteRaw.response` is gone). The result is checked inside the route's transaction (a refusal is a 500 and a rollback): the status is an integer 200–599; no header in `ROUTE_RAW_REFUSED_HEADERS` (`set-cookie`, `connection`, `keep-alive`, `proxy-connection`, `transfer-encoding`, `te`, `trailer`, `upgrade`), no name twice in any case, no empty value; a body needs a `Content-Type` and can't ride a 204, 205 or 304; `Content-Length` is one run of digits and, with a text or bytes body, equals its byte length (free with no body or a stream); the body is `null`, a string, a `Uint8Array` an unlocked `ReadableStream`; bytes over a detached buffer are refused. A stream body the route ends up not answering with is cancelled
  - break: the response is built after the commit, by `emit_route_response`, from what `prepare_route_response` checked inside the transaction (`PreparedRouteResponse`); `to_route_response` is removed. A response that can't be built after the commit is logged naming the route and answered 500
  - break: `route_ok(value, {set_cookie?})` carries the success's own `Set-Cookie` lines (`RouteOk.set_cookie`, `[]` when none — a deep-equal against `{ok, value}` now fails), written after the context's. `set_session_cookie`, `clear_session_cookie`, `create_session_and_set_cookie` and `CreateSessionAndSetCookieOptions` are removed: build the line with the new `session_cookie_header(signed_value, options)` or `clear_session_cookie_header(options)` (`auth/session_cookie.ts`) and return it on the result; mint with `create_capped_session`. A failure can't carry a cookie
  - fix: a cookie is sent only for work that committed. A login or signup whose commit failed answered its 500 carrying the new session's cookie, and a logout whose commit or audit write failed answered with the clear while the session stayed live
  - fix: every route result carries the clearing `Set-Cookie` for an invalid session cookie, a raw answer of any body kind and an event stream included, since the spine builds them all through the context
  - break: an SSE route opens its stream with `route.open_sse(options)` (`RouteContext.open_sse`, required; `RouteOpenSseOptions`, `RouteSseOpener`) and returns `route_sse(stream)` (`RouteSse`). Opening writes nothing on the context: the response is built when the route answers, with `SSE_RESPONSE_HEADERS` (`realtime/sse_constants.ts`), so a route that opens a stream and then refuses no longer answers with the stream's framing headers; a stream it opened and didn't answer with is closed. `create_sse_stream` (`realtime/sse.ts`, returning `OpenedSseStream`) is the opener `create_app_server` wires; `create_sse_response` keeps its signature for a handler outside the route system; a hand-built `RouteContext` (a test calling a spec's `handler` itself) must supply `open_sse`
  - break: `apply_route_specs(app, specs, resolver, log, db, {authorize?, open_sse?})` takes its sixth parameter as an options object (`ApplyRouteSpecsOptions`); a hand-assembled app passes `open_sse: create_sse_stream`, or a route that opens a stream answers 500
  - testing: `stub_handler` answers a `route_raw` text result
  - migrate: a `c.text(body, status, headers)` or `new Response(body, {status, headers})` passed to `route_raw` becomes `route_raw({status, headers: {'Content-Type': …, ...headers}, body})` — a body needs its `Content-Type` spelled out. A pass-through of foreign headers (a CGI head) must drop `ROUTE_RAW_REFUSED_HEADERS` names itself, since the prepare refuses them rather than dropping them, and must give a `Content-Type` when the source omits one. A file download needs no `Content-Length`; a stated one must equal the byte length. A test that read a handler's `Response` through `to_route_response(c, result)` reads `emit_route_response(c, prepare_route_response(result, {label, opened_sse: new Map()}))`
- break: the server routes on the raw path, and a request no route answers gets one answer on both spines — 405 with `Allow`, or a 404 that is JSON under `/api/` ([45a1ed5](https://github.com/fuzdev/fuz_app/commit/45a1ed5))
  
  - break: `create_app_server` builds its app with `getPath: get_request_path` (`http/request_target.ts`): nothing is percent-decoded before the router, so `/%61pi/x` no longer reaches `/api/x`, as on the Rust spine. The auth scope, the origin carve-outs, the invalid-cookie clear and the DEV route lookup read that same raw path. `decode_route_path` is removed; `find_route_spec` and `resolve_valid_path` read the raw path
  - break: a method a routed path doesn't serve answers 405 `{"error":"method_not_allowed"}` with `Allow` naming the methods the path serves (`HEAD` wherever `GET` is) — where it fell through to Hono's text 404 — on every routed path, a WebSocket endpoint's and `OPTIONS` included. A path no route serves answers 404: `{"error":"route_not_found"}` under `/api/`, the plain-text `404 Not Found` (`NOT_FOUND_TEXT`) elsewhere. Both come from `server/unmatched_route.ts`, the app's `notFound`, after the host gate and the origin check and ahead of authentication, carrying the invalid-cookie clear. New codes `ERROR_METHOD_NOT_ALLOWED` and `ERROR_ROUTE_NOT_FOUND`
  - break: static serving names each file outright (`ServeStaticOptions.path`), since Hono's `serveStatic` refuses a request path holding a `%`: a path with an escape is decoded once (`to_static_file_path`), and the SPA fallback serves its file whatever the client route's spelling — so an escaped spelling the old decoded routing answered 404 (an encoded `%25` or `%2F`, a malformed escape, a doubled slash) now gets the SPA page, like any other client route outside `/api`. A custom `is_spa_route` receives the raw path
  - testing: `assert_response_matches_spec` fails an answer no route gave (the 405, the JSON `route_not_found`, the plain-text 404) even where the route declares a 404, so a route on the surface that a backend doesn't mount is never a pass. `request_target_conformance.json` gains the routing rows, with `expect.allow` (a set; `[]` for absent), `text`, `media`, `clears_session`, and per-row `origin`, `host`, `headers`; a row's `requires` is a list, and the wire leg runs one test per requirement set. `BackendCapabilities` gains `runtime_resolves_dot_segments` and `spine_fallback` (both family defaults): a backend serving its own static or SPA fallback outside `/api` states `spine_fallback: false` and keeps the rest of the leg. A consumer's Rust backend needs the fuz spine of the same change, and its own fallback must hand an unmatched `/api/` path to the spine's (`route_not_found`)

### Patch Changes

- the cross-backend suites pin four lifecycle end states ([4ce9245](https://github.com/fuzdev/fuz_app/commit/4ce9245)) ([testing](https://github.com/fuzdev/fuz_app/commit/testing))
  
  - `account_lifecycle`: a session and an API token minted before a delete stay refused after the undelete, and a fresh login authenticates (gated on `account_lifecycle`); a password change ends every session and API token of the account while another account's session stays live, and only the new password logs in (ungated — it needs the REST login and password routes). The suite takes optional `login_path` / `password_path` options, defaulting to the spine's
  - `role_grant_offer_lifecycle`: an accept after a decline or a retract answers 400 `role_grant_offer_terminal` and grants nothing; a replayed accept answers the first grant
  - `token_lifetime`: a bearer sent beside a winning session is never looked up, and the request acts as the session's account

## 0.180.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([1990b4d](https://github.com/fuzdev/fuz_app/commit/1990b4d))
  
  Breaking dependency changes:
  - @fuzdev/fuz_ui: 0.230.0 → 0.231.0 (minor)

## 0.179.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([dcecf8a](https://github.com/fuzdev/fuz_app/commit/dcecf8a))
  
  Breaking dependency changes:
  - @fuzdev/fuz_util: 0.81.0 → 0.83.0 (minor)
  - @fuzdev/fuz_css: 0.81.0 → 0.83.0 (minor)
  - @fuzdev/fuz_ui: 0.227.0 → 0.230.0 (minor)
- feat: the frontend side of rooms, and WebRTC over them — a room client, a peer with perfect negotiation, and a full-mesh call, every side effect injected ([fe95509](https://github.com/fuzdev/fuz_app/commit/fe95509))
  
  - `actions/room_client.svelte.ts`: `RoomClient` (`new RoomClient(rpc, {acting?, log?, set_timeout?, clear_timeout?})`) keeps a reactive `RoomState` per room (`client.room(room_id)`) — `members`, `seat`, `seat_status`, `watching`, `ended`, `watch_ended`, `error`, `local_state` — over the WS-only `room_*` verbs. `join`, `leave`, `watch`, `unwatch`, and `set_state` record a want that one runner per room converges on, one request at a time; `send` relays at once. Every verb runs untracked, so an `$effect` may call one. Listeners are isolated: one that throws is logged and the rest still hear. Events before a join's or watch's answer are buffered and replayed past its `seq`, a live room drops events at or below its last `seq`, and a message reaching a watch while the join is in flight is held for the seat. A seat lost to a disconnect is rejoined on the next connection with `rejoin_of` (a `room_seat_moved` refusal ends it as moved, a `rate_limited` one is retried after its `retry_after`, up to `ROOM_REJOIN_RATE_LIMITED_RETRIES_MAX` times); one lost to `room_seat_lost` is not. The client follows the connection with its own effect (`sync_connection()` stays public), `receive(method, params)` takes the pushed `room_*` notifications (`is_room_notification_method`), `add_listener` subscribes a `RoomListener`, and `dispose()` leaves every seat and drops every watch. `create_room_rpc(socket)` builds its `RoomRpc` straight over a `FrontendWebsocketClient`'s `request`, never through the RPC client's HTTP fallback, its answers read forward-compatibly
  - `rtc/rtc_signal.ts`: the signal envelope a room payload carries — `{"rtc": 1, "description": {type, sdp}}` or `{"rtc": 1, "candidate": RTCIceCandidateInit}` (`RTC_SIGNAL_VERSION`, `encode_rtc_signal`, `decode_rtc_signal`, which answers `not_rtc_signal` for a room's other payloads)
  - `rtc/rtc_peer.svelte.ts`: `RtcPeer`, one `RTCPeerConnection` to one remote member over `RtcPeerDeps` (`create_peer_connection`, timers; `create_rtc_peer_deps` for the browser), with perfect negotiation (`rtc_peer_is_polite`: the lower member id yields), candidates queued until the remote description is set (those arriving while an offer is ignored fail silently), ICE restarted on failure and after a lasting disconnect (`RTC_ICE_DISCONNECTED_RESTART_MS`), and fixed transceiver slots (`RtcSlot`, `RTC_VOICE_SLOTS`) so `set_track` is a `replaceTrack` with no renegotiation (the slot list is protocol: changing it bumps `RTC_SIGNAL_VERSION`); remote media is `remote_tracks` by slot. It takes a `send(signal)` function and an `on_signal` entry, never a transport
  - `rtc/rtc_mesh.svelte.ts`: `RtcMesh`, a full-mesh call over an `RtcMeshRoom` (`RoomState` is one) — a peer per other member while seated, closed when a member leaves or the seat ends, the local tracks fanned out to every peer (`set_track`), each peer's signals sent one at a time, ICE servers a list or a function of the seat (for credentials the join answer's `extra` carries), messages addressed to another member dropped, and any topology but `mesh`, or a peer that can't be made, reported in `error`
- feat: rooms over a WebSocket endpoint — the twin of the Rust spine's `fuz_realtime::RoomRegistry` and `fuz_actions::room`; breaking for cross-backend configs, which now state the `rooms` mount flag ([fd0894d](https://github.com/fuzdev/fuz_app/commit/fd0894d))
  
  - `actions/room_registry.ts`: `RoomRegistry` (`new RoomRegistry(connections, options)`) seats members in rooms keyed by a consumer's `RoomId`, each seat with a random `MemberId`, relays opaque payloads to one member or the room, holds a small member state, and serves occupancy watches; every room event carries a per-room `seq`. Joins and watches run in two phases (`reserve_seat` / `admit_seat`, `reserve_watch` / `admit_watch`) around the consumer's authorizer, so an `evict(target, reason)` landing mid-authorizer still reaches the request; `exclusive` keeps one seat per actor across the registry, newest admitted winning, with a rejoin tombstone (`rejoin_of` → `seat_moved`). A connection's seats and watches are released when its socket closes, through one listener per connection
  - `actions/room_action_specs.ts`: the six WS-only verbs (`room_join`, `room_leave`, `room_send`, `room_state_set`, `room_watch`, `room_unwatch`, in `all_room_action_specs`) and the six `room_*` notifications (`room_notification_action_specs`, `room_notification_actions` for a WS action list), their schemas, the `ERROR_ROOM_*` reasons, the `DEFAULT_ROOM_*` bounds, and `json_escaped_len`, the bytes a payload or state adds to a frame (byte for byte the Rust count; a lone surrogate counts 6, as `JSON.stringify` writes it)
  - `actions/room_actions.ts`: `create_room_actions({registry, authorize, limiter}, {join_extra?})` builds the verbs — mount them on a `ws_endpoints` entry only, never an RPC endpoint. `RoomAuthorize.authorize({actor_id, account_id, room_id, access}, db)` decides each join and watch on a read of its own (never the request's role grants); `{allow: false}` answers `room_not_found`. `room_join` and `room_watch` take the per-account rate-limit class; `RoomRateLimiter` (`DEFAULT_ROOM_RATE_LIMIT`) bounds each connection's joins, sends, and state sets by count and escaped bytes, and `create_room_actions` throws when it can't cover a max-size payload or state (`check_room_limits`)
  - `ConnectionRegistry.socket_signal(connection_id)`: an admitted connection's socket signal, which every close path aborts
  - `auth/role_grant_queries.ts`: `query_actor_has_active_global_role(deps, actor_id, role)`, the actor-keyed live read of a global grant
  - testing: the action manifest marks a WebSocket-only method `transport: 'ws'` and omits the key on every other entry, so a manifest with no WebSocket-only method is unchanged (`build_action_manifest(specs, ws_only_specs?)`, `create_testing_action_manifest_action(mounted, ws_only?)`); `ActionManifestEntry` accepts the optional key
  - testing: `_testing_room_evict` (`create_testing_room_evict_action(registry)`, mirrored by `fuz_testing::create_testing_room_evict_action_spec`) joins `TESTING_BACKDOOR_METHODS`; a backend that doesn't mount it leaves it out of `capabilities.testing_backdoors`, as with the other backdoors
  - break: a cross config declaring the whole `TESTING_BACKDOOR_METHODS` list now declares `_testing_room_evict`, so it must mount it (over its `RoomRegistry`) or filter it out (`TESTING_BACKDOOR_METHODS.filter((m) => m !== '_testing_room_evict')`) — the testing-backdoor suite refuses a declared backdoor the backend answers `method_not_found`
  - testing: `describe_rooms_ws_cross_tests` (`cross_backend/rooms_ws.ts`), run by `describe_spine_cross_suites` as `rooms_ws`, gated on `capabilities.rooms`, which requires `_testing_room_evict` in `testing_backdoors` (as `fact_serving` requires `_testing_put_fact`), and `test_room_authorize` (`cross_backend/test_room_authorize.ts`), the twin of the Rust stub's `TestRoomAuthorize`
  - break: `BackendCapabilities` gains the `rooms` mount flag, which has no family default — every cross-backend config adds `rooms: false` to its `capabilities` (or `true` for a test binary mounting the room verbs over `test_room_authorize` and an exclusive registry), or fails typecheck naming it

## 0.178.0

### Minor Changes

- move the Node WebSocket transport to `@hono/node-server` 2, which upgrades sockets itself, and drop the `@hono/node-ws` peer dep ([a6d773a](https://github.com/fuzdev/fuz_app/commit/a6d773a)) ([breaking](https://github.com/fuzdev/fuz_app/commit/breaking))
  
  - `AppServerOptions.create_upgrade_websocket: (app) => UpgradeWebSocket` is replaced by `upgrade_websocket: UpgradeWebSocket`, the runtime adapter's module-level helper: the factory existed only because `@hono/node-ws` built its helper from the app. Bun passes `upgradeWebSocket` from `@hono/bun`; Node passes `upgradeWebSocket` from `@hono/node-server` and gives `serve` a `ws` `WebSocketServer` built with `noServer: true` (`serve({fetch, port, websocket: {server: wss}})`) in place of `injectWebSocket(server)`. Set its `maxPayload` to a small multiple of the endpoint's `max_message_bytes` (the test adapter uses twice) — `ws` defaults to 100 MiB
  - the `@hono/node-server` peer is `>=2`; remove `@hono/node-ws` from a Node consumer's deps and depend on `ws` (`>=8`) directly, which came transitively through `@hono/node-ws`
  - testing: `TestingServerAdapter.prepare_websocket` and `BuildTestingAppContext.prepare_websocket` return the `UpgradeWebSocket` helper, to pass as `upgrade_websocket`; `PreparedWebsocket` (with its `attach_to_server` step) and `ServeHandle.native` are gone, as the adapter threads what it prepared into `serve`. The Node adapter builds its `ws` server with `maxPayload` at twice `max_message_bytes`, as before
  - unchanged on the wire: `@hono/node-server` 2 still answers a refused upgrade with an empty body (`ws_refusal_body: false`), and still neither awaits `onOpen` / `onMessage` nor stops delivering frames before a server close lands

## 0.177.0

### Minor Changes

- remove `ui/AppShell.svelte`, `ui/sidebar_state.svelte.ts`, `ui/MenuLink.svelte`, and `ui/ColumnLayout.svelte`, which moved to fuz_ui 0.229.0 as `@fuzdev/fuz_ui/AppShell.svelte`, `@fuzdev/fuz_ui/sidebar_state.svelte.ts`, `@fuzdev/fuz_ui/MenuLink.svelte`, and `@fuzdev/fuz_ui/ColumnLayout.svelte` ([d3ac422](https://github.com/fuzdev/fuz_app/commit/d3ac422)) ([breaking](https://github.com/fuzdev/fuz_app/commit/breaking))
  
  - switch all four imports in one change: fuz_ui's `AppShell` provides its own `sidebar_state_context`, which fuz_app's never matched
  - the API changed in the move (fuz_ui's 0.229.0 changelog has the full list): `SidebarState`'s `show_sidebar*`, `toggle_sidebar`, and `sidebar_id` are now `show*`, `toggle()`, and `id`; `MenuLink` takes a resolved `href` in place of `path`; a link to the site root now needs `exact` (it used to match only itself, and now contains every page), and other links select as before, with `exact` available to select an overview only on its own page; `AppShell`'s `sidebar_width` is a CSS length, its `toggle_button` snippet is gone, and its cascade layers are `fuz_ui.app_shell_base` / `fuz_ui.app_shell_narrow`, so a sheet that ordered `@layer fuz_app, overrides;` now orders `fuz_ui`; `ColumnLayout`'s `column_width` and `--column_width` are now `aside_width` and `--column_layout_aside_width`

### Patch Changes

- fix: declaration maps resolve to the shipped source, so go-to-definition lands in `src/lib` ([5759064](https://github.com/fuzdev/fuz_app/commit/5759064))
- deps: peer '@fuzdev/fuz_schema' `>=0.5.7`, admitting 0.6: the floor is the version whose named schema types (`ObjectSchema`, `StringSchema`, …) this package's declarations print when built against it, and 0.6.0's type changes compile here unchanged ([fd6033e](https://github.com/fuzdev/fuz_app/commit/fd6033e))
- fix: `RoleGrantOfferForm` and `RoleGrantOfferInbox` no longer add a gap on top of their labels' and list items' flow margins; the inbox's rows rely on fuz_css's `.column` margin reset for their paragraphs ([4163c94](https://github.com/fuzdev/fuz_app/commit/4163c94))

## 0.176.0

### Minor Changes

- break: helpers that spawn take the programs they run from the caller - no helper resolves a command name against the ambient `PATH` and environment ([9cf60c0](https://github.com/fuzdev/fuz_app/commit/9cf60c0))
  
  - `CommandDeps`, `CommandResult`, `RunCommandOptions`, `run_command` and `run_command_inherit` are removed from `runtime/deps.ts` and `RuntimeDeps`, with the mock's `command_calls`, `command_inherit_calls` and `mock_command_results`: a caller that runs a program builds its own handle (with gro, `spawn.program` / `spawn.find` from `@fuzdev/gro/spawn.ts`)
  - `Program`, `ProgramOutput` and `ProgramResult` (`runtime/deps.ts`) are the handle a helper runs - `out(args)` resolving to `{kind, code | signal, stdout, stderr}`, the shape of gro's `SpawnProgram`, which satisfies it with no import of gro; `ProgramFactory` (`(env) => Program | null`) makes one whose environment gains `env`, `null` when it isn't installed; `create_mock_program` with `MockProgram`, `create_mock_program_factory` with `MockProgramFactory`, and `mock_program_exit` (`runtime/mock.ts`) fake them
  - `create_database(deps, database_url, options?)` takes `{createdb}` (a `ProgramFactory`) and the `DATABASE_URL` in place of a runtime and a database name, and resolves to a `CreateDatabaseResult` (`created` / `exists` / `skipped` / `failed`) in place of the command result; a URL that isn't Postgres is skipped; only a `database "<name>" already exists` refusal reads as existing (in English, so a server with other `lc_messages` reports it `failed`), and the `which createdb` probe is gone
  - `reset_database` takes `PostgresProgramDeps` (`{createdb, dropdb}`, each a `ProgramFactory`) with `stat` and `remove` in place of `CommandDeps`, and reports an unparseable Postgres URL as `skipped: false`
  - both target the server `DATABASE_URL` names - host, port, role and query parameters, through `--maintenance-db=<the URL with its database swapped for postgres>` (`template1` for a database named `postgres`) - where they targeted whatever server the ambient libpq environment named: `postgres://localhost/db` now reaches `localhost` over TCP where the bare name used the default socket, so write `postgres:///db` for the socket; a URL's password reaches the tools as `PGPASSWORD` through the factory's `env`, never argv; both pass `--no-password` and end options with `--`
  - on Debian, where `createdb` and `dropdb` are links to `pg_wrapper`, a gro handle needs `@fuzdev/gro` 0.232.0 or later: an earlier one runs the script as `pg_wrapper`, which exits 0 having done nothing
  - `reset_database` dispatches on `create_db`'s schemes: `file://` is PGlite (removing the `pglite_data_dir` it's given), `memory://` has nothing to reset, and any other non-Postgres URL is an error instead of reaching `dropdb`; the `pglite` / `pglite:` prefixes are no longer recognized, and `ResetDbResult.db_type` gains `'memory'` (`SetupDbType`)
  - `parse_db_name` moves from `dev/setup.ts` to `db/postgres_url.ts`, returns `null` for a URL that isn't `postgres://` / `postgresql://`, and percent-decodes the name; `db/postgres_url.ts` also holds `to_maintenance_database_url(server_url, database)` (moved from `testing/cross_backend/postgres_database.ts`, now taking the target database and dropping the password), `is_createdb_already_exists` (moved from there too), `to_maintenance_database_name`, `to_postgres_password_env`, `to_createdb_args`, `to_dropdb_args` and `rewrite_query_pairs`
  - `ensure_database` passes `--no-password` (a server wanting a password the URL lacks fails at once rather than prompting on the terminal) and `--` before the name, keeps the URL's query parameters as written (a `%20` was re-encoded as `+`, which libpq reads literally), and reports a password with a malformed percent-escape without running `createdb`; `redact_database_url` keeps the other query parameters as written
  - `setup_bootstrap_token` and `reset_bootstrap_token` use a given `state_dir` with `$HOME` unset, skipping only when both are missing, and log the token's real path
  - `reset_mock_runtime` also clears `mock_fs_modes`
  - `is_daemon_running(runtime, pid)` is synchronous and takes `ProcessProbeDeps` in place of running `kill -0`: `probe_process(pid)` sends signal 0 and resolves to a `ProcessProbe` (`'running'` / `'not_permitted'` / `'not_found'`), throwing `RangeError` for a pid naming no single process; `RuntimeDeps` gains it, the mock answers from `mock_processes`, and `runtime/process_id.ts` exports `is_process_id`, `assert_process_id` and `PROCESS_ID_MAX`; such a pid (0, negative, non-integer, out of `pid_t` range) is not running, where `kill -0 0` answered `true`
- break: remove Deno support - the supported runtimes are Node and Bun ([2f2c247](https://github.com/fuzdev/fuz_app/commit/2f2c247))
  
  - `runtime/deno.ts` and `create_deno_runtime` are removed: use `create_node_runtime` (`runtime/node.ts`), which Bun runs too
  - `testing/cross_backend/testing_server_deno.ts` and `create_deno_testing_adapter` are removed: spawn TS test binaries with `create_node_testing_adapter` or `create_bun_testing_adapter`
  - `ts_spine_deno_backend_config`, `TS_SPINE_DENO_DEFAULT_PORT` and `TS_SPINE_DENO_ENTRY` are removed from `testing/cross_backend/ts_spine_backend_config.ts`
  - the optional `@hono/deno` peer dependency is removed
  - `read_secure_bounded` and `assert_secure_regular_file` are removed from `runtime/secure_file.ts`: `load_secure_file_node` does that read and check itself, and `assert_secure_mode` / `assert_secure_size` stay shared with the mock
  - `load_env_file` (and `read_env_var`, through it) reads only `ENOENT` as a missing file, no longer an error named `NotFound`

## 0.175.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([ae7698a](https://github.com/fuzdev/fuz_app/commit/ae7698a))
  
  Breaking dependency changes:
  - @fuzdev/fuz_util: 0.80.0 → 0.81.0 (minor)
  - @fuzdev/fuz_css: 0.79.0 → 0.81.0 (minor)
  - @fuzdev/fuz_ui: 0.226.0 → 0.227.0 (minor)

## 0.174.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([4b2820a](https://github.com/fuzdev/fuz_app/commit/4b2820a))
  
  Breaking dependency changes:
  - @fuzdev/fuz_util: 0.79.0 → 0.80.0 (minor)
  - @fuzdev/fuz_css: 0.78.0 → 0.79.0 (minor)
  - @fuzdev/fuz_ui: 0.224.0 → 0.226.0 (minor)
- break: upgrade to fuz_css 0.78 - the `@fuzdev/fuz_css` peer is `>=0.78.0` ([24fadac](https://github.com/fuzdev/fuz_app/commit/24fadac))
  
  fuz_css 0.77 and 0.78 hold raised surfaces like `shade_10` nearer the ground, derive the default control border by mixing `shade_30` toward `shade_50` (a quarter of the way at no contrast, all the way at high contrast), and move the neutral `.selected` fill to `shade_70`. None of the fuz_css APIs fuz_app imports changed, but its components render on the new surfaces, borders, and selected fill.

## 0.173.0

### Minor Changes

- break: upgrade to fuz_css 0.76 and fuz_ui 0.224 - the `@fuzdev/fuz_css` peer is `>=0.76.0` ([c5d9092](https://github.com/fuzdev/fuz_app/commit/c5d9092))
- break: the `ui/` modules declare `@fuzdev/fuz_ui` as an optional peer, `>=0.224.0` ([e89e660](https://github.com/fuzdev/fuz_app/commit/e89e660))
- break: U+0000 in a request body is refused on both spines, where Postgres refused it on write with a 500: in RPC `params` (POST, GET, WebSocket) it is `invalid_params` with `data.reason` `params_nul` (`ERROR_PARAMS_NUL`), after the authority gates and the rate limit and after the `params_proto_key` check; in a route's JSON body it is 400 `invalid_request_body`, ahead of the body schema. Any string or object key, at any depth, of the parsed value ([1ada474](https://github.com/fuzdev/fuz_app/commit/1ada474))

  break: `json_has_own_proto_key` is replaced by `scan_json_value` (`http/schema_helpers.ts`), one walk returning a `JsonValueScan` (`{proto_key, nul}`) — read `.proto_key` for the old answer

### Patch Changes

- `PopoverButton`'s container and `AppShell`'s toggle set their position with fuz_css keyword classes, so a position class passed through `popover_container_attrs.class` now overrides the container's default ([570eace](https://github.com/fuzdev/fuz_app/commit/570eace))

## 0.172.0

### Minor Changes

- break: the TS spine gains the host gate (`http/host.ts`), the DNS-rebinding defense twinning the Rust spine's, on by default on both: `create_app_server` refuses a request whose `Host` is neither loopback nor named by `allowed_origins` with 403 `forbidden_host`, logs each refusal at `warn` (rate-limited), and takes `host_gate: false` to turn it off. The surface gains a `host` middleware layer and every route its 403, so regenerate surface snapshots. `create_test_app_surface_spec` takes `host_gate`; `create_rust_spine_consumer_surface_spec`'s `host_gate` now defaults to `true` and declares the `host` layer (was `host_validation`). `admit_origin_wildcards` and `origin_wildcard_warning` take an `OriginWildcardOptions` (`host_gate`), and their text names the host gate by default. `_testing_origin_check` takes optional `hosts`, and `origin_conformance.json` gains `host` rows. `testing_server_core`'s `is_loopback_host` is renamed `is_loopback_bind_host`. ([8ea0392](https://github.com/fuzdev/fuz_app/commit/8ea0392))

## 0.171.0

### Minor Changes

- break: a JSON body or frame the Rust spine's `serde_json` refuses is refused on the TS spine too — an escaped lone surrogate in a string or a key, a number out of `f64` range (`1e400`), nesting 128 deep or more: `invalid_json_body` on a route, `parse_error` on the RPC POST body and a WS frame, `invalid_params` on `GET /rpc`'s `params`; they were accepted and stored rewritten (U+FFFD, `null`) or failed on a `jsonb` write. `parse_json_text` and `read_json_body` (`http/json_text.ts`) are the reader ([24a0236](https://github.com/fuzdev/fuz_app/commit/24a0236))

  break: action codegen no longer emits the `ActionInputs` / `ActionOutputs` runtime consts, only the `ActionInputs`, `ActionCallInputs` and `ActionOutputs` interfaces — run `gro gen`, and import the two as types

  break: a hand-built `RouteFail`'s `def` must be the definition at its own status and code (`RestErrorDef<TStatus, TCode>`)

  break: `SchemaFieldInfo.base_type` is a `SchemaFieldBaseType`, the innermost fuz_schema kind: `'one_of'` and `'variant'` where it read `'enum'` and `'union'`

  break: an origin carve-out that is a route template (`:param`, `{pattern}`, an inner `*`) throws at assembly — a carve-out matches a path exactly or by a trailing `/*`

  fix: `route_ok` with a function or symbol value throws as a malformed result before the commit, where it answered an empty 200

  fix: `peer/ping`'s default input is a frozen object, as `with_default` shares it across calls

## 0.170.0

### Minor Changes

- break: fuz_app is `@fuzdev/fuz_schema` only — Zod is gone from its schemas, signatures and dependencies; every slot that took a Zod or a fuz_schema schema takes a fuz_schema schema ([351be5f](https://github.com/fuzdev/fuz_app/commit/351be5f))

  break: `zod` is no longer a peer dependency, optional or otherwise

  break: the `@fuzdev/fuz_schema` peer is `^0.5.6` (composable `Branded` / `Flavored`)

  break: codegen types the call surfaces by each input schema's input type — the new `ActionCallInputs` — so callers pass what the schema accepts before its parse (run `gro gen`)

  **Renamed to fuz_schema's names** (no aliases):

  - `ValidationSchema` → `AnySchema` (`@fuzdev/fuz_schema/schema.ts`)
  - `ValidationOutput<T>` / `ValidationInput<T>` → `Infer<T>` / `InferInput<T>`
  - `AnyIssue` → `SchemaIssue`
  - `ParseAnyResult<T>` → `SchemaResult<T>`
  - `parse_any(schema, value)` → `parse(schema, value)`, same `{ok, value}` / `{ok: false, issues}` result

  **Removed:**

  - `zod.ts`, every export: `zod_has_trait`, `zod_unwrap_def`, `zod_get_base_type`, `zod_get_innermost_type`, `zod_get_schema_layers`, `zod_unwrap_to_object`, `zod_get_schema_keys`, `zod_get_field_schema`, `zod_maybe_get_field_schema`, `zod_extract_fields` — read a schema with `@fuzdev/fuz_schema/introspect.ts` (`get_schema_entries`, `get_schema_fields`, `unwrap_schema`); `SchemaFieldInfo` moves to `http/schema_helpers.ts`
  - `zod_schemas.ts`, every export: `ZodUuid`, `ZodUuidWithDefault`, `ZodFactHashSchema`, `ZodUsername`, `ZodEmail`, `ZodActingActor` → the fuz_schema primitives of `primitive_schemas.ts` (`Uuid`, `UuidWithDefault`, `FactHashSchema`, `Username`, `Email`, `ActingActor`); `Datetime`, `DatetimeNow` and `get_datetime_now` have no replacement here — the wire timestamp is `Timestamp`, and an app keeping a branded datetime defines its own
  - `schema_issues.ts`: `is_zod_schema`, `assert_zod_schema`, `is_zod_issue`
  - `schema_meta.ts`: `SchemaFieldMeta` → fuz_schema's `SchemaMeta`, which carries `invalid_reason`, `empty_input_handler_guarded`, `sensitivity` and `readOnly` by declaration merging; `schema_meta_value` → `get_schema_meta` (`@fuzdev/fuz_schema/introspect.ts`); `schema_invalid_reason` → `get_schema_meta(schema, 'invalid_reason')`; `schema_sensitivity` → `find_schema_sensitivity` (`sensitivity.ts`)
  - `http/auth_shape.ts`: `register_zod_acting_actor` (internal) — `input_schema_declares_acting` finds `ActingActor` alone

  **Narrowed to fuz_schema:**

  - `assert_validation_schema` refuses anything that is no fuz_schema schema, its error ending `is not a @fuzdev/fuz_schema schema`; spec registration, `schema_to_surface` and codegen throw it
  - `format_issues` writes `format_issue` lines; `is_schema_validation_error` is `err instanceof SchemaError`; `issue_is_on_input` and `unknown_key_targets` read `SchemaIssue`s
  - `to_wire_issues(issues)` drops its second parameter, the parsed input, which only Zod issues read; `WireIssue` is unchanged on the wire
  - `RouteSpec.params` / `query` are `AnySchema`; `RemoteNotificationActionSpec.output` is `typeof void`
  - `expect_output` (`testing/cross_backend/cross_rpc.ts`) and `rpc_call_typed` (`testing/rpc_helpers.ts`) take a `Schema<T, any>`
  - `is_null_schema`, `is_void_schema`, `is_strict_object_schema`, `schema_to_surface`, `to_input_params`, `safe_parse_dropping_unknown_keys`, `input_schema_declares_acting`, `is_empty_input_handler_guarded`, `schema_has_sensitive_field`, `resolve_invalid_reason`, `resolve_issues_invalid_reason`, `create_audit_log_config`'s metadata schemas, and the testing generators (`to_object_schema_view`, `to_field_json_schema`, `detect_format`, `generate_valid_value`, `generate_valid_object`, `generate_valid_body`, `generate_valid_string_param`, `generate_input_test_cases` and the params and query generators) take an `AnySchema`; `ObjectSchemaView.field_schema` answers one
  - `SchemaFieldInfo.base_type` keeps its names (`'enum'` for a `one_of`, `'union'` for a `variant`, …)

  **Codegen.** `generate_action_inputs_outputs` emits `ActionCallInputs` beside `ActionInputs` and `ActionOutputs`, importing `type {Infer, InferInput}` and never `z`:

  - `ActionCallInputs[method]` is `InferInput<typeof spec.input>` — what a caller passes. `FrontendActionsApi` (`generate_frontend_actions_api`) and `BackendActionsApi` (`generate_backend_actions_api`) type their `input` by it, so a `with_default` field is optional for the caller, and a `Uuid` param takes a string.
  - `ActionInputs[method]` stays `Infer<typeof spec.input>` — the parsed value a handler, an action event (`ActionEventDatas`) or a notification receiver reads, defaults filled. `ActionOutputs` is unchanged.

  **Migration.**

  1. Rename the imports above, taking `AnySchema`, `Infer`, `InferInput`, `SchemaIssue`, `SchemaResult` and `parse` from `@fuzdev/fuz_schema/schema.ts`.
  2. Port any remaining Zod schema a spec, route, event or audit config holds to fuz_schema; a Zod schema in one now fails registration.
  3. Run `gro gen`: `action_collections.ts` gains `ActionCallInputs`, and the generated call surfaces import it in place of `ActionInputs`. A hand-written call-side type naming `ActionInputs[method]` for what a caller passes moves to `ActionCallInputs[method]`.
  4. Call `to_wire_issues(issues)` with one argument.

  **Fixed:** `generate_valid_string_param` finds a value for a URL integer whose bounds sit past its `transform` (`db_routes`' `query_int` shape) and exclude the small candidates, reading every `min_value` / `max_value` in the schema, where it answered `null`.

## 0.169.0

### Minor Changes

- break: fuz_app's own schemas are all `@fuzdev/fuz_schema`, the primitives take their plain names, their Zod forms move to `zod_schemas.ts`, and nothing else in fuz_app imports Zod at runtime. ([b77d1d2](https://github.com/fuzdev/fuz_app/commit/b77d1d2))

  **The primitives.** `primitive_schemas_fuz.ts` is gone: its schemas are in `primitive_schemas.ts` under the names they had — `bounded_string`, `Username`, `UsernameCanonical`, `UsernameProvided`, `Email`, `Uuid`, `UuidWithDefault`, `Timestamp`, `FactHashSchema`, `Blake3Hash` (with `BLAKE3_HASH_REGEX`, `BLAKE3_HASH_MESSAGE`, `USERNAME_CANONICAL_REGEX`), `ACTING_ACTOR_DESCRIPTION` and `ActingActor` — in place of the Zod schemas `primitive_schemas.ts` held. `ActingActor` is no longer exported from `http/auth_shape.ts`. `UUID_REGEX` is exported. The types keep their names and shapes: `Uuid` is `Branded<string, 'Uuid'>` as before, so `import type {Uuid}` from `primitive_schemas.ts` is unchanged.

  **The Zod forms**, for apps whose schemas are still Zod, are in the new `zod_schemas.ts`, the one fuz_app module that imports Zod at runtime: `ZodUuid` (was the Zod `Uuid`), `ZodUuidWithDefault`, `ZodFactHashSchema`, `ZodUsername`, `ZodEmail` (was the Zod `Email`), and `ZodActingActor` (was `ActingActor` of `http/auth_shape.ts`), each with the verdicts, outputs and JSON Schema it had; and `Datetime`, `DatetimeNow` and `get_datetime_now`, same names, new module. The Zod `bounded_string` is removed: build on the fuz_schema `bounded_string`. `input_schema_declares_acting` matches `ZodActingActor` by reference as it did the Zod `ActingActor`, through `register_zod_acting_actor` (`http/auth_shape.ts`, internal), which `zod_schemas.ts` calls when it loads; the registry-time invariant 2 errors name `ZodActingActor`.

  **Codegen.** `generate_action_method_enums` emits fuz_schema `one_of` method enums (`ActionMethod` and its siblings) with `Infer` types, importing `{one_of, type Infer}` from `@fuzdev/fuz_schema/schema.ts` in place of `z.enum` and `z.infer`. `ActionInputs` / `ActionOutputs` still type each schema by its own library, `z.infer` for a Zod one.

  **The testing seams.** The `_testing_*` action specs of `testing/cross_backend/testing_reset_actions.ts` are fuz_schema, each accepting and refusing what it did; `_testing_mint_session`'s `expires_in_seconds` writes `maximum: -1` where it wrote `exclusiveMaximum: 0`, the same integers. Their refusals carry fuz_schema's issue text, and a non-integer `expires_in_seconds`, `count`, `size` or `seconds` is `kind: 'safe_integer'` where it was `'integer'`, and one past the safe integers `'safe_integer'` where it was `'min_value'` or `'max_value'`. The schema-snapshot and migration-tracker schemas of `testing/schema_introspect.ts` (`SchemaSnapshot`, `TableSnapshot`, `ColumnSnapshot`, `SequenceSnapshot`, `EnumTypeSnapshot`, `MigrationTracker`, `MigrationTrackerEntry`) are `strip_object`s. `ConformancePrincipal`, `ConformanceActingBinding`, `ConformanceCaseRequest`, `ConformanceCaseExpectation`, `ConformanceCaseXfail` and `ConformanceCase` (`testing/cross_backend/conformance_case.ts`) are types only, no longer schemas; nothing parsed them.

  **The dual-library layer** reads a consumer's Zod schema without importing Zod: `is_zod_schema`, `is_schema_validation_error`, `is_null_schema`, `is_void_schema` and `is_strict_object_schema` by the schema's traits, through the new `zod_has_trait` (`zod.ts`), which answers as Zod's `instanceof` does; `schema_to_surface` and `to_field_json_schema` by the schema's own `.toJSONSchema()`. `format_issues` writes Zod issues as `z.prettifyError` wrote them, the same text. `zod` stays a required peer.

  **Migration.**

  1. Regenerate (`gro gen`): `action_metatypes.ts` holds `one_of` enums, and a generated file that held only those enums imports no Zod.
  2. A generated enum's `.options` is `.def`; a Zod schema that embeds one wraps it, `z.enum(ActionMethod.def)`.
  3. A Zod schema embedding a primitive takes its Zod form from `zod_schemas.ts`: `Uuid` → `ZodUuid`, `UuidWithDefault` → `ZodUuidWithDefault`, `FactHashSchema` → `ZodFactHashSchema`, `Username` → `ZodUsername`, `Email` → `ZodEmail`, and `ActingActor` of `http/auth_shape.ts` → `ZodActingActor` (the dispatcher finds only that schema in a Zod input). `Datetime`, `DatetimeNow` and `get_datetime_now` import from `zod_schemas.ts`. A schema ported to fuz_schema takes the plain names from `primitive_schemas.ts`.
  4. `X.safeParse(v)` on a primitive becomes fuz_schema's `parse(X, v)` or `is(X, v)`, and `X.parse(v)` becomes `parse_or_throw(X, v)`.
  5. Imports from `primitive_schemas_fuz.ts` move to `primitive_schemas.ts`, dropping any alias that told the two apart.
  6. A value use of a `Conformance*` schema is a type use.
  7. Review a committed surface snapshot only if an input moved from `ZodActingActor` to `ActingActor`: the `acting` node's `description` moves after its `pattern`, the same content.

## 0.168.1

### Patch Changes

- deps: require `@fuzdev/fuz_schema` `^0.5.5`, so the empty `heartbeat` output types as `Record<string, never>`, not `{}` ([63066fd](https://github.com/fuzdev/fuz_app/commit/63066fd))

  - a consumer's regenerated `action_collections.ts` reads `Infer<typeof heartbeat_action_spec.output>`, which with fuz_schema 0.5.4 resolved to `{}` and failed `@typescript-eslint/no-generated-empty-object-type`; upgrade `@fuzdev/fuz_schema` to `^0.5.5` beside this release

## 0.168.0

### Minor Changes

- break: the JSON-RPC envelopes and the protocol actions are `@fuzdev/fuz_schema`, and a peer's error reply is read as the Rust spine reads it. ([d232624](https://github.com/fuzdev/fuz_app/commit/d232624))

  **What moved.** Every schema of `http/jsonrpc.ts` (`JsonrpcRequestId`, `JsonrpcMethod`, the params, `JsonrpcResult`, `JsonrpcRequest`, `JsonrpcNotification`, `JsonrpcResponse`, `JsonrpcServerErrorCode`, `JsonrpcErrorCode`, `JsonrpcErrorObject`, `JsonrpcErrorResponse`, `JsonrpcResponseOrError`), `ActionEventData` (`actions/action_event_data.ts`), the enums `ActionKind`, `ActionInitiator`, `ActionEventPhase` (`actions/action_spec.ts`), `ActionExecutor` and `ActionEventStep` (`actions/action_event_types.ts`), `CancelNotificationParams` and the `cancel` spec's output, the `heartbeat` spec's input and output, `PingActionInput`, `PingRequestParams`, and `PingResponse` (`actions/peer_ping.ts`), and the input and output of the `/api/rpc` routes `create_rpc_endpoint` makes (`literal(null)` and `unknown`). The envelopes are `loose_object`s, the enums `one_of`s, `PingActionInput` a `with_default` that reads an omitted input as `{}`. The types keep their names, read by `Infer`.

  **Removed.** `JsonrpcMcpMeta`, `JsonrpcRequestParamsMeta`, and `JsonrpcProgressToken`, which nothing read. `JsonrpcMessage`, `JsonrpcMessageFromClientToServer`, `JsonrpcMessageFromServerToClient`, and `TransportName` are types only, no longer schemas.

  **Verdicts.** Every schema accepts and refuses what it did on any value `JSON.parse` makes, but two (`JsonrpcServerErrorCode` and its dependents, and `JsonrpcResult` and its dependents):

  - `JsonrpcServerErrorCode` (and so `JsonrpcErrorCode`, `JsonrpcErrorObject`, and `JsonrpcErrorResponse`) refuses a fractional code, as `is_jsonrpc_error_code` and the Rust spine's `i32` codes do. Only a client reading a server's error response parses one, and no server writes a fraction.
  - `JsonrpcResult` is `unknown`, typed `unknown` where Zod's `z.json()` typed a JSON value: it needs its key, so the success and error envelopes still tell apart. It takes `±Infinity` anywhere in a result (so `JsonrpcResponse`, `JsonrpcResponseOrError`, and `ActionEventData`'s `response` do too), which `JSON.parse` makes of an out-of-range number such as `1e400` and Zod refused; no server writes one. It also takes values no JSON text holds (`undefined` at a present key, a `Date`).

  A parse returns the frame itself, not a copy in schema key order. The issues of a refused request envelope, which only DEV responses carry, are fuz_schema's.

  **A peer's error reply.** When a connected client answers a server-initiated request (`peer/ping`) with an error, the TS spine reads its `error` as the Rust spine's `parse_inbound_error` does, with the new `parse_inbound_jsonrpc_error` (`http/jsonrpc_errors.ts`): a code off the base set of `JSONRPC_ERROR_CODES` — a consumer's code included, and any non-integer — is `internal_error`, a `message` that isn't a string is `'peer error'`, and a present `data` is kept as sent. A code written as an integral float (`-32002.0`) reads as that integer on both spines. It forwarded the error unread before: a consumer code reached the caller as itself, a fractional code dropped the client's message, and `error: null` threw inside the handler. A cross-backend case pins both spines.

  **The surface: the input moves.** `peer/ping`'s `timeout_ms` is written `minimum: 1` in place of `exclusiveMinimum: 0`, the same integers, on the RPC and the WS endpoint. Nothing else on a surface moves.

  **Migration.**

  1. Regenerate the action collections (`gro gen`): the protocol rows of a generated `action_collections.ts` read `Infer<typeof …>` in place of `z.infer<typeof …>`.
  2. A Zod schema that embeds one of these can't: port it to fuz_schema, or wrap it, as `z.custom<ActionEventData>((v) => is(ActionEventData, v))` does for a Zod cell schema holding `ActionEventData`. An output holding a `JsonrpcRequestId` is a fuz_schema `object`.
  3. `X.safeParse(v)` becomes fuz_schema's `parse(X, v)` or `is(X, v)`, `X.parse(v)` becomes `parse_or_throw(X, v)`, and an enum's `.options` is `.def`.
  4. Drop imports of the removed MCP schemas; import `JsonrpcMessage*` and `TransportName` as types.
  5. A client that answers a server-initiated request with an error uses a base-set code, or the caller sees `internal_error` with its message.
  6. Regenerate any committed surface snapshot and review it: the two `peer/ping` `timeout_ms` nodes, and nothing else. The surface move also regenerates the adversarial input cases made from it: `timeout_ms` is now tested below `minimum` and at zero and negative.

## 0.167.0

### Minor Changes

- break: the cell family's wire schemas are `@fuzdev/fuz_schema`, two inputs closed on both spines, and the outputs held to the rows both spines write. ([e5f4192](https://github.com/fuzdev/fuz_app/commit/e5f4192))

  **What moved.** Every schema of `auth/cell_action_specs.ts`, `cell_grant_action_specs.ts`, `cell_field_action_specs.ts`, `cell_item_action_specs.ts`, `cell_audit_action_specs.ts`, `cell_data_schema.ts`, and `cell_relation_list_limit.ts`, and the audit metadata of `cell_audit_metadata.ts`, `cell_grant_audit_metadata.ts`, `cell_field_audit_metadata.ts`, and `cell_item_audit_metadata.ts`: `CellData` is a `loose_object`, `CellPolicy` a `loose_object({})`, `CellPath`, `CellFieldName`, and `CellItemPosition` `brand`s, `CellGrantPrincipalInput` a `variant` on `kind`, `CellVisibility`, `CellGrantLevel`, and `CellModerationDecision` `one_of`s, and `CellListInput` a `with_default_fn` that reads an omitted input as a fresh `{}`. The inputs declare the fuz_schema `ActingActor`. The types keep their names, read by `Infer`; `CellData` is `{label?: string; summary?: string} & Record<string, unknown>`. `cell_audit_events` is a `Readonly<Record<string, AnySchema>>`, and the grant and moderate metadata reuse `CellGrantLevel` and `CellModerationDecision`. New: `CellModeration`, the `one_of` of a cell's `moderation` marker. Renamed: `CELL_AUDIT_LIST_DEFAULT_LIMIT` → `CELL_AUDIT_LIST_EVENTS_MAX`, the fixed count of events `cell_audit_list` returns, which takes no `limit`. The Rust `fuz_cell::CELL_AUDIT_LIST_DEFAULT_LIMIT` is renamed alike.

  **Inputs: the same verdicts, but two.** Every other input accepts and refuses what it did, with the same output, but for an own `__proto__` key at the top of `data`, `policy`, or `with_data_patch`, which Zod's copy dropped and the schema now keeps; the RPC dispatcher refuses such a key ahead of the schema on both spines (`params_proto_key`), so no call reaches the store with one. The issues of a refusal, which only DEV responses carry, are fuz_schema's: a principal with an unknown or missing `kind` is one `variant` issue at `principal.kind`, and a `CellItemPosition` off on both length and alphabet (the empty string) gets the length issue alone, where Zod added the alphabet's.

  **Inputs: two refusals, on both spines.** Each is `invalid_params` (400, `-32602`, the generic message, no `data.reason`) from the schema step, ahead of every handler check, and the Rust spine (the `fuz_cell` crate of [fuz](https://github.com/fuzdev/fuz)) refuses the same at decode:

  - `cell_grant_create`'s role-shaped principal takes a `RoleName` (the shared name grammar, at most `NAME_LENGTH_MAX`) where it took any non-empty string. A non-empty role off the grammar reached the handler before, on both spines: a manager got `cell_grant_unknown_role`, anyone else the 404 mask. A role on the grammar that isn't registered is still `cell_grant_unknown_role`.
  - `cell_list`'s `moderation` filter takes a `CellModeration` (`'pending'`, `'approved'`, `'rejected'`) where it took any string, which matched no cell. A list naming another marker was an empty page and is now refused.

  A Rust consumer builds against a fuz checkout that carries both refusals, so the two spines answer alike: the cell crates are path dependencies, with no version to bump.

  **The surface: the input moves.** The `limit` of `cell_list`, `cell_field_list`, and `cell_item_list` is written `minimum: 1` in place of `exclusiveMinimum: 0`, the same integers. The grant principal's `role` is written as the name grammar's `maxLength` and `pattern` in place of `minLength: 1`, and `cell_list`'s `moderation` as the `enum` of the three markers, its `description` now ending " Another value is refused." A node's `description` is written after an `anyOf` where Zod wrote it first, which a snapshot compared as text shows and one compared as JSON doesn't.

  **Generated action files.** `generate_action_specs_record` annotates the `ActionSpecs` const with its type (`export const ActionSpecs: ActionSpecs = {...}`, no `as const`), a type alias whose members are `readonly`. Inferred, the const's type wrote every spec's schema types out, and with the cell specs a consumer compiled with `declaration: true` hit TS7056 ("The inferred type of this node exceeds the maximum length the compiler will serialize") at the const. Reads are unchanged: `ActionSpecs[method]`, `keyof typeof ActionSpecs`, and the `ActionSpecs` type give the same types, and `Object.values(ActionSpecs)` stays typed by the specs, so `action_specs` checks each against `ActionSpecUnion`.

  **Outputs: tightened, output-only.** Each refuses what it took before, and the browser RPC client checks outputs in production, so a row off these fails there too:

  - `CellJson.created_at`, `updated_at`, `deleted_at`, and the `created_at` of `GrantJson`, `FieldJson`, `ItemJson`, and `CellAuditEventJson` are `Timestamp`s (`format: date-time` with its pattern), as both spines' `to_char` projection writes them
  - `CellJson.moderation` is `null` or `CellModeration` (`'pending'`, `'approved'`, `'rejected'`), the markers the create authorizer's verdict and `cell_moderate` write
  - `CellJson.kind` is at most `CELL_KIND_LENGTH_MAX` (64) UTF-16 code units, as `cell_create` takes it
  - `FieldJson.name` is a `CellFieldName`, as `cell_field_set` takes it
  - `GrantJson.role` is `null` or a `RoleName` (the shared name grammar)
  - `CellAuditEventJson.seq` is a safe integer, `event_type` an `AuditEventTypeName`, and `outcome` an `AuditOutcome`, as on `AuditLogEventJson`

  `CellPolicySetAuditMetadata.policy` and `previous_policy` are `nullable(CellPolicy)`, the same verdicts as the record they were.

  **Before upgrading.** `CellJson.kind` past 64 can exist on rows created before 0.136.0, when the input cap landed; such rows, and any `moderation` or timestamp written outside the handlers, fail the browser client's output check, which runs in production. Audit such rows before upgrading.

  **To migrate:**

  1. A per-kind data schema that extended `CellData` with `.extend({...})` spreads its `def` instead: `loose_object({...CellData.def, field})`, or `object({...CellData.def, field})` for a strict one; a refined one spreads into the bare object and pipes it (`pipe(object({...}), check(...))`). fuz_schema has no url kind, so a `z.url()` field becomes a `check`, e.g. `pipe(string, check((v: string) => URL.canParse(v)))`, held to the verdict the consumer had: Zod 4's bare `z.url()` trims the string, accepts what `URL.canParse` takes, and outputs the trimmed string with ASCII tabs and newlines removed. `URL.canParse` itself strips leading and trailing C0 controls and spaces, so a port that doesn't trim refuses a URL edged with non-ASCII whitespace (e.g. U+00A0, U+FEFF) that Zod accepted, and no longer rewrites the value.
  2. `X.safeParse(v)` becomes fuz_schema's `parse(X, v)` (`{ok: true, value}` or `{ok: false, issues}`), or `is(X, v)` for the verdict alone; `X.parse(v)` becomes `parse_or_throw(X, v)`. A `catch` that tests for `ZodError` tests for `SchemaError` (`is_schema_validation_error` takes both, so a `validate_data` or `validate_policy` may throw either). Mixed throwers keep working: a `validate_data` or `validate_policy` still written in Zod throws a `ZodError`, which fuz_app catches and turns into `invalid_params` as before.
  3. A Zod schema that embeds a cell schema (an output holding a `CellJson`, an input holding a `CellPath`) can't: port it to fuz_schema. `z.infer<typeof CellJson>` becomes `Infer<typeof CellJson>`, or the exported type.
  4. Reads of a schema's parts go through `def`: `X.shape.key` → `X.def.key`, `CellListInput.unwrap().shape` → `CellListInput.def.schema.def`, an enum's `.options` → `.def`.
  5. `CELL_AUDIT_LIST_DEFAULT_LIMIT` → `CELL_AUDIT_LIST_EVENTS_MAX`, in TypeScript and in Rust.
  6. A client that grants to a role it names from user text checks it with `is_valid_name` first, or reads the 400; a client that filters `cell_list` by a marker it doesn't control narrows it to `CellModeration` first.
  7. Rows written outside the handlers (seeds, fixtures, direct SQL) hold to the output rules above, or the outputs carrying them fail.
  8. Run `gro gen` to regenerate the generated action files (`action_collections.ts`, which now types a fuz_schema spec's rows with `Infer`, and declares `ActionSpecs` by its type) as well as any committed surface snapshot, and review the snapshot: the `limit` nodes, the two inputs, and the outputs above, and nothing else. Written as JSON Schema, `CellPolicySetAuditMetadata`'s `policy` and `previous_policy` drop `propertyNames` and gain the `CellPolicy` description.

## 0.166.0

### Minor Changes

- break: a route handler returns a result, `route_ok` / `route_fail` / `route_raw`, which `apply_route_specs` turns into the response, and a route spec is made by `define_route` (or `define_route_shape` + `attach_route_handler`), which checks the handler's results against the route. Every response of fuz_app's own routes is unchanged but one declared surface move (below). ([a27f0f8](https://github.com/fuzdev/fuz_app/commit/a27f0f8))

  **Results** (new `http/route_result.ts`, hono-free). `route_ok(value)` answers `value` as JSON at 200; `value` is never `undefined`, refused in the types. `route_fail(def, fields?)` answers `{error: def.code, ...fields}` at `def.status` with the headers the definition derives (`REST_RATE_LIMIT_EXCEEDED`'s `Retry-After`); `fields` is absent for a bare code, optional when every field is, required when any is. `route_raw(response)` answers a response built by hand as it is, at any status — an empty body, bytes, a stream, an SSE response, a JSON-RPC envelope; a `Response` typed as `c.json`'s return is refused, as a JSON answer of the route's own goes through `route_ok` or `route_fail`. A failure is plain data (`ok: false`, `status`, `code`, `body`, `def`), so domain code and shared helpers fail without the Hono context and a handler forwards one. Headers and cookies a handler sets on `c` before returning carry onto the response the framework builds. Types: `RouteOk`, `RouteFail`, `RouteRaw`, `RouteResult`, `RouteFailOf`, `RouteFailFields`, `RestErrorBodyInput`, `ReadonlyJson`.

  **The typed link** (`http/route_spec.ts`). `RouteHandler` returns `RouteResult | Promise<RouteResult>`, and `apply_route_specs` builds the response from it (`to_route_response(c, result)`, exported, which throws on a `Response` or a malformed result). `define_route(spec)` checks the handler (`TypedRouteHandler`): `route_ok`'s value against the input side of `output`, made readonly at every depth (`ReadonlyJson`; `route_ok` keeps literals as written), and each `route_fail` against what the route allows — its `errors`, the 401 and auth 403s its `auth` derives and the 429 of its `rate_limit` (`RouteHandlerDerivedErrors`), and the catch layers' 500 `internal_error` and 503 `service_unavailable` (`RouteAlwaysErrors`) — read by what reaches the wire: a definition whose body an allowed one accepts at the same status and code passes, so the bare `REST_AUTHENTICATION_REQUIRED` is fine where `REST_AUTHENTICATION_REQUIRED_BOOTSTRAP` is declared, and the reverse. An `errors` list typed `Array<RestErrorDef>` is refused (`KnownRouteErrors`). `define_route_shape(shape)` keeps a route minus its handler with those types (`RouteShape`), and `attach_route_handler(shape, handler)` checks a handler against it. `RouteSpec` carries a phantom brand, in the types only, that only `define_route` and `attach_route_handler` mint: a spec literal no longer typechecks as a `RouteSpec`. A spread of a spec keeps the brand and is not checked again. At runtime the three return the spec, or the shape with its handler; `MiddlewareSpec` is unchanged.

  **fuz_app's routes** are made this way: account (`/status`, `/verify`, `/login`, `/logout`, `/password`), signup, bootstrap, the audit stream, the db routes, health, ready, server status, `/api/surface`, both fact routes, and `create_rpc_endpoint`'s pair, whose envelopes are `route_raw` results with `c.json`'s bytes and content type. The shapes are `define_route_shape`s: `account_status_route_shape`, `bootstrap_route_shape`, and what `create_account_route_shapes` (now a readonly tuple), `create_signup_route_shape`, and `create_audit_log_route_shape` return (new `AuditStreamAuth`), where they were `Omit<RouteSpec, 'handler'>`.

  **Removed:** `rate_limit_exceeded_response(c, retry_after)` (`rate_limiter.ts`) — `route_fail(REST_RATE_LIMIT_EXCEEDED, {retry_after})`, the same body and `Retry-After` header.

  **The surface, one move.** `REST_DATABASE_CONNECTION_FAILED` declares the fields its body carries, `{connected: literal(false), type: string}`, the body `GET /health` and the Rust spine send on a failed check, so that route's 503 schema gains `connected` and `type`, both required. The body's keys are now written `error` first (`{"error":…,"connected":false,"type":…}`), as every failure's are.

  **Testing.** `stub_handler()` returns a `route_raw` result; new `stub_route_spec(shape)` is a spec whose handler throws, for a surface described and never served (`create_rust_spine_consumer_surface_spec`'s spine routes). `describe_adversarial_404`'s stub handlers answer through `route_fail`.

  **To migrate**, in order:

  1. Wrap each route spec literal in `define_route({...})` (an array of them: each element), and drop a `: RouteSpec` annotation on a literal; type a factory's return `RouteSpec` or leave it inferred. A literal whose handler fails to typecheck reports only that, so the brand errors appear once the handlers are fixed and the first error count understates the work.
  2. In each handler, `return c.json(value)` becomes `return route_ok(value)`; `return c.json({error: CODE}, status)` becomes `return route_fail(REST_X)` (with its fields: `route_fail(REST_X, {field})`), declaring `REST_X` in `errors` unless `auth` or `rate_limit` derives it; `rate_limit_exceeded_response(c, retry_after)` becomes `route_fail(REST_RATE_LIMIT_EXCEEDED, {retry_after})`; any other response (`c.body`, `c.text`, `new Response`, a stream, an SSE response) is wrapped in `route_raw(...)`, and a JSON body it carries is built with `c.body(JSON.stringify(x), status, {'Content-Type': 'application/json'})` if it is not the route's own answer. Leave `c.header` and `setCookie` calls where they are. A value typed `unknown` or an unconstrained generic narrows (or is cast to `{} | null`) before `route_ok`.
  3. Fix what the types now find: an output a handler's value doesn't match, a failure the route doesn't declare (declare it, or answer what is declared), a required field left out of a failure.
  4. A hono-free shape typed `Omit<RouteSpec, 'handler'>` (or `satisfies` it) becomes `define_route_shape({...})`, and `{...shape, handler}` becomes `attach_route_handler(shape, handler)`; a surface-only spec built from a shape takes `stub_route_spec(shape)`.
  5. A test that calls `spec.handler(c, route)` and reads a `Response` reads it through `to_route_response(c, await spec.handler(c, route))`, as does a handler mounted on Hono directly (`app.post(path, async (c) => to_route_response(c, await spec.handler(c, route)))`).
  6. Find the helpers that answer for a handler: one annotated `(c) => Response` that answers `c.json` (a `file_not_found(c)`), or an `enforce_*(): Response | null`. Wrapped as `route_raw(helper(c))` it typechecks, as its return type no longer says `c.json`, and the route's typed link is lost for that answer. Have it return a `RouteFailOf<typeof REST_X>` (`route_fail(REST_X, {message})`, with a definition that declares the fields it sends, such as `message`), and forward it from the handler (`if (failure) return failure`). A helper that answers text (`c.text`) stays a `route_raw`, outside the typed link.
  7. A handler typed `any`, or in JS, that still returns a `Response`, or a result no factory made (a `{ok: true}` without `value`, a failure without its `status` or `def`, an `ok` other than `true`, `false`, or `'raw'`, a raw result without a response, `undefined` or `null`), answers 500 `internal_error` at runtime (`to_route_response` throws inside the dispatch), rolling back its transaction and discarding its `emit_after_commit` effects.
  8. Regenerate any committed attack-surface snapshot that holds the `GET /health` of `create_db_route_specs` (`gro gen`), and review its 503.

## 0.165.0

### Minor Changes

- break: error coverage counts each declared code at a status apart, and `describe_standard_integration_tests` takes a required `base_url`. ([55f3ab3](https://github.com/fuzdev/fuz_app/commit/55f3ab3))

  **Counting.** `ErrorCoverageCollector.record` with a `code` (and `assert_and_record`, which reads it from the body) covers that (route, status, code) alone; it used to also mark the status covered, so any recorded code covered every code declared there. `record`'s `code` is required, `string | null`: `null`, for a response that carries none, is the one way to cover every code at a status, so any-code coverage is asked for and never had by leaving the code out. `assert_and_record` records `null` for a body with no `error`, and throws when the body was consumed and no `code` was given. Coverage figures go down wherever responses shared a status across codes — a `forbidden_origin` 403 no longer covers `credential_type_required` — so a tight `error_coverage_min` may need the missing codes driven.

  **Middleware gates.** `describe_standard_integration_tests` counts the middleware errors it declares on each route by probing them: a new middleware-gates group sends each counted route (login, logout, password, signup, the RPC pair) one bodiless, credential-free request head per gate the route's error map declares — a foreign `Origin` → 403 `forbidden_origin`, a foreign `Host` → 403 `forbidden_host` where the surface declares the Rust spine's host gate, a declared `Content-Length` one byte over the route's cap → 413 `payload_too_large`, and, in-process only, an unreadable `Content-Length` → 400 `invalid_content_length` — and records each refusal in its error coverage. A gate the map doesn't declare on a route (a carve-out, a backend without the layer, `max_body_size: null`) gets no probe. The suite also records the error responses it already asserted, each with its code: signup's 403 `no_matching_invite` and 409 `signup_conflict`, the `/login`, `/logout` and `/password` 401s, and the admin route's 403; the admin suite's 401/403 probes record their codes too. The code-less records of the RPC endpoint's 401s are gone, as its refusals are JSON-RPC envelopes and no surface declares a REST 401 there. A counted route whose path has a param or wildcard is refused (`plan_middleware_gate_probes` throws) rather than probed at its literal template. The probes live in the new `testing/middleware_gate_probes.ts` (`plan_middleware_gate_probes`, `send_middleware_gate_probe`, `assert_middleware_gate_refusal`, `format_middleware_gate_probe`, `MiddlewareGateProbe`).

  **Options.** `StandardIntegrationTestOptions` takes `base_url` (required: the backend's socket, which the probes write to with `raw_http_send_head`, since `fetch` replaces a caller's `Host` and `Content-Length`; `null` in-process), `max_body_bytes` and `rpc_max_body_bytes`, the backend's caps when they aren't the spine default, and `check_uncovered_errors`, called with the declared paths the suite left uncovered before the floor is asserted, for a wiring that holds its coverage to an exact set. `StandardCrossProcessTestOptions` takes the same, `base_url` required, and `describe_spine_cross_suites` forwards the handle's `base_url` and its `rpc_max_body_bytes`. `default_in_process_suite_options` gives `base_url: null` and `max_body_bytes` from `app_options.max_body_size`, and passes `max_body_size` and `origin_carve_outs` to the surface it builds, so a disabled limit or a carved-out route is no longer declared, nor probed. `raw_http_send_head` takes `host`, the `Host` to send in place of the base URL's, and throws on a CR or LF in the host or a header name or value.

  It stays required rather than defaulting to in-process: a suite can't tell a socket transport from an in-process one, and a cross-process run left without it would send the probes through `fetch`, which drops their `Host` and `Content-Length`, and fail on answers the gates never gave.

  **To migrate:** a caller of `record` passes the body's code, or `null` for a response without one; a direct caller of `describe_standard_integration_tests` or `describe_standard_cross_process_tests` passes `base_url`, and the backend's caps where they differ from the default; callers through `default_in_process_suite_options` or `describe_spine_cross_suites` need nothing, beyond the `rpc_max_body_bytes` a backend with its own RPC cap already passes.

- break: `resolve_valid_path` takes caller-supplied param values and throws on a `{re}` value its pattern refuses, and `assert_full_middleware_stack` honours carve-outs. ([8de1667](https://github.com/fuzdev/fuz_app/commit/8de1667))

  **Param values.** `resolve_valid_path(path, params_schema?, param_values?)` fills a param from `param_values` first, percent-encoded as the generated values are, so a `/` or `#` in it reaches the handler whole. A `:name{re}` param's value, supplied or generated, must now match its pattern — anchored `^(?:re)$` as Hono's RegExpRouter reads it (its TrieRouter leaves a top-level alternation ungrouped, `^re$`, which accepts more, so the check is the stricter of the two), over the value as Hono's router decodes it — or `resolve_valid_path` throws naming the route and the param and saying how to supply one, where such a route used to resolve to a path no route matches and 404; a supplied `''`, `.` or `..`, which the URL normalizes away, throws too, and so does a `param_values` entry naming no param of the path. No value is guessed from the pattern. The suites that resolve route paths take the values as `param_values: RouteParamValues` (new, in `testing/schema_generators.ts`: route key `'METHOD /path'` → param name → value): `describe_round_trip_validation`, `describe_data_exposure_tests`, `describe_adversarial_auth`, `describe_adversarial_input`, `describe_adversarial_404`, and `describe_standard_attack_surface_tests`, which forwards them to its three adversarial groups. `describe_standard_cross_process_tests` forwards its `param_values` to the round trip and data exposure, and `describe_spine_cross_suites` takes it as a `standard` override. `http/route_error_check.ts` exports `compile_route_param_pattern` and `decode_route_path`, the reading `find_route_spec` and `compile_route_path` share.

  **Carve-outs.** `assert_full_middleware_stack`, the attack-surface suite's "full middleware stack on API routes" check, expects of each route the full list less each layer that carves it out: a layer whose `path` and one of whose `carve_outs` apply to the route (new `middleware_carves_out` in `http/schema_helpers.ts`, the half of `middleware_spec_applies` the surface and the route error map read), with no other layer of its name running there. So a consumer can carve a path under `/api/` out of a layer and keep the check. Everything else is held exactly as before: a route missing a layer no carve-out explains fails, and so does a carved-out route still listing it.

  **To migrate:** a suite that resolves the path of a `{re}` route its fallback can't match now throws for it; pass a value for the param in that suite's `param_values`, or `skip_routes` the route.

## 0.164.0

### Minor Changes

- break: the REST error model and the leaf HTTP schemas are `@fuzdev/fuz_schema`, every error a route answers is one it declares, and each route's declared errors are one map of per-code error definitions, read by the surface, a DEV-only error check, and the test helpers. Request verdicts are unchanged; a committed surface snapshot changes once (below). ([551ce06](https://github.com/fuzdev/fuz_app/commit/551ce06))

  **What became fuz_schema.** The leaf schemas: `WireIssue` (`schema_issues.ts`), `HealthResponse` (`http/health_schema.ts`, which `ui/backend_probe.svelte.ts` reads through `loose_object(HealthResponse.def)`, so the browser probe no longer imports Zod), the bodies of `create_health_route_spec`, `create_ready_route_spec` and `create_server_status_route_spec` (`http/common_routes.ts`), `create_surface_route_spec` (`server/surface_route.ts`) and `create_audit_log_route_shape`, each `null` a `literal(null)`; `XAccelConfig` (`server/x_accel.ts`) and `FileFactUrl` (`db/file_fact_url.ts`), now fuz*schema `Branded` types; `DaemonToken`; `OriginPatternErrorKind` and `AllowedOriginsErrorKind` (`http/origin.ts`, `one_of`s: `.def` for `.options`); the cross-backend origin-conformance and action-manifest schemas (`ActionManifestEntry`, `ActionManifest`), whose `capture*\*`probes take either library (new`parse_capture_answer`). The error bodies: every REST error is a definition (below). `RouteAuth` (`http/auth_shape.ts`) is an interface, the Zod schema deleted, its invariants still checked by `assert_route_auth_invariants`; `AuthAxisState`is a`one_of`; `RateLimitKey`moves to`rate_limiter.ts`, a `one_of`. Every schema of `create_db_route_specs` (`http/db_routes.ts`), and the params of `create_serve_fact_route_spec`and`create_serve_cell_fact_route_spec`, over the fuz_schema `Uuid`and a new fuz_schema`FactHashSchema`in`primitive_schemas_fuz.ts` (`brand(pipe(string, regex(FACT_HASH_EXACT)), 'FactHash')`, the same verdicts, output and `pattern`as the Zod one in`primitive_schemas.ts`, which stays). The types, read by `Infer`, keep their names and shapes but where a table below says otherwise; the role and credential-type lists are `Array<string>`where Zod typed them`ReadonlyArray<string>`.

  **The error model.** `rest_error(status, code, fields?, headers?)` makes a `RestErrorDef` (its body types `RestErrorSchema`, `RestErrorBody`, `RestErrorEntries`): one code at one HTTP status, its body `loose_object({error: literal(code), ...fields})` as `.schema`, and `headers` derived from a body (`Retry-After`). Every code a route or middleware answers has one, named `REST_*` after its `ERROR_*` code (`REST_TABLE_NOT_FOUND`, `REST_RATE_LIMIT_EXCEEDED` with `retry_after`, `REST_INSUFFICIENT_PERMISSIONS` with `required_roles`, `REST_AUTHENTICATION_REQUIRED_BOOTSTRAP` for `/api/account/status`'s 401 with `bootstrap_available`, …). The `ERROR_*` strings stay and carry no status, as they double as JSON-RPC `data.reason`s; new are `ERROR_SCHEMA_DRIFT`, `ERROR_DB_UNREACHABLE`, `ERROR_INTERNAL_ERROR` and `ERROR_FORBIDDEN_HOST`. A code must match `^[a-z][a-z0-9_]*$` (`REST_ERROR_CODE_PATTERN`, `is_rest_error_code`): `rest_error` throws on one off it, or on `fields` holding an `error`, and a literal plainly off it (prose, uppercase, a leading digit) is a type error; prose goes in `message`, which the UI shows in preference to the code (new `format_error_body` in `ui/ui_fetch.ts`, read by `parse_response_error`, `TableState`'s row delete and `AuthState`'s bootstrap). `RouteSpec.errors` and `MiddlewareSpec.errors` are `ReadonlyArray<RestErrorDef>` (`errors: [REST_TABLE_NOT_FOUND, rest_error(409, 'slug_taken')]`), where they were status → schema maps; `apply_route_specs` refuses anything else at registration. A route's error map (new `http/route_errors.ts`) is the union of three layers — derived from its slots, each middleware layer that runs on it, and its own — where nothing replaces anything: a definition at a status another layer declares is one more branch there, and a repeat counts once (`same_rest_error`, `dedupe_rest_errors`). `derive_route_errors` narrows to the slots a route has: the body codes (`invalid_request_body`, `invalid_json_body`) only off `GET` and with an input, `invalid_route_params` only with `params`, `invalid_query_params` only with a `query`, the 401 `authentication_required` exactly, the 415 on every `POST`. `resolve_app_route_error_maps` builds every route's `RouteErrorMap` (`{defs, schemas}`) from a `RouteErrorMapSpec` keyed `METHOD path` by `format_route_key` (`http/surface_query.ts`, which now takes a route spec too); `create_app_surface_spec` builds them once as `AppSurfaceSpec.route_error_maps`. `create_app_server` mounts the body limit as a `*` middleware spec ahead of the others declaring 413 `payload_too_large` and 400 `invalid_content_length` (`create_body_limit_middleware_spec`, its hono-free shape `body_limit_middleware_shape` in `http/body_limit_schema.ts`; absent with `max_body_size: null`), and the origin check declares `REST_FORBIDDEN_ORIGIN`. New `RouteSpec.jsonrpc`, set by `create_rpc_endpoint`: on such a route a JSON-RPC error envelope is not a REST error body. Renamed or deleted, nothing left at the old name:

  | 0.163.0                                                                                                                                                                                                                                                                                                        | now                                                                                                                              |
  | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
  | `ApiError`, `ValidationError`                                                                                                                                                                                                                                                                                  | deleted: read a body through its route's definitions                                                                             |
  | `PermissionError`, `CredentialTypeRequiredError`, `TokenScopeRequiredError`, `RateLimitError`, `PayloadTooLargeError`, `UnsupportedContentTypeError`, `ForeignKeyError`, `ActorRequiredError`, `ActorNotOnAccountError`, `NoActorsOnAccountError`, `AccountVanishedError`, `AccountStatusUnauthenticatedError` | deleted: the definition's `.schema` (`REST_INSUFFICIENT_PERMISSIONS.schema`, …, `REST_AUTHENTICATION_REQUIRED_BOOTSTRAP.schema`) |
  | `RouteErrorSchemas`, `DerivedErrorSchemas`                                                                                                                                                                                                                                                                     | `ErrorSchemas` (`Record<number, AnySchema>`, built by `to_error_schemas(defs)`)                                                  |
  | `derive_error_schemas`, `DeriveErrorSchemasOptions`                                                                                                                                                                                                                                                            | `derive_route_errors`, `DeriveRouteErrorsOptions`, returning definitions                                                         |
  | `merge_error_schemas`, `strip_undefined_error_schemas`, `collect_middleware_errors`                                                                                                                                                                                                                            | `resolve_route_error_map(spec, middleware_specs?)`, `resolve_app_route_error_maps`, `get_route_error_map`                        |
  | `READY_ERROR` (`db/schema_ready.ts`)                                                                                                                                                                                                                                                                           | `ERROR_SCHEMA_DRIFT`, `ERROR_DB_UNREACHABLE`                                                                                     |
  | `RateLimitKey` in `http/error_schemas.ts`                                                                                                                                                                                                                                                                      | `rate_limiter.ts`                                                                                                                |
  | the Zod `RouteAuth` schema                                                                                                                                                                                                                                                                                     | the `RouteAuth` interface                                                                                                        |
  | `extract_declared_error_codes`, `extract_404_error_code`                                                                                                                                                                                                                                                       | the definitions of the route's map                                                                                               |
  | `checks_content_type`                                                                                                                                                                                                                                                                                          | `method === 'POST'`                                                                                                              |

  **Enforcement.** In DEV, `create_app_server` mounts one error check outermost (new `http/dev_route_error_check.ts`, `create_dev_route_error_check({route_specs, route_error_maps, log})` (`DevRouteErrorCheckOptions`, `DevRouteErrorCheckSpec`)), so a middleware's refusal counts as much as a handler's: it finds the request's route with Hono's own router, as Hono dispatches (`create_route_lookup`, `HEAD` read as `GET`), and logs a JSON body at 400 and up whose status the route's map lacks (`Undeclared error status (418): GET /path`) or that is off the status's schema (`Error schema mismatch (409): GET /path`). A 500 `internal_error` and a 503 `service_unavailable` are always accepted, an envelope on a `jsonrpc` route is skipped, as are non-JSON responses and unmatched requests; it never changes the response, and outside DEV the factory returns `null`. `apply_route_specs` checks only a 2xx body against `output` in DEV, where 0.163.0 also checked errors. The rule is shared, hono-free, in `http/route_error_check.ts` (`check_route_error` (a `RouteErrorCheck`), `ALWAYS_ACCEPTED_ERRORS`, `is_error_status`, `is_json_response`, `format_route_error_check`), with the test helpers' route lookup, which reads a template as Hono does (`split_route_template`, `parse_route_param` (a `RouteParam`), `compile_route_path`, `to_mounted_routes`, `find_mounted_route` (`MountedRoute`)). The test helpers fail the same way: `assert_response_matches_spec` throws on a JSON error at an undeclared status or off its schema, with the same exemptions, through the new `assert_error_response_declared(errors, jsonrpc, response, label)`, and reads only a JSON `Content-Type` as a body, so the round trips and `ErrorCoverageCollector.assert_and_record` do too; `find_route_spec` takes the first spec in mount order matching the path, `HEAD` as `GET`; `assert_error_schema_valid` fails a code the route doesn't declare at the status; the adversarial input and 404 suites hold each refusal to the route's own map, and the attack-surface suite's `correct auth passes guard` holds a handler's JSON error to it. `AdversarialHeaderCase.expected_error` and `BearerAuthTestOptions.expected_error` are `RestErrorDef`s, checked for status, code and body (the standard header cases use `REST_FORBIDDEN_ORIGIN`), and `expected_error_schema` is gone from both. `resolve_valid_path` fills only whole param segments, as Hono reads them, so a `:` inside a literal segment (`/v1/files:upload`) stays and a `:name{re}` is filled whole, its `test_<name>` fallback percent-encoded. The value comes from the params schema alone, never from `re`, so it can miss its own pattern (`/:slug{.+\.git}/info/refs` resolves to `/test_slug/info/refs`, which the route refuses, as it did before). A `{re}` route whose handler checks the param, which used to receive the literal `test_<name>{re}`, now gets past that check. The error-schema tightness checks collapse into `assert_error_codes_specific` (every declared body's `error` is a `const` or an `enum`) and `assert_error_codes_well_formed` (every code matches the pattern), both in `assert_surface_invariants`; gone are `assert_error_schemas_structurally_valid`, `assert_404_schemas_use_specific_errors`, `audit_error_schema_tightness`, `assert_error_schema_tightness`, `default_error_schema_tightness`, `resolve_standard_error_schema_tightness`, `fuz_app_stock_route_tightness_allowlist`, `ErrorSchemaTightnessOptions`, `ErrorSchemaSpecificity`, `ErrorSchemaAuditEntry`, and `describe_standard_attack_surface_tests`' `error_schema_tightness` option and test. `assert_input_routes_declare_400` / `assert_params_routes_declare_400` / `assert_query_routes_declare_400` require the slot's own code, the input check skipping `GET`. Error coverage reads the maps' definitions, one row per (status, code), `UncoveredEntry.code` always set, and `describe_standard_integration_tests` no longer ignores 403; its denominator now includes `forbidden_origin` and the body limit's 413 and 400 on every route.

  **The surface, regenerated once.** Every route gains the body limit's 413 `payload_too_large` and 400 `invalid_content_length` and the origin check's 403 `forbidden_origin`; a status with several definitions is an `anyOf` of their bodies in order — derived, middleware, explicit. The input 400 narrows to the codes a route's slots answer, where it was one `enum` of the four. The 401 is `const: 'authentication_required'` (it was any string), each 403 names its code, and the 429's `retry_after` is `{type: 'integer', minimum: 0}`. `/ready`'s 503 is an `anyOf` of `schema_drift` and `db_unreachable` loose objects (it was a strict object over an enum). Signup, bootstrap, login and password drop their explicit body 400s and the fact routes their params 400, all now derived; `POST /api/account/password` declares the 401 `invalid_credentials` its handler answers; the db routes declare only their handlers' codes. Outputs that are counts are integers, `{type: 'integer', minimum: 0}`, on the surface and on DEV output validation: `/api/server/status`'s `uptime_ms` (`get_uptime_ms` returns whole milliseconds), `GET /tables`' `row_count`, `GET /tables/:name`'s `total`, `offset` and `limit`. That route's `offset` and `limit` query params are `{type: 'string', pattern: '^[+-]?\\d+$'}` with their bounds in the `description`, where Zod wrote integers, with one `info` diagnostic for that query; their verdicts and outputs are unchanged, a refusal's issues differ. Each `readOnly` annotation is written after its node's `type` and `items`. On a surface built by `create_rust_spine_consumer_surface_spec` with `host_gate`, every route declares 403 `forbidden_host` (new `REST_FORBIDDEN_HOST`, the Rust spine's host gate).

  **To migrate**, in order:

  1. Import the definitions from `@fuzdev/fuz_app/http/error_schemas.ts`: a `X = REST_X.schema` alias is now `REST_X.schema` (`parse_or_throw(REST_RATE_LIMIT_EXCEEDED.schema, body)`), and parse with fuz_schema's `parse` / `is` / `parse_or_throw` or `parse_any`; `ValidationError` and `ApiError` have no replacement but the route's own definitions. `RateLimitKey` comes from `rate_limiter.ts`, and a value typed by `RouteAuth.parse` is typed with the `RouteAuth` interface.
  2. Rewrite each `errors` as a list of definitions (`errors: [REST_TABLE_NOT_FOUND, rest_error(409, 'slug_taken', {slug: string})]`), dropping entries the derivation now covers (the body and query 400s, the params 400 on a route with a `params` schema, the 401, the gates' 403s, the 429, the 415) — a handler that reads a param itself and answers `invalid_route_params` declares `REST_INVALID_ROUTE_PARAMS` — and declare every error a route or middleware answers, `MiddlewareSpec.errors` included — an undeclared one now fails the test helpers and logs in DEV.
  3. Make every `error` a code: `'File not found'` becomes `rest_error(404, 'file_not_found')`, the prose moved to `message`.
  4. Hold any of these schemas in a fuz_schema schema, as a Zod object can no longer hold them.
  5. Read a route's declared errors through `surface_spec.route_error_maps` or `resolve_route_error_map`; pass the maps where the helpers take them (`assert_response_matches_spec`'s last argument, `new ErrorCoverageCollector(route_error_maps)`, `get_route_error_schema`, `assert_error_schema_valid`).
  6. In the testing options, add `'body_limit'` first to `expected_api_middleware`, or, for an app mounted with `max_body_size: null`, pass `max_body_size: null` to `create_test_app_surface_spec` and leave `expected_api_middleware` as it is; pass `REST_*` definitions as `expected_error`, drop `expected_error_schema` and `error_schema_tightness`, and drop calls to the removed tightness functions; lower a tight `error_coverage_min`, or cover the new middleware errors.
  7. An app that mounts `apply_route_specs` itself and wants its errors checked mounts `create_dev_route_error_check` ahead of everything.
  8. Regenerate committed surface snapshots (`gro gen`) and review the diff above.

## 0.163.0

### Minor Changes

- break: `POST /bootstrap`'s `token` is at most `BOOTSTRAP_TOKEN_LENGTH_MAX` (4096) UTF-16 code units, the new constant in `auth/bootstrap_route_schema.ts` and the token file's cap (`MAX_SECURE_FILE_SIZE` bytes), where `BootstrapInput` had no maximum. A longer token, which could never match the file, is a malformed body, `400 invalid_request_body` before the window check or the token read, with no `bootstrap` failure audit row, where it was a `401 invalid_token` with one (or the closed window's `403` after bootstrap). The route surface's `token` gains `maxLength: 4096`. The Rust spine's `BOOTSTRAP_TOKEN_LENGTH_MAX` counts the same units. ([2b5e311](https://github.com/fuzdev/fuz_app/commit/2b5e311))
- break: the account domain's remaining schemas are `@fuzdev/fuz_schema` schemas, not Zod: `ClientApiTokenJson` (`auth/account_schema.ts`); every input and output of `all_account_action_specs` (`auth/account_action_specs.ts`), the four parameterless inputs `VerifyInput`, `SessionListInput`, `SessionRevokeAllInput` and `TokenListInput` fuz*schema's `void`, and `SessionRevokeOutput`, `SessionRevokeAllOutput`, `TokenCreateInput`, `TokenCreateOutput` and `TokenListOutput` `object`s; `ApiTokenId` (`auth/api_token.ts`), which `TokenRevokeInput` and the `token_create` / `token_revoke` audit metadata now hold in place of their inline copies; `TokenScope` and `TokenScopeInput` (`auth/token_scope.ts`) and `TokenLifetimeInput` (`auth/token_lifetime.ts`), `variant`s of strict `object` arms; `Password` and `PasswordProvided` (`auth/password.ts`); and the schemas of the account, signup and bootstrap routes, `AccountStatusInput`, `AccountStatusUnauthenticatedError`, `LoginInput`, `LoginOutput`, `LogoutInput`, `LogoutOutput`, `PasswordChangeInput`, `PasswordChangeOutput` (`auth/account_route_schema.ts`), `SignupInput`, `SignupOutput` (`auth/signup_route_schema.ts`), `BootstrapInput` and `BootstrapOutput` (`auth/bootstrap_route_schema.ts`), with each route's error bodies (`loose_object`s) and `/verify`'s `literal(null)`. `UsernameProvided` leaves `primitive_schemas.ts` for `primitive_schemas_fuz.ts`, as `pipe(bounded_string({min: 1, max: USERNAME_PROVIDED_LENGTH_MAX}), message(regex(/\S/), …), transform(trim + lowercase))`: JS `\s` is exactly the set `trim` removes, so it refuses what the Zod one refused, a whitespace-only string with the same message, and outputs what it output. The Zod `Username` and `Email` stay. The types, read by `Infer`, keep their names and shapes. Every input gives the Zod verdict and output; the outputs tighten, on DEV output validation and on the client's output check (`ActionEvent`) alike: a `ClientApiTokenJson`'s `id` is an `ApiTokenId` and its `created_at`, `last_used_at` and `expires_at` `Timestamp`s (the last two nullable), and so is `TokenCreateOutput`'s `expires_at`, where Zod took any string (both spines mint `tok*`and twelve base64url characters and write`YYYY-MM-DDTHH:MM:SSZ`); `SessionRevokeAllOutput`'s `count`and`PasswordChangeOutput`'s `sessions*revoked`and`tokens_revoked`are non-negative integers, where Zod took any number; and the`username`of`LogoutOutput`, `SignupOutput`and`BootstrapOutput`is`UsernameCanonical`, so a username with an uppercase letter fails where Zod took it (`/logout`) or gave its lowercase (`/signup`, `/bootstrap`). An issue's `message`in a DEV response is fuz_schema's`format_issue` line, the path ahead of the text (`username: Username must not be empty after trimming whitespace`). A parsed object is the input itself when nothing in it changed, in the input's key order, where Zod built a copy in schema order: no stored document moves, as `serialize_token_scope`writes what the`token_scope*\*`constructors build, and a`TokenScope`parsed from the database keeps the stored key order. An error body given an own`**proto**`key keeps it, where Zod's copy dropped it. On the surface,`/login`'s `username`gains`pattern: '\\S'`; the output `username`of`/logout`, `/signup`and`/bootstrap`is`UsernameCanonical`'s `minLength`, `maxLength`and lowercase`pattern`, the `info`diagnostics of the`Username`transform on the`/signup`and`/bootstrap`outputs gone;`/signup`'s `email`gains`maxLength: 254`, its byte `check`an`info`diagnostic on the input; the revoke counts of`account_session_revoke_all`and`/password`are`{type: 'integer', minimum: 0}`; `account_token_create`'s `expires_at`and the timestamps of an`account_token_list`row gain`format: 'date-time'`and the`iso_datetime` `pattern`, the nullable ones an `anyOf`with`{type: 'null'}`; a row's `id`gains the`ApiTokenId` `pattern`; and `account_token_create`'s `name`writes its`description`after`type`and`maxLength`. Every error schema is unchanged. Regenerate a committed surface snapshot. Generated `action_collections.ts`types the account methods with`Infer<…>`; regenerate with `gro gen`. To migrate: parse these schemas with fuz_schema's `parse`/`is`/`parse_or_throw`or`parse_any` (`is(Password, value)`for`Password.safeParse(value).success`), import `UsernameProvided`from`primitive_schemas_fuz.ts`, and hold `TokenLifetimeInput`, `TokenScopeInput`, `ApiTokenId`or`Password`in a fuz_schema`object`, as a Zod object can no longer hold them. ([913b6ef](https://github.com/fuzdev/fuz_app/commit/913b6ef))
- break: the auth name registries and audit vocabularies are `@fuzdev/fuz_schema` schemas, not Zod, and the registry results carry only their maps. `create_role_schema`, `create_scope_kind_schema`, `create_grant_path_schema` and `create_credential_type_schema` are renamed `create_role_registry`, `create_scope_kind_registry`, `create_grant_path_registry` and `create_credential_type_registry`, and no longer return the Zod `Role`, `ScopeKind`, `GrantPath` and `CredentialType` schemas: their results `RoleSchemaResult`, `ScopeKindSchemaResult`, `GrantPathSchemaResult` and `CredentialTypeSchemaResult` are renamed `RoleRegistry` (`{role_specs}`), `ScopeKindRegistry` (`{scope_kinds}`), `GrantPathRegistry` (`{grant_paths}`) and `CredentialTypeRegistry` (`{credential_types}`); `CreateRoleSchemaOptions` is `CreateRoleRegistryOptions` and `builtin_role_specs_by_name` is `builtin_role_specs`; check membership with the map's `has`. `BuiltinRole`, `BuiltinGrantPath` and `BuiltinCredentialType` are types only, `(typeof BUILTIN_ROLES)[number]` and the like, and so is `AuditEventType` (`(typeof AUDIT_EVENT_TYPES)[number]`), which is no longer a schema value: check a string's membership with `new Set<string>(AUDIT_EVENT_TYPES).has`, as the tuple's own `includes` takes only its members. `create_name_schema` (`auth/name_schema.ts`) returns a fuz_schema `pipe` of `bounded_string` and the grammar, so `RoleName`, `ScopeKindName`, `GrantPathName` and `CredentialTypeName` are fuz_schema schemas, and so are `AuditEventTypeName` and `AuditOutcome` (`auth/audit_log_schema.ts`). `auth/role_schema_fuz.ts`, `auth/scope_kind_schema_fuz.ts` and `auth/audit_log_schema_fuz.ts` are gone: import `RoleName` from `auth/role_schema.ts`, `ScopeKindName` from `auth/scope_kind_schema.ts`, and `AuditEventTypeName`, `AuditOutcome`, `AUDIT_EVENT_TYPE_NAME_REGEX`, `AUDIT_EVENT_TYPE_NAME_LENGTH_MESSAGE` and `AUDIT_EVENT_TYPE_NAME_PATTERN_MESSAGE` from `auth/audit_log_schema.ts`. Every verdict stays, and so does every message for a string: a string both too long and off a grammar gets the one length issue where Zod added the grammar issue after it, so the startup errors of the registries, of `validate_self_service_eligible_roles` and of `create_audit_log_config` read as before for any string; a value that is no string gets fuz_schema's message (`Invalid role name "1": expected string, received number`). The wire inputs and outputs already held the fuz_schema names, so no surface or wire verdict moves. To migrate: parse these schemas with fuz_schema's `parse` / `is` or `parse_any`, and read a registry's map where its schema was read; a Zod schema can no longer hold them as a field. ([646ae18](https://github.com/fuzdev/fuz_app/commit/646ae18))
- break: the token-scope cap `MAX_TOKEN_SCOPE_BYTES` (`auth/token_scope.ts`) counts UTF-8 bytes of the document's compact JSON, as the Rust spine does, where it counted UTF-16 code units. `account_token_create` refuses a scope over 4096 bytes that is within 4096 code units, one with non-ASCII method names, with `invalid_params` and `ERROR_TOKEN_SCOPE_INVALID`, and its message gives the size in bytes; a stored token whose scope is such a document now fails closed, as it already did on the Rust spine: refused as a bearer and listed `unreadable`. `parse_token_scope` and `parse_stored_token_scope` measure the compact serialization of the parsed document, so a document handed back as text, such as the spaced text Postgres prints a `jsonb` as, is held to the cap it was minted under. The new `testing/token_scope_fixtures.ts` builds scope documents to a size. ([21cc624](https://github.com/fuzdev/fuz_app/commit/21cc624))

## 0.162.0

### Minor Changes

- break: the account and session rows are `@fuzdev/fuz_schema` schemas, not Zod: in `auth/account_schema.ts` `SessionId`, `SessionAccountJson`, `AuthSessionJson`, `RoleGrantSummaryJson`, `ActorSummaryJson`, `AdminAccountJson`, `PendingOfferSummaryJson` and `AdminAccountEntryJson` (`ClientApiTokenJson` stays Zod), `AdminSessionJson` (`auth/audit_log_schema.ts`), `SessionListOutput` and `SessionRevokeInput` (`auth/account_action_specs.ts`), so `account_verify`'s output too, `AccountStatusOutput` (`auth/account_route_schema.ts`), and `AdminAccountListOutput` and `AdminSessionListOutput` (`auth/admin_action_specs.ts`), whose `grantable_roles` take the fuz_schema `RoleName`. `SessionId` is `brand(Blake3Hash, 'SessionId')`, still a branded type minted by `hash_session_token`, over a new `@nodocs` fuz_schema twin of `Blake3Hash` in `primitive_schemas_fuz.ts` with the Zod one's message. Also new in `primitive_schemas_fuz.ts`: `BLAKE3_HASH_REGEX` and `BLAKE3_HASH_MESSAGE`, the twin's grammar and message, `UsernameCanonical` and its `USERNAME_CANONICAL_REGEX`, and `Timestamp`, `pipe(string, iso_datetime)`. Every object refuses unknown keys as the `z.strictObject`s did, `AdminAccountJson` holds `SessionAccountJson`'s entries and `AdminSessionJson` `AuthSessionJson`'s but `is_current`, and the types, read by `Infer`, keep their names and shapes. Three verdicts move, on DEV output validation and on the client's output check (`ActionEvent`) alike: every timestamp of these rows is a `Timestamp`, and so is every timestamp of `RoleGrantOfferJson` (`auth/role_grant_offer_schema.ts`) in each output and notification that holds it, where Zod took any string, so a stamp with an offset, a Postgres text cast (`2026-11-05 12:00:00+00`), one without its seconds or of a date that doesn't exist fails, while both spines write `YYYY-MM-DDTHH:MM:SSZ` and a `toISOString()` stamp passes; an account's `username` is `UsernameCanonical`, the bounds of `Username` and its grammar in lowercase with no transform, so a username with an uppercase letter fails where the Zod `Username` gave its lowercase, and a username off both grammars gets a `regex` issue whose `expected` is the lowercase pattern; and a grant's or a pending offer's `role` is a `RoleName` and its `scope_kind` a `ScopeKindName` or `null`, where Zod took any string. Where an output passes, the client's check now hands on the value it received, copied only where a UUID in it was lowercased, rather than Zod's copy, which had lowercased the username too. To hold the stored username to that grammar, a new `fuz_auth` migration, `account_username_lowercase`, adds `CHECK (username = lower(username))` to `account`, twinned by name on the Rust spine: on a database holding a username with an uppercase letter, which no creation path writes, it fails with `check_violation` (`23514`, the `MigrationError` of kind `migration-failed` naming the constraint), the chain rolls back and records nothing; lowercase those rows (`UPDATE account SET username = lower(username)`, which the unique index on `LOWER(username)` keeps from colliding) and migrate again. After it a direct insert of a mixed-case username fails on the CHECK, ahead of the unique index. The test harnesses store the lowercase, as every creation path does: `create_test_account_with_credentials` (so `bootstrap_test_keeper`, `TestApp.create_account` and the TS `_testing_reset`'s `extra_accounts`) and `create_test_account_with_actor` return the lowercased `account.username`, and the actor's `name` is the lowercase too; `seed_dev_account` stores its username lowercased the same way, for the account and its actor. The surface's JSON moves with the schemas: on the outputs of `account_verify`, `account_session_list`, `admin_account_list`, `admin_session_list` and `GET /api/account/status`, and on every timestamp of the role_grant_offer outputs and notifications, a timestamp node gains `format: 'date-time'` and the `iso_datetime` `pattern`, a nullable one written as an `anyOf` with `{type: 'null'}` where it was `type: ['string', 'null']`; an account's `username`, `{}` before, writes its `minLength`, `maxLength` and lowercase `pattern`; a `role` and a `scope_kind` write the name grammar's `maxLength` and `pattern`; and an account's `email` gains `maxLength: 254`, its byte `check` an `info` diagnostic where the `Username` transform's was. `account_session_revoke`'s input writes the same JSON. So a committed surface snapshot written through `gro gen` changes on those lines; regenerate it. Under DEV an issue's `message` is fuz_schema's text behind its path, the Zod custom message kept (`session_id: Expected a 64-character lowercase hex blake3 hash`), and the outputs' `username` and `email` give one issue where Zod gave two, as the admin inputs' do. Generated `action_collections.ts` types `account_session_revoke`'s input and the outputs of `account_verify`, `account_session_list`, `admin_account_list` and `admin_session_list` with `Infer<…>`; regenerate with `gro gen`. To migrate: code calling `.parse` / `.safeParse` / `.extend` / `.omit` on these schemas uses fuz_schema's `parse` and `parse_or_throw` (`parse_or_throw(SessionId, value)` for `SessionId.parse(value)`), spreads `def` into a fuz_schema `object` to extend one, or calls `parse_any` (`schema_issues.ts`) for either library; lowercase any username a test or seed writes to `account` directly. ([bd1769e](https://github.com/fuzdev/fuz_app/commit/bd1769e))
- break: the audit rows and the builtin audit metadata are `@fuzdev/fuz_schema` schemas, not Zod, and audit metadata takes either library. `AuditLogEventJson`, `AuditLogEventWithUsernamesJson` and `RoleGrantHistoryEventJson` (`auth/audit_log_schema.ts`) are fuz_schema `object`s over the `AuditEventTypeName` and `AuditOutcome` twins, the latter two holding `AuditLogEventJson`'s entries, and so are the outputs of `audit_log_list` and `audit_log_role_grant_history` (`AuditLogListOutput`, `AuditLogRoleGrantHistoryOutput`) and the params of every `audit_log_event_specs` entry (`realtime/audit_log_sse.ts`). Their verdicts are the Zod ones but for `created_at`, a `Timestamp` where Zod took any string, so a row whose stamp is no RFC 3339 UTC date-time fails DEV output validation, the client's output check and a `create_validated_broadcaster` over the audit specs; both spines write `YYYY-MM-DDTHH:MM:SSZ`. `seq` is `pipe(number, safe_integer)`, the verdicts of Zod's `.int()`: a finite number that is no safe integer gets one `safe_integer` issue, where Zod gave an `integer` one for a fraction and a `max_value` one past the safe range; an `event_type` too long and off its grammar gets the length issue alone; and an issue's `message` is fuz_schema's text behind its path. On the surface each `created_at` node of those outputs and of every audit event's params gains `format: 'date-time'` and the `iso_datetime` `pattern`; nothing else of them moves, so regenerate a committed surface snapshot. `audit_metadata_schemas` are fuz_schema `loose_object`s (`nullable` where an event may carry none, `literal(null)` for `logout`), each with the fields, optionality and descriptions it had, `session_revoke`'s `session_id` stays the branded `SessionId`, now fuz_schema's brand, so `AuditMetadataMap` types it so; they give the Zod schemas' verdicts and outputs, unknown keys kept, and the issues the insert-time validation logs differ only in the kind of the issue a value that is no object gets (`loose_object` where Zod's was `object`) and in an over-long `signup` `email` (one `max_length` issue). `AuditLogConfig.metadata_schemas` is `Record<string, ValidationSchema>` and `create_audit_log_config`'s `extra_events` takes a Zod or a fuz_schema schema, or `null`, and now throws on a value that is neither; `query_audit_log` validates through `parse_any`, so the `[audit_log] metadata mismatch` line logs fuz_schema `SchemaIssue`s for a fuz_schema schema; a dropped row's log line masks the `sensitivity: 'secret'` top-level fields of an object schema of either library, under its wrappers; and `assert_audit_event_metadata` (`testing/audit_drift_guard.ts`) closes a builtin's `loose_object` by spreading its `def` into an `object`, its failure text built by `format_issue`. Fixed: the Zod branch of a dropped row's secret masking read a metadata key through the shape's prototype, so a key the shape only inherits (`constructor`, `toString`, or a `__proto__` as `JSON.parse` makes one) threw, the dropped row's `audit row dropped` line was never logged and the write's promise (`emit_pool`'s) rejected; the line is now logged, masked by the schema's own entries alone. `zod_maybe_get_field_schema` (`zod.ts`) reads only a shape's own fields, so it gives `undefined` for such a key and `zod_get_field_schema` throws. A consumer's Zod `extra_events` keep working unchanged. `AUDIT_EVENT_TYPE_NAME_REGEX`, `AUDIT_EVENT_TYPE_NAME_LENGTH_MESSAGE` and `AUDIT_EVENT_TYPE_NAME_PATTERN_MESSAGE` move from `auth/audit_log_schema.ts` to `auth/audit_log_schema_fuz.ts`, whose twins the rows are built from. The Zod `Blake3Hash` is removed from `primitive_schemas.ts`, nothing using it, and the fuz_schema `Blake3Hash` of `primitive_schemas_fuz.ts` is documented, no longer `@nodocs`. Generated `action_collections.ts` types the outputs of `audit_log_list` and `audit_log_role_grant_history` with `Infer<…>`; regenerate with `gro gen`. To migrate: parse these schemas and `audit_metadata_schemas` entries with fuz_schema's `parse` / `parse_or_throw` or `parse_any`; extend a row by spreading its `def` into a fuz_schema `object`; import the event-type name constants from `auth/audit_log_schema_fuz.ts`; for the Zod `Blake3Hash`, use the fuz_schema one or `z.string().regex(BLAKE3_HASH_REGEX, BLAKE3_HASH_MESSAGE)` with the constants of `primitive_schemas_fuz.ts`. ([fbbe209](https://github.com/fuzdev/fuz_app/commit/fbbe209))
- break: the invite rows are `@fuzdev/fuz_schema` schemas, not Zod: `InviteJson` and `InviteWithUsernamesJson` (`auth/invite_schema.ts`), the latter holding `InviteJson`'s entries with the resolved `created_by_username` and `claimed_by_username` as plain strings, and the outputs of `invite_create` and `invite_list` (`InviteCreateOutput`, `InviteListOutput`), so every input and output of `all_admin_action_specs` is a fuz_schema schema and neither `auth/admin_action_specs.ts` nor `auth/invite_schema.ts` imports Zod. The types, read by `Infer`, keep their names and shapes. Two verdicts move, on DEV output validation and on the client's output check (`ActionEvent`) alike: an invite's `username` is `UsernameCanonical` or `null`, so a username with an uppercase letter fails where the Zod `Username` gave its lowercase, and a username off both grammars gets a `regex` issue whose `expected` is the lowercase pattern; both spines' `invite_create` lowercase the username they store. And `created_at` and `claimed_at` are `Timestamp`s, where Zod took any string; both spines write `YYYY-MM-DDTHH:MM:SSZ`. The `email` gives the Zod verdicts, its issues as the admin inputs' `Email` gives them. On the surface, the outputs of `invite_create` and `invite_list` write `username` as `UsernameCanonical`'s `minLength`, `maxLength` and lowercase `pattern` beside `{type: 'null'}`, where it was `{}`; a timestamp node gains `format: 'date-time'` and the `iso_datetime` `pattern`, the nullable `claimed_at` an `anyOf` with `{type: 'null'}`; and `email` gains `maxLength: 254`, its byte `check` the `info` diagnostic of each output where the `Username` transform's was. Regenerate a committed surface snapshot. Generated `action_collections.ts` types the outputs of `invite_create` and `invite_list` with `Infer<…>`; regenerate with `gro gen`. To migrate: parse these schemas with fuz_schema's `parse` / `parse_or_throw` or `parse_any`, and extend one by spreading its `def` into a fuz_schema `object`. ([bf78dae](https://github.com/fuzdev/fuz_app/commit/bf78dae))

## 0.161.0

### Minor Changes

- break: the admin domain's inputs are `@fuzdev/fuz_schema` schemas, not Zod: every input of `all_admin_action_specs` (`auth/admin_action_specs.ts`), and the outputs that hold no row schema, those of `admin_session_revoke_all`, `admin_token_revoke_all`, `invite_delete`, `account_delete`, `account_purge`, `account_undelete`, `app_settings_get` and `app_settings_update`. `AppSettingsJson` and `AppSettingsWithUsernameJson` (`auth/app_settings_schema.ts`) are fuz_schema schemas too, and `UpdateAppSettingsInput`, which nothing used, is gone: `app_settings_update` takes `AppSettingsUpdateInput` (`auth/admin_action_specs.ts`). The outputs of `admin_account_list`, `admin_session_list`, `audit_log_list`, `audit_log_role_grant_history`, `invite_create` and `invite_list` stay Zod. New `@nodocs` fuz_schema twins, beside the Zod schemas that stay: `Username` and `Email` in `primitive_schemas_fuz.ts`, and `AuditEventTypeName` and `AuditOutcome` in the new `auth/audit_log_schema_fuz.ts`; `primitive_schemas.ts` exports `USERNAME_REGEX` for them, beside the `EMAIL_REGEX`, `EMAIL_LENGTH_MESSAGE` and `is_email_within_length_max` they share, `auth/audit_log_schema.ts` exports `AUDIT_EVENT_TYPE_NAME_LENGTH_MESSAGE` and `AUDIT_EVENT_TYPE_NAME_PATTERN_MESSAGE`, and `auth/admin_action_specs.ts` exports `INVITE_TARGET_REQUIRED_MESSAGE`. Every object refuses unknown keys as the `z.strictObject`s did, and the types, read by `Infer`, keep their names and shapes. Every input and output gets the Zod schema's verdict and output: the defaulted inputs read an omitted input as a fresh `{}`, `offset` and `since_seq` are held to `Number.MAX_SAFE_INTEGER` as Zod's `.int()` held them, each declared `invalid_reason` is read as before, `username` is lowercased, and `invite_create` given neither `email` nor `username` fails with a `check` issue at `email`, the Zod refine's path and message. The one verdict that moves is an output's: the revoke-all outputs' `count` is a non-negative integer, `pipe(number, integer, min_value(0))`, where Zod took any number, so a `count` that is a fraction or negative fails DEV output validation; the handlers of both spines answer the number of rows deleted. Its surface node writes `{"type": "integer", "minimum": 0}` where it wrote `{"type": "number"}`. `EMAIL_REGEX` is tightened to the Rust spine's `is_valid_email` rule, for the Zod `Email` too, and stays linear in its input, `/^[^\s\u0085@]+@[^\s\u0085@.]+\.[^\s\u0085@]*[^\s\u0085@.]$/`: a domain that starts or ends with a `.` is refused even with another `.` inside it (`a@.b.c`, `a@b.c.`), where the TS spine accepted one and the Rust spine refused it; a run of dots inside the domain is still accepted (`a@b..c`). So signup refuses those addresses with `invalid_request_body` and `invite_create` with `invalid_params`, both 400, and a stored account, invite or audit row holding one fails DEV output validation of the responses that carry it. The surface writes the same JSON for every admin input, its keys in another order (`description` and `invalid_reason` after the type's keywords), but for `invite_create`'s `email`, which gains `maxLength: 254`, the bound the fuz_schema `Email` checks in code units ahead of its byte `check`; that `check` has no JSON Schema form, an `info` diagnostic on `invite_create`'s input on each endpoint. Every `Email` node, on inputs and outputs alike, writes the tightened `pattern`. So a committed surface snapshot written through `gro gen` changes on those lines; regenerate it. Under DEV an invalid input's `-32602` issues keep their `kind`, `path`, `expected` and `received`, each `message` now fuz_schema's text, a custom Zod message kept behind the issue's path (`email: at least one of email or username is required`, `email: Email must be at most 254 bytes`, `event_type: must be at most 64 characters`), apart from where one issue stands for Zod's two or more: a `username` outside its bounds and off the grammar, or an `event_type` too long and off it, gets the length issue alone; an `email` past 254 code units gets one `max_length` issue, where Zod gave its byte `check`, and one within 254 code units but past 254 bytes and off the grammar gets the grammar issue, where Zod gave the byte `check`; a `username` or an `event_type` that is no string but has a `length` (an array) gets the type issue alone, where Zod adds a length issue; a `limit` past `Number.MAX_SAFE_INTEGER` gets the `max_value` issue of its bound alone; and an `invite_create` input with neither target and a field failure that doesn't abort (an unknown key, a malformed `acting`) gets the field's issue alone, where Zod added the `check` issue after it. Production answers carry no issues, and the reasons are unchanged. Generated `action_collections.ts` types the admin inputs and those outputs with `Infer<…>`; regenerate with `gro gen`. To migrate: code calling `.parse` / `.safeParse` / `.shape` / `.extend` on these schemas uses fuz_schema's `parse`, `parse_or_throw` and `def` (`@fuzdev/fuz_schema/schema.ts`), `get_schema_entries` (`@fuzdev/fuz_schema/introspect.ts`) for the piped and defaulted inputs, or `parse_any` (`schema_issues.ts`) for either library; extend `AppSettingsJson` by spreading its `def` into a fuz_schema `object`. ([8b65616](https://github.com/fuzdev/fuz_app/commit/8b65616))
- break: the name grammar and its length cap are defined once, in the new `auth/name_schema.ts`: `NAME_REGEX` (`/^[a-z]+(?:_[a-z]+)*$/`, runs of lowercase letters joined by single underscores) and `NAME_LENGTH_MAX` (64), with `is_valid_name`, `create_name_schema(label)` (the Zod schema, `bounded_string` at the cap then the regex, each with the domain's message) and the message builders `format_name_length_message` and `format_name_pattern_message`, so each domain keeps its own label (`Role names must …`, `Scope-kind names must …`). The per-domain constants are gone, with no alias: `ROLE_NAME_PATTERN` and `ROLE_NAME_LENGTH_MAX` (`auth/role_schema.ts`), `SCOPE_KIND_NAME_REGEX` and `SCOPE_KIND_LENGTH_MAX` (`auth/scope_kind_schema.ts`), `GRANT_PATH_NAME_REGEX` (`auth/grant_path_schema.ts`), `CREDENTIAL_TYPE_NAME_REGEX` (`auth/credential_type_schema.ts`) and `TOKEN_SURFACE_NAME_REGEX` (`auth/token_scope.ts`); import `NAME_REGEX` and `NAME_LENGTH_MAX` from `auth/name_schema.ts` in their place. `RoleName` and `ScopeKindName`, both the Zod schemas and the `@fuzdev/fuz_schema` twins, give every input the verdict, output, messages and JSON Schema they gave. Names that had no cap gain the 64: a `GrantPathName` or `CredentialTypeName` past it is refused with `Grant-path names must be at most 64 characters` (or `Credential-type names …`), so `create_grant_path_schema` and `create_credential_type_schema` throw on a registered name past it (`Invalid grant-path name "…": Grant-path names must be at most 64 characters`); a route spec declaring `auth.required_scope: 'surface:<name>'` with a name past it throws at registration, as does a direct `require_token_scope` call, `is_route_scope_capability` refusing it, the error's text now naming the cap (`… joined by single underscores, at most 64 characters …`); and `AuditEventTypeName` keeps its own grammar, `AUDIT_EVENT_TYPE_NAME_REGEX`, under the shared cap, so `create_audit_log_config` throws on an `extra_events` key past it (`extra_events key "…" has invalid format: must be at most 64 characters`) and `audit_log_list` refuses an `event_type` filter past it, `invalid_params` with no `data.reason`, where it was a filter that matched nothing; under DEV the issue's message is `must be at most 64 characters`, and the filter's description names the cap. A name both past the cap and off the grammar gets the length issue first, so the registry throws for it name the cap where they named the grammar, and under DEV an `audit_log_list` `event_type` like it lists the length issue before the grammar one. Every surface node of an `AuditEventTypeName` writes `maxLength: 64`, the `event_type` input of `audit_log_list` and the `event_type` of the audit events it and the audit stream carry, so a committed surface snapshot written through `gro gen` changes on those lines; regenerate it. A stored audit row whose `event_type` is past the cap fails the client's output validation of the responses that carry it, as one off the grammar already did; every builtin event type is well within it. The Rust spine holds the same cap and grammar (`NAME_LENGTH_MAX`, `is_valid_name`, `is_valid_audit_event_type_name`). To migrate: import the shared constants from `auth/name_schema.ts`, and rename a grant path, credential type, route surface or audit event type longer than 64 characters. ([eaf7854](https://github.com/fuzdev/fuz_app/commit/eaf7854))

### Patch Changes

- fix: the Zod `Email` (`primitive_schemas.ts`) no longer takes time quadratic in the length of its input, a denial of service open to anyone through `POST /signup`'s `email`: an address of 80 KB took seconds to refuse, and one at the default 1 MiB body limit minutes. Its regex, now exported as `EMAIL_REGEX`, is spelled `/^[^\s\u0085@]+@[^\s\u0085@][^\s\u0085@.]*\.[^\s\u0085@]+$/`, linear in the input and with the verdict of the old spelling on every string, so the JSON Schema `pattern` of every `Email` node is that source, and a committed surface snapshot written through `gro gen` changes on those lines; regenerate it. The byte bound now runs before the regex and aborts, so an address past `EMAIL_LENGTH_MAX` (254) bytes is never read by it: verdicts and production answers are unchanged, and under DEV an address past the bound and off the grammar gets the length issue alone, where it got the grammar issue and then the length one. `primitive_schemas.ts` also exports the bound's check and message, `is_email_within_length_max` and `EMAIL_LENGTH_MESSAGE` (`Email must be at most 254 bytes`). ([cf23208](https://github.com/fuzdev/fuz_app/commit/cf23208))

## 0.160.0

### Minor Changes

- break: the role_grant_offer domain's schemas are `@fuzdev/fuz_schema` schemas, not Zod: the eight actions' inputs and outputs (`auth/role_grant_offer_action_specs.ts`), `RoleGrantOfferJson` (`auth/role_grant_offer_schema.ts`), and the notification params (`auth/role_grant_offer_notifications.ts`, whose specs' `output` is fuz_schema's `s.void`). Every object refuses unknown keys as the `z.strictObject`s did; `role` is the fuz_schema `RoleName` twin, `scope_kind` the new fuz_schema `ScopeKindName` twin (`auth/scope_kind_schema_fuz.ts`, `@nodocs` while the Zod one stays, built from constants `auth/scope_kind_schema.ts` now exports, `SCOPE_KIND_NAME_LENGTH_MESSAGE` and `SCOPE_KIND_NAME_PATTERN_MESSAGE`), `acting` the fuz_schema `ActingActor`; the types, read by `Infer`, keep their names and shapes. Every input gets the Zod schema's verdict and output, the list and history inputs reading an omitted input as a fresh `{}` and history's `offset` held to `Number.MAX_SAFE_INTEGER` as Zod's `.int()` held it, and their surface entries are unchanged as JSON but for an `info` diagnostic on the create and assign inputs, whose `check` pairing `scope_kind` with `scope_id` has no JSON Schema form. Two verdicts change: `RoleGrantOfferJson`'s `scope_kind` is a `ScopeKindName` or `null` (it was any string), so an output or notification carrying an offer row whose `scope_kind` is off the grammar fails under DEV output validation, and its JSON Schema gains the grammar's `maxLength` and `pattern`; and the revoke notification's params gain a required `scope_kind`, the revoked grant's, beside `scope_id` (both `null` for a global grant), which the TS spine sends and a sender that omits it fails. That notification's method is renamed from `role_grant_revoke` to `role_grant_revoked`, past tense like `role_grant_offer_received` / `_accepted` / `_declined` / `_retracted`: it shared its method with the admin RPC action `role_grant_revoke`, which a WS action set can't register twice. The constant, spec, builder and params are renamed with it (`ROLE_GRANT_REVOKED_NOTIFICATION_METHOD`, `role_grant_revoked_notification_spec`, `build_role_grant_revoked_notification`, `RoleGrantRevokedParams`); the action, its audit event type `role_grant_revoke`, and its error reasons keep their names. A client that matched the notification on the old method string matches `role_grant_revoked` instead, and the Rust spine sends the new method in step. Under DEV an invalid input's `-32602` issues keep their `kind`, `path`, `expected` and `received`, each `message` now fuz_schema's text, apart from where one issue stands for Zod's two or more: a half-scoped create or assign input with a field failure gets the fields' issues alone, where Zod added the pairing `check` issue after them; a `role` or `scope_kind` both too long and off the grammar gets the one length issue; and a history `limit` past `Number.MAX_SAFE_INTEGER` gets the `max_value` issue of its bound alone, where Zod's `.int()` put its safe-range `max_value` issue before it. Production answers carry no issues, and the reasons are unchanged. The WS endpoint of an RPC list holding the role_grant_offer actions (`to_ws_actions`) now lists the role_grant_offer notifications after them, as handler-less `remote_notification` methods from the new `role_grant_offer_notification_actions`, `role_grant_revoked` among them; an inbound frame for one is still answered `method_not_found`, and a committed surface snapshot changes by those entries, so regenerate it. Under DEV, `create_role_grant_offer_actions` checks each notification's params against its spec's `input` before sending it (`create_validated_notification_sender`), logging a mismatch and sending it either way; production sends unchecked. `describe_role_grant_offer_notification_ws_tests` takes `scoped_role` and `scope_kind` for a scoped-revoke case, and its revoke frames are held to the new key. Generated `action_collections.ts` types these actions with `Infer<…>`; regenerate with `gro gen`. To migrate: code calling `.parse` / `.safeParse` / `.shape` / `.extend` on these schemas uses fuz_schema's `parse`, `parse_or_throw` and `def` (`@fuzdev/fuz_schema/schema.ts`), `get_schema_entries` (`@fuzdev/fuz_schema/introspect.ts`) for the piped and defaulted inputs, or `parse_any` (`schema_issues.ts`) for either library; a Rust or other sender of the revoke notification sends method `role_grant_revoked` and adds `scope_kind`. ([5f5f65d](https://github.com/fuzdev/fuz_app/commit/5f5f65d))

## 0.159.0

### Minor Changes

- break: the `{acting}` route queries are `@fuzdev/fuz_schema` schemas, not Zod: the `query` of `GET /health`, `GET /tables` and `DELETE /tables/:name/rows/:id` (`create_db_route_specs`), of the bare-hash `GET /api/facts/:hash` (`create_serve_fact_route_spec`) and of `GET /api/surface` (`create_surface_route_spec`), and `AuditStreamQuery` (`auth/audit_log_route_schema.ts`, `GET /audit/stream`), are `object({acting: ActingActor})` over the fuz_schema `ActingActor` twin, refusing unknown keys as the `z.strictObject`s did, `acting` a UUID in either case in and lowercase out; `AuditStreamQuery`'s type, read by `Infer`, keeps its name and shape, and the acting check still finds every one, so authorization is unchanged. Only the `query` slot moved: these routes' `input`, `output` and `errors` stay Zod, as does the query of `GET /tables/:name`, whose paging params are a Zod preprocess. Their surface entries are unchanged as JSON (fuz_schema writes the `acting` node's `description` last, where Zod wrote it first; a committed surface snapshot written through `gro gen` changes by that move, so regenerate it), as are their production `400 invalid_query_params` bodies; under DEV a bad query's `issues` keep their `kind`, `path`, `expected` and `received`, each `message` now fuz_schema's text (`acting: expected uuid, received string`) in place of Zod's; a handler's `get_route_query(c)` on these routes is Hono's null-prototype query record itself when no entry changed it (a plain copy when `acting` was lowercased), where Zod always returned a plain copy. To migrate: code calling `.parse` / `.safeParse` / `.shape` / `.extend` on `AuditStreamQuery` (or these specs' `.query` as Zod) uses fuz_schema's `parse` and `def` (`@fuzdev/fuz_schema/schema.ts`; a spread of `AuditStreamQuery.def` into `object` in place of `.extend`), or `parse_any` (`schema_issues.ts`) for either library. ([1cb17c4](https://github.com/fuzdev/fuz_app/commit/1cb17c4))
- break: `self_service_role_set`'s schemas (`auth/self_service_role_action_specs.ts`) are `@fuzdev/fuz_schema` schemas, not Zod: `SelfServiceRoleSetInput` and `SelfServiceRoleSetOutput` are `object`s, refusing unknown keys as the `z.strictObject`s did, the input's `role` the new fuz*schema `RoleName` twin (`auth/role_schema_fuz.ts`, `@nodocs` while the Zod `RoleName` stays) and its `acting` the fuz_schema `ActingActor` twin, a UUID in either case in and lowercase out; their types, read by `Infer`, keep their names and shapes, and the acting check still finds the input's `acting`, so authorization is unchanged. The twin `RoleName` gives every input the Zod one's verdict and output and writes its JSON Schema; both are built from constants `auth/role_schema.ts` now exports, `ROLE_NAME_PATTERN`, `ROLE_NAME_LENGTH_MESSAGE` and `ROLE_NAME_PATTERN_MESSAGE`. Every other `role` input stays the Zod `RoleName`. The action's surface entry is unchanged as JSON (fuz_schema writes the `acting` node's `description` last, where Zod wrote it first; a committed surface snapshot written through `gro gen` changes by that move, so regenerate it; but for `role`'s `pattern`, and the grammar issue's `expected`, see `role-name-no-underscore-runs`), as are its action manifest entry and its production error bodies; under DEV an invalid input's `-32602` issues keep their `kind`, `path`, `expected` and `received`, each `message` now fuz_schema's text: `role`'s custom messages follow the path (`role: Role names must be lowercase letters and underscores (a-z*), no leading, trailing or consecutive underscores`) where Zod gave them bare, the rest fuz_schema's own (`enabled: expected boolean, received string`) in place of Zod's, and a `role`both longer than`ROLE_NAME_LENGTH_MAX`and off the grammar gets the one length issue where Zod gave a grammar issue after it; a frontend`ActionEvent` that refuses an invalid input before sending it says so in fuz_schema's issue lines (`failed to parse input: role: Role names must …`) in place of Zod's `prettifyError`text. Generated`action_collections.ts`types this action's input and output with`Infer<…>`; regenerate with `gro gen`(until then those entries read`unknown`, not a type error). To migrate: code calling `.parse`/`.safeParse`/`.shape`/`.extend`on these schemas (or the spec's`.input`/`.output`as Zod) uses fuz_schema's`parse`and`def` (`@fuzdev/fuz_schema/schema.ts`), or `parse_any` (`schema_issues.ts`) for either library. ([71296aa](https://github.com/fuzdev/fuz_app/commit/71296aa))
- break: the name grammars beside `RoleName` no longer admit a run of underscores, so every name is one grammar: `GRANT_PATH_NAME_REGEX` (`auth/grant_path_schema.ts`), `CREDENTIAL_TYPE_NAME_REGEX` (`auth/credential_type_schema.ts`), `SCOPE_KIND_NAME_REGEX` (`auth/scope_kind_schema.ts`) and `TOKEN_SURFACE_NAME_REGEX` (`auth/token_scope.ts`) are `/^[a-z]+(?:_[a-z]+)*$/`, `ROLE_NAME_PATTERN`'s grammar, runs of lowercase letters joined by single underscores, where `/^[a-z][a-z_]*[a-z]$|^[a-z]$/` refused only a leading or trailing underscore, so `a__b` passed; `ScopeKindName`'s length cap is unchanged, and `a_b_c` still passes. `GrantPathName`, `CredentialTypeName` and `ScopeKindName` say so in their message: `Grant-path names must be lowercase letters and underscores (a-z_), no leading, trailing or consecutive underscores`, and the same for credential-type and scope-kind names. A registered name with a run now throws at construction (`create_grant_path_schema({a__b: {}})` throws `Invalid grant-path name "a__b": Grant-path names must …`, as do `create_credential_type_schema` and `create_scope_kind_schema`), and a route spec declaring `auth.required_scope: 'surface:a__b'` throws at registration (as does a direct `require_token_scope('surface:a__b')` call), `is_route_scope_capability` refusing it, with the error's text naming the grammar: `where a surface name is runs of lowercase letters joined by single underscores`. These grammars are checked here only where a name is declared, never on a request, so no surface node, action input or stored row moves, and a committed surface snapshot needs no regenerating for this; the `scope_kind` the grant inputs take is now a `ScopeKindName`, see `scope-kind-input-grammar`. The Rust spine's `SurfaceCapability` holds the same grammar for a `surface:` name. To migrate: rename a grant path, credential type, scope kind or route surface whose name has a run of underscores; a `scope_kind` already stored on a grant or an offer is read as before. ([45cfe1f](https://github.com/fuzdev/fuz_app/commit/45cfe1f))
- break: a role name no longer admits a run of underscores: `ROLE_NAME_PATTERN` (`auth/role_schema.ts`) is `/^[a-z]+(?:_[a-z]+)*$/`, runs of lowercase letters joined by single underscores, where `/^[a-z][a-z_]*[a-z]$|^[a-z]$/` refused only a leading or trailing underscore, so `a__b` passed; the length cap is unchanged, and `a_b_c` still passes. Both `RoleName`s read it, the Zod one and the fuz*schema twin (`auth/role_schema_fuz.ts`), and `ROLE_NAME_PATTERN_MESSAGE` names the rule: `Role names must be lowercase letters and underscores (a-z*), no leading, trailing or consecutive underscores`. An app role named with a run now throws at assembly (`create*role_schema([{name: 'a__b'}])`throws`Invalid role name "a\_\_b": Role names must …`), as does a `self_service_role_actions` `eligible_roles`entry with one, and a`role` input with one (`role_grant_assign`, `role_grant_offer_create`, `self_service_role_set`) is refused at validation, `invalid_params`with no`data.reason`, where it reached the grant path; under DEV its issue's `expected`is`/^[a-z]+(?:*[a-z]+)_$/`. Every surface node of a `RoleName`writes`pattern`as`^[a-z]+(?:\_[a-z]+)_$`, the role inputs and outputs of the `role*grant_offer*_`verbs,`role*grant_assign`and`self_service_role_set`, and `admin_account_list`'s `grantable_roles`, and the params of the role-grant notifications where an app passes them as `event_specs`, so a committed surface snapshot written through `gro gen`changes on those lines; regenerate it. The Rust spine's`is_valid_role_name` holds the same grammar. The other name grammars (`GrantPathName`, `CredentialTypeName`, `ScopeKindName`, a token's `surface:`name) hold the same grammar, see`name-grammars-no-underscore-runs`. To migrate: rename a role whose name has a run of underscores, with its grants and offers: a stored offer still holding such a name fails the client's output validation of the `role_grant_offer*_` responses that carry it, and of the role-grant notifications. ([755bfca](https://github.com/fuzdev/fuz_app/commit/755bfca))
- break: the `scope_kind` that `role_grant_assign` and `role_grant_offer_create` take is a `ScopeKindName` (`auth/scope_kind_schema.ts`), runs of lowercase letters joined by single underscores, at most `SCOPE_KIND_LENGTH_MAX` (64) characters, where it was any string of at most 64 characters; a `scope_kind` off that grammar (`GLOBAL`, `Classroom`, `a__b`, `_a`, `a1`, the empty string) is refused at validation, `invalid_params` with no `data.reason`, and writes no row or audit row; under DEV one past the cap has the message `Scope-kind names must be at most 64 characters`, and one off the pattern has `expected` `/^[a-z]+(?:_[a-z]+)*$/`. This fixes a 500: the partial unique indexes on `role_grant` and `role_grant_offer` key a global row as `COALESCE(scope_kind, 'GLOBAL')` and `COALESCE(scope_id, '00000000-0000-0000-0000-000000000000')`, so `role_grant_assign` with `scope_kind: 'GLOBAL'` and the all-zeros `scope_id` on an actor already holding the role globally hit the index, found no row with that `scope_kind` and answered `internal_error`, and on one not holding it wrote a row with that key, after which a global assign of the role to that actor answered `internal_error` too; and `role_grant_offer_create` with the same pair matched the sender's pending global offer of the role to that account and rewrote its `to_actor_id`, `message` and `expires_at`, answering with that global offer. The surface node of the `scope_kind` input on both verbs writes `pattern` as `^[a-z]+(?:_[a-z]+)*$`, and its description names the grammar, so a committed surface snapshot written through `gro gen` changes on those lines; regenerate it. The Rust spine's `is_valid_scope_kind_name` holds the same grammar on the same inputs. Outputs are unchanged: a `scope_kind` already stored off the grammar is read and returned as before. To migrate: send a `scope_kind` your app declares through `create_scope_kind_schema`, which already holds the grammar. ([313f8b0](https://github.com/fuzdev/fuz_app/commit/313f8b0))

## 0.158.0

### Minor Changes

- break: `actor_lookup` and `actor_search`'s schemas (`auth/actor_lookup_action_specs.ts`, `auth/actor_search_action_specs.ts`) are `@fuzdev/fuz_schema` schemas, not Zod: `ActorLookupEntryJson`, `ActorLookupInput`, `ActorLookupOutput`, `ActorSearchInput` and `ActorSearchOutput` are `object`s, refusing unknown keys as the `z.strictObject`s did, their ids the fuz_schema `Uuid` twin (either case in, lowercase out), `query` 1 to `ACTOR_SEARCH_QUERY_LENGTH_MAX` UTF-16 code units and still `'personal'`, `limit` an integer from 1 to `ACTOR_SEARCH_LIMIT_MAX`; their types, read by `Infer`, keep their names and shapes. `primitive_schemas_fuz.ts` gains `bounded_string`, the twin of the Zod `bounded_string` (`@nodocs` while both exist). Both actions' surface entries are unchanged as JSON (fuz_schema writes a JSON Schema node's keywords in its own order, `type` first and `description` last), as are their action manifest entries, success bodies and production error bodies; under DEV an invalid input's `-32602` issues keep their `kind`, `path`, `expected` and `received`, each `message` now fuz_schema's text (`ids.0: expected uuid, received string`) in place of Zod's, and a `limit` past `Number.MAX_SAFE_INTEGER` gets the one `<= 50` issue where Zod gave a safe-integer one too, and a non-string `query` gets the one `string` issue where Zod gave a length one beside it when the value had an out-of-range `length` (`[]`, `{length: 0}`). Generated `action_collections.ts` types these actions' inputs and outputs with `Infer<…>`; regenerate with `gro gen` (until then those entries read `unknown`, not a type error). To migrate: code calling `.parse` / `.safeParse` / `.shape` / `.extend` on these schemas (or the specs' `.input` / `.output` as Zod) uses fuz_schema's `parse` and `def` (`@fuzdev/fuz_schema/schema.ts`), or `parse_any` (`schema_issues.ts`) for either library. ([31a1fa6](https://github.com/fuzdev/fuz_app/commit/31a1fa6))
- break: `apply_route_specs` and `compile_action_registry` (so `create_rpc_endpoint` and `register_action_ws`) throw at registration on a schema slot holding neither a Zod nor a `@fuzdev/fuz_schema` schema — a route's `params`, `query`, `input`, `output` or an `errors` entry, an action's `input` or `output` — naming the spec and the slot (`Route "POST /api/things": output is neither a Zod schema nor a @fuzdev/fuz_schema schema`); `schema_to_surface` throws the same refusal naming its `source`, so in `create_app_server` a slot surface generation reads first fails boot that way. Before, such a value in an `input` or a `query` mostly threw a `TypeError` naming nothing, and the rest mounted, failing at request time or never; `create_app_server` refused most at boot as a JSON Schema it could not write, but booted a route whose `null` `params` left its params unvalidated — that now throws at registration and at boot. An absent `params`, `query` or `errors` entry stays allowed, and an `errors` entry left `undefined`, a route's or a middleware's, now reads as absent: it leaves the derived or middleware schema for its status in place (`strip_undefined_error_schemas`), where before it erased that schema from the merge and surface generation refused it. `merge_error_schemas` returns `Record<number, ValidationSchema> | null` and `DerivedErrorSchemas` is `Record<number, z.ZodType>`, neither holding `undefined`. The check is the new `assert_validation_schema` (`schema_issues.ts`). To migrate: put a schema in the slot the throw names — `z.null()` or fuz_schema `literal(null)` for a route with no body. ([10c6db5](https://github.com/fuzdev/fuz_app/commit/10c6db5))

## 0.157.0

### Minor Changes

- break: `RouteSpec`'s schema fields take a Zod or a `@fuzdev/fuz_schema` schema: `input` and `output` are typed `ValidationSchema` where they were `z.ZodType`, `params` and `query` `z.ZodObject | AnySchema` where they were `z.ZodObject`, and `RouteErrorSchemas` (so `RouteSpec.errors` and `MiddlewareSpec.errors`) maps a status to a `ValidationSchema`. Every one is validated through `parse_any`, its refusal answered with the same `WireIssue`s as before, so a route written in Zod answers byte for byte as it did. `apply_route_specs` throws, naming the route, on a fuz_schema `params` or `query` that is no object schema. `get_route_input`, `get_route_params` and `get_route_query` infer by `ValidationOutput`, so a fuz_schema schema types the value. `derive_error_schemas` returns the new Zod-only `DerivedErrorSchemas`. The non-strict-input surface warning for a fuz_schema `strip_object` or `loose_object` input names fuz_schema's `object`; the Zod text is unchanged. In the testing helpers, `get_route_error_schema` returns a `ValidationSchema`, `assert_error_schema_valid` throws an `Error` carrying the issues where it threw a `ZodError`, and `extract_declared_error_codes` reads a fuz_schema `literal` or `one_of` `error` field. To migrate: where code reads a route spec's schema as Zod — `spec.input.safeParse(x)`, `spec.errors[404].parse(x)`, `spec.params.shape`, a `z.ZodType` parameter fed `spec.output` — use `parse_any(spec.input, x)` (`schema_issues.ts`), or narrow first with `is_zod_schema` / `assert_zod_schema`; catch an `Error`, not a `ZodError`, from `assert_error_schema_valid`. ([ee1acfd](https://github.com/fuzdev/fuz_app/commit/ee1acfd))

### Patch Changes

- fix: the Zod `Uuid` (and so `UuidWithDefault` and `ActingActor`) takes the max UUID in any case, lowercased, as RFC 9562 §4, the fuz_schema twin in `primitive_schemas_fuz.ts`, and the Rust spine's `is_valid_uuid` read it, where `z.uuid()` took it in lowercase only: an upper- or mixed-case `FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF` in a `Uuid` input, params or query field, `?acting=` included, now passes validation (answering, say, not-found or `actor_not_on_account` instead of `invalid_params` / `invalid_query_params`), as on the Rust spine. Every other string gets the verdict and output it got. Issues and JSON Schema keep `format: 'uuid'`; the JSON Schema `pattern` of every `Uuid` field (in `AppSurface` and anything rendered from it) is now fuz_schema's `uuid` pattern string, so a committed surface snapshot regenerates with only that string changed. ([63e760d](https://github.com/fuzdev/fuz_app/commit/63e760d))

## 0.156.0

### Minor Changes

- break: the action spec types (`actions/action_spec.ts`) are plain TS interfaces — `ActionSpec`, `RequestResponseActionSpec`, `RemoteNotificationActionSpec`, `LocalCallActionSpec`, and the `ActionSpecUnion` union — not Zod schemas, so there is no `ActionSpec.parse` / `.safeParse` / `.extend`, no `.default()` filling a field, and `ActionSideEffects` is gone (`side_effects` is a `boolean`). A spec's `input` and `output` are typed `ValidationSchema`, a Zod or a `@fuzdev/fuz_schema` schema, where they were `z.ZodType`; a notification's `output` is `z.ZodVoid` or fuz_schema's `s.void`. Specs written with `satisfies` keep compiling: every field the interfaces require was already required on the inferred types. `ActionKind`, `ActionInitiator` and `ActionEventPhase` stay Zod enums, now built from the new const lists `ACTION_KINDS`, `ACTION_INITIATORS` and `ACTION_EVENT_PHASES`, which `is_action_spec` reads. `ValidationOutput` (`schema_issues.ts`) tests for a fuz_schema schema first, and the new `ValidationInput` gives a schema's input type the same way; `HandlerForSpec` (so `rpc_action`) types a handler's input and output by `ValidationOutput`, so a fuz_schema spec's handler is typed by its schemas where it was `unknown`, and the testing `rpc_call_for_spec` types `params` and `result` by `ValidationOutput`. The spec types are no longer runtime exports, so import them with `import type`. To migrate: build a spec as a literal with `satisfies RequestResponseActionSpec` (or the kind's interface) instead of parsing it, spelling `kind`, `auth` and `async`; replace `ActionSideEffects` with `boolean`; and where code reads a spec's schema as Zod — `spec.input.safeParse(x)`, `spec.output.parse(x)`, a `z.ZodType` parameter fed `spec.input` or `spec.output` — use `parse_any(spec.input, x)` (`schema_issues.ts`, `{ok, value}` or `{ok: false, issues}`), or narrow first with `is_zod_schema` / `assert_zod_schema`. ([8083a5e](https://github.com/fuzdev/fuz_app/commit/8083a5e))
- break: validation issues take one shape on every refusal, whichever schema library refused: `WireIssue` (`schema_issues.ts`), `{kind, path, expected, received, message}`, `@fuzdev/fuz_schema`'s `SchemaIssue` as JSON — the DEV-only REST `issues` of the three schema-failure `ValidationError`s, the DEV-only RPC `data.issues` of `invalid_params` (the dispatcher's and the cell hooks' `validate_data` / `validate_policy`) and of a refused request envelope, and an `ActionEvent`'s `validation_errors`. They were each library's own issue objects. New: `WireIssue` and `to_wire_issues(issues, input)`, which takes either library's issues and the value that was parsed. A fuz_schema issue keeps its fields, its `message` the `format_issue` text (the path included). A Zod issue maps to the kind fuz_schema reports for the same check, with Zod's own message: `invalid_type` to the type's kind (`int` to `integer`, `null` / `undefined` / `void` / `nan` to a `literal`, `nonoptional` to `missing_key`, a type fuz_schema has no kind for to a `check` expecting its name; a missing key is the type expected with `received: 'undefined'`, as fuz_schema reports it), `too_small` / `too_big` to `min_length` / `max_length` for a string, array, set or file and `min_value` / `max_value` otherwise, `invalid_format` to `uuid`, `iso_datetime`, `regex` or else a `check` expecting the format's name, `unrecognized_keys` to one `unknown_key` per key with the key appended to the path, `invalid_union` to a `variant` (with a discriminator) or a `union` expecting each option as fuz_schema names it, `invalid_value` to a `literal` or `one_of`, and `custom`, `not_multiple_of`, `invalid_key` and `invalid_element` to a `check`; `received` is read from the input at the issue's path. `ValidationError.issues` and the fact routes' 400 schema are `Array<WireIssue>`, refusing an issue in either library's own shape. A Zod issue with a `bigint` bound, which `JSON.stringify` refused, now serializes. Production bodies are unchanged, and a server in production does no mapping: the issues it sends are built only under DEV. `dev_only` takes a thunk, `dev_only(() => value)`, called only under DEV. To migrate: read an issue's `kind` for Zod's `code`, and its `message` for the text; `expected` is now fuz_schema's text (`int` is `integer`); expect one `unknown_key` issue per unrecognized key, each with the key on its `path`; the Zod issue's other fields are gone — `keys`, `minimum` / `maximum` / `origin` / `inclusive`, `format` / `pattern`, `values`, `divisor`, a union's `errors`, and the nested `issues` of a key or element; validate DEV error bodies against `WireIssue` (loose, so a field a newer server adds passes); regenerate surface snapshots that embed `ValidationError`'s JSON Schema. ([7d3a705](https://github.com/fuzdev/fuz_app/commit/7d3a705))
- break: the testing generators and helpers read a `@fuzdev/fuz_schema` schema as well as a Zod one, and throw rather than yield no body or no cases: `generate_valid_body`, `generate_valid_object`, `generate_valid_object_with_field`, `generate_valid_value`, `generate_valid_string_param`, `resolve_valid_path`, `generate_input_test_cases`, `generate_params_test_cases`, `generate_query_test_cases`, `generate_rpc_params_test_cases` and `expected_invalid_reason` take a `ValidationSchema` (`generate_valid_body` and the adversarial cases through `zod_unwrap_to_object` crashed on a fuz_schema input, and a fuz_schema `regex` string field now generates a value it accepts); `assert_jsonrpc_success_response`, `rpc_call_for_spec`, `rpc_call_typed`, `expect_output`, `assert_response_matches_spec` and the conformance table validate through `parse_any`, `rpc_call_typed` and `expect_output` keeping their `<T>` and taking a fuz_schema `Schema<T>`. New in `testing/schema_generators.ts`: `to_object_schema_view` and `ObjectSchemaView`, `to_body_input`, and `GeneratedObject`; `zod.ts`'s `ZodFieldInfo` is renamed `SchemaFieldInfo`, the field info the generators read for either library. Breaking: `generate_valid_body` throws for an input that is neither an object, a void nor a null schema, where it returned `undefined`, and `generate_input_test_cases` throws for one, where it returned no cases (a void or null input gives `undefined` and no cases); `generate_valid_object`'s `result` is a `parse_any` result (`ok`, `value`, `issues`), not a Zod `safeParse` result; `format_zod_issues` is removed, the generators' errors rendering their issues with `format_issues`; every helper above throws on a schema of neither library. To migrate: rename `ZodFieldInfo` to `SchemaFieldInfo` (still from `zod.ts`); read `result.ok` and `result.issues` for `result.success` and `result.error.issues`; format issues with `format_issues` from `schema_issues.ts`; give an action or route whose input is no object schema an object input (a top-level union becomes an object with a `variant` or union field), or keep it out of the generated suites. ([33f8a9e](https://github.com/fuzdev/fuz_app/commit/33f8a9e))
- break: `account_token_revoke`'s `TokenRevokeInput` and `TokenRevokeOutput` (`auth/account_action_specs.ts`) are `@fuzdev/fuz_schema` schemas, not Zod: `object({token_id})` with `token_id` as `meta(pipe(string, regex(API_TOKEN_ID_REGEX)), {description})`, and `object({ok: literal(true), revoked: boolean})`, both refusing unknown keys as the `z.strictObject`s did, their types read by `Infer`. The action's surface entry (input and output JSON Schema) is unchanged byte for byte, as are its action manifest entry, its success body and its production error body; under DEV an invalid `token_id`'s `-32602` issue keeps its `kind`, `path`, `expected` and `received`, its `message` now fuz_schema's text (`token_id: expected /…/, received string`) in place of Zod's. `ApiTokenId` stays Zod. Generated `action_collections.ts` types this action's input and output with `Infer<…>` and imports `Infer` from `@fuzdev/fuz_schema/schema.ts`; regenerate with `gro gen`. To migrate: code calling `TokenRevokeInput.parse` / `.safeParse` / `.shape` (or the spec's `.input` / `.output` as Zod) uses fuz_schema's `parse` / `get_schema_entries` (`@fuzdev/fuz_schema/introspect.ts`), or `parse_any` (`schema_issues.ts`) for either library. ([d9cd749](https://github.com/fuzdev/fuz_app/commit/d9cd749))
- break: the `Uuid` type (`primitive_schemas.ts`) is now `@fuzdev/fuz_schema`'s `Branded<string, 'Uuid'>`, the output of new fuz_schema twins of `Uuid`, `UuidWithDefault` and `ActingActor` in `primitive_schemas_fuz.ts` (same names, for inputs written in fuz_schema), so a value parsed by either library goes where the other's is taken; the Zod `Uuid` keeps its runtime behavior and JSON Schema, and its output was Zod's `z.$brand<'Uuid'>`. The twin `Uuid` is `brand(pipe(string, uuid, to_lower_case), 'Uuid')` and differs from the Zod one on the max UUID alone, which it takes in any case and lowercases, where `z.uuid()` takes it in lowercase only. `input_schema_declares_acting` and the `actor !== 'none'` registration check accept a fuz_schema input declaring the twin `ActingActor`, found by reference as the Zod one is, so an actor-axis action can take a fuz_schema input. `parse_acting`, the `acting` selector read of both dispatchers, the status route and the WS upgrade, reads by the twin's grammar: an uppercase max UUID is now a selector, naming no actor, where it read as malformed (as omitted, for an action and the WS upgrade). An actor-axis action and the WS upgrade answer `actor_not_on_account` (on a single-actor account they resolved the sole actor before: the action then refused the input, the upgrade succeeded); the status route still answers account-only. A declared gap remains: a Zod `Uuid` input field and a route's `?acting=` query schema refuse the uppercase max (`-32602`, 400 `invalid_query_params`) where the Rust spine accepts it, until they move to the twins. The `@fuzdev/fuz_schema` peer floor moves to `^0.5.4`. To migrate: install `@fuzdev/fuz_schema` 0.5.4 or later; replace any use of Zod's brand on a `Uuid` (`z.$brand<'Uuid'>`, `z.BRAND`) with `Branded<string, 'Uuid'>` from `@fuzdev/fuz_schema/schema.ts` or the `Uuid` type itself; `as Uuid` casts keep working. ([14d43a8](https://github.com/fuzdev/fuz_app/commit/14d43a8))
- break: `RouteAuth`'s cross-axis invariants — roles imply `actor: 'required'`, no `actor` without an `account`, and no `roles` or `credential_types` on unrestricted auth (`account: 'none', actor: 'none'`) — are now checked at registration, by the new `assert_route_auth_invariants` (`http/auth_shape.ts`), on every route spec `apply_route_specs` mounts and every action spec `compile_action_registry` compiles (`create_rpc_endpoint`, `register_action_ws`, and so `create_app_server`'s `rpc_endpoints` and `ws_endpoints`). They lived only on the `RouteAuth` schema's `.superRefine`, which no registration path runs, so a spec breaking one mounted and ran: a role gate checked without a resolved actor, a credential gate on a route open to anyone. Such a spec now throws at assembly, naming the spec and every invariant it breaks. The `.superRefine` runs the same check. To migrate: fix any spec the throw names — give a role-gated spec `actor: 'required'` (and its input `acting?: ActingActor`), give an actor-axis spec an `account`, and drop `roles` / `credential_types` from unrestricted auth or gate it on an account. ([54aa0ca](https://github.com/fuzdev/fuz_app/commit/54aa0ca))
- break: the `zod` peer floor moves from `^4` to `^4.6`. Zod 4.3 accepts an ISO datetime without seconds (`HH:MMZ`) that 4.6 refuses, so `Datetime` and every schema built on `z.iso.datetime()` read differently by the installed zod; the floor makes the grammar one across consumers. To migrate: upgrade `zod` to `^4.6` alongside fuz_app. ([6714503](https://github.com/fuzdev/fuz_app/commit/6714503))

### Patch Changes

- fix: action codegen reads a `@fuzdev/fuz_schema` spec: `generate_action_inputs_outputs` types a fuz_schema input or output as its output, `Infer<typeof …>`, beside `z.infer<typeof …>` for a Zod one, and adds `import type {Infer} from '@fuzdev/fuz_schema/schema.ts';` only when a fuz_schema schema is present and `import {z} from 'zod';` only when a Zod one is; the `FrontendActionsApi` signature detects a void or null input of either library by shape (`is_void_schema`, `is_null_schema`, where a fuz_schema `s.void` threw), and `action_input_is_optional` parses through `parse_any`; a schema of neither library throws naming the method. An all-Zod spec list generates the same text as before. A `z.void()` or `z.null()` under a wrapper (`z.void().optional()`) is no longer read as no input. ([4d3a4db](https://github.com/fuzdev/fuz_app/commit/4d3a4db))
- fix: the runtime readers of a spec's schema take a `@fuzdev/fuz_schema` schema as well as a Zod one, and throw naming the schema for a value of neither library: `schema_has_sensitive_field` (the frontend HTTP transport's GET-or-POST choice, which threw `layer.meta is not a function` for any fuz_schema input) reads a fuz_schema input with `find_schema_meta` and `structural`, so a read whose fuz_schema input carries a `'secret'` or `'personal'` value at any depth is sent as a `POST`; `is_empty_input_handler_guarded` reads a fuz_schema input's own `meta`, and `SchemaMeta` gains `empty_input_handler_guarded`; `create_broadcast_api` validates through `parse_any`; `EventSpec.params` is a `ValidationSchema`, validated through `parse_any` by `create_validated_broadcaster` and the SSE round-trip helpers. `parse_any` throws on a schema of neither library, where it threw a `TypeError`. New in `schema_issues.ts`: `is_zod_schema` and `assert_zod_schema`. ([d3c671a](https://github.com/fuzdev/fuz_app/commit/d3c671a))
- feat: a `@fuzdev/fuz_schema` void schema (`s.void`, any `literal(undefined)`, `meta` copies included) reads as void on the server dispatch, registry, surface and manifest paths, as `z.void()` does: `is_void_schema` (`http/schema_helpers.ts`) detects it by shape, as `is_null_schema` detects `literal(null)`, so an action whose input is one answers absent, `{}` and GET `?params=null` params as the no-arg call (`to_input_params`, on the server dispatch and the `ActionDispatcher` receive path), its surface input is `null`, `compile_action_registry` refuses one as an output (and a fuz_schema `literal(null)` as an input), and `action_manifest_entry` records it as `'void'`. `to_input_params` and `action_manifest_entry` take either library's schema, and `input_schema_declares_acting` answers `false` for a fuz_schema schema instead of throwing, so `compile_action_registry` / `apply_route_specs` no longer throw a `TypeError` on a fuz_schema input such as `s.void`. `z.undefined()` stays non-void. ([60ad045](https://github.com/fuzdev/fuz_app/commit/60ad045))

## 0.155.1

### Patch Changes

- fix: peer `@fuzdev/fuz_schema` `^0.5.3`, the first release with `json_schema.ts`, which `http/schema_helpers.ts` and the testing generators import ([0a0c2ea](https://github.com/fuzdev/fuz_app/commit/0a0c2ea))

## 0.155.0

### Minor Changes

- break: peer `@fuzdev/fuz_schema` `^0.5.2`, and `DaemonInfo.started` (`testing/daemon_info.ts`) is `pipe(string, iso_datetime)`: an RFC 3339 date and time in UTC with a four-digit year, seconds, a fraction of up to 9 digits or none, and `Z` — what `new Date().toISOString()` writes for any current date. `read_daemon_info` now answers null, with its `Invalid daemon.json` warning, for a file whose `started` is any other string — an offset, a date alone, an impossible date. To migrate: install `@fuzdev/fuz_schema` 0.5.2, and write `started` with `new Date().toISOString()` when calling `write_daemon_info` directly. ([41a415f](https://github.com/fuzdev/fuz_app/commit/41a415f))
- deps: upgrade fuz_schema 0.5.3 ([4b7ec30](https://github.com/fuzdev/fuz_app/commit/4b7ec30))
- break: `perform_action` and `ActionEvent` read validation issues from either schema library, so an input or output parsed with a `@fuzdev/fuz_schema` schema gets the same answers as a Zod one there. `ActionSpec` still types its schemas as Zod: surface generation, the broadcast API, the RPC test helpers, and the testing generators call Zod-only APIs. `resolve_issues_invalid_reason(input_schema, issues, input)` and `to_invalid_params_error(input, issues, params)` take the value that was parsed as a new third argument, and take a fuz_schema schema and its `SchemaIssue`s beside Zod's; `resolve_invalid_reason` takes a fuz_schema schema too, reading `invalid_reason` from fuz_schema's `meta` (`schema_meta.ts` adds the key to its `SchemaMeta`). For a fuz_schema input the `data.reason` rule is Zod's: the first issue's field's declared reason, none when an issue is on the input itself (a non-object, or an unknown key on the input object, an `unknown_key` issue with a one-key path), and for a strict `object` input none whenever the input has a key the schema doesn't name, even when fuz_schema's hundred-issue cap left that key out of the issues, as the Rust spine refuses unknown keys before reading fields. `safe_parse_dropping_unknown_keys` (`http/schema_helpers.ts`) takes a fuz_schema schema too and returns `{ok: true, value}` or `{ok: false, issues}` in place of Zod's `safeParse` result; it strips unknown keys until a parse succeeds or reports anything else. After the first parse that reports unknown keys, one schema-guided pass deletes every key a strict fuz_schema `object` doesn't name anywhere the schema reaches (entries, array items, record values, the `variant` option), so a payload of many unknown keys costs two parses, not one per hundred keys; a key under a fuz_schema `union` is never stripped (the union fails as one issue of its own), and a later pipe stage is stripped only as reported. It stops after `UNKNOWN_KEY_PASSES_MAX` (4) passes for either library, returning the last failure. A Zod parse reports every unknown key at once, so a Zod payload is stripped in one pass, a pass per narrowing pipe stage. A `ZodError` or a fuz_schema `SchemaError` thrown from the cell hooks `validate_data` and `validate_policy` becomes `invalid_params`. New: `schema_issues.ts` — `parse_any`, `issue_is_on_input`, `unknown_key_targets`, `format_issues`, `is_schema_validation_error`, and the types `ValidationSchema`, `AnyIssue`, `ParseAnyResult`. Nothing on the wire changes for Zod specs. To migrate: pass the parsed value as the third argument to `resolve_issues_invalid_reason` and `to_invalid_params_error`, and read `safe_parse_dropping_unknown_keys`'s result as `result.ok` / `result.value` / `result.issues` for `result.success` / `result.data` / `result.error.issues`. ([16b5b31](https://github.com/fuzdev/fuz_app/commit/16b5b31))
- break: `schema_to_surface` (`http/schema_helpers.ts`) no longer turns a JSON Schema conversion failure into `null`, which read as "takes no input" and dropped the schema from every suite reading the surface — the login, signup and bootstrap inputs, the account-status output, and every input or output holding a `Username` or `UsernameProvided` were `null` there, so `describe_data_exposure_tests` skipped those route outputs (and it never checked RPC or WS method outputs at all). It now takes a Zod or a `@fuzdev/fuz_schema` schema (`z.toJSONSchema` or fuz_schema's `to_json_schema`, by `is_schema`) and `{io?, source?, on_unrepresentable?}`: `generate_app_surface` writes inputs, params and query on the input side (what the server accepts, so a transform's bounds and pattern show) and outputs, error bodies and event params on the output side. A part JSON Schema can't say (an output-side transform, a `z.custom()`, a fuz_schema `check`) is left out or written as `{}` and recorded as an `info` diagnostic (category `schema`, `source` naming the route or method and side; not logged at startup). A schema with nothing describable (a `z.custom()`, a `z.date()` or a transform at the root, `z.unknown().transform(f)` included; `z.unknown()` and `z.any()` stay `{}`) or one an emitter refuses outright throws naming its source, so a server declaring one fails at assembly. `z.void()` stays `null`, as does a fuz_schema `literal(null)` beside `z.null()`. `is_null_schema` and `is_strict_object_schema` read fuz_schema schemas too (`literal(null)`, `object`, and an `object` refined in a `pipe` with no `transform` stage); `to_field_json_schema` and `detect_format` (`testing/schema_generators.ts`) take a fuz_schema field, and render either library with `unrepresentable: 'any'` (a `check` or `z.date()` is left out or `{}`, the bounds around it kept), so `to_field_json_schema` no longer returns `null`; a nullable bare type's `type: [type, 'null']` resolves to its one type. New export `extract_404_error_code` (`testing/adversarial_404.ts`), which reads either library with `unrepresentable: 'any'`, so a 404 schema with a transform beside `error` no longer drops its route from `describe_adversarial_404`. `events_to_surface` takes an optional diagnostics array. `describe_data_exposure_tests`' sensitive-field check (`password_hash`, `token_hash`) now covers every route, RPC method and WS method output and the params the server pushes over WS (a `remote_notification`'s payload, and the request of a `request_response` the backend initiates), each read on both sides — a field inside a transformed subtree shows only on the input side — and honors `skip_routes` (an RPC or WS method keyed `'/path method_name'`, pushed params `'/path method_name params'`); the admin-only-field check stays on route outputs. `assert_output_schemas_no_sensitive_fields` and `assert_non_admin_schemas_no_admin_fields` take the `AppSurfaceSpec` and an optional `skip_routes` instead of the `AppSurface`. A route, method or WS endpoint reads as admin-gated only when every role it admits is `admin` or `keeper` (an any-of `['admin', 'editor']` is not; `['keeper']` is), or it takes the daemon token. `collect_json_schema_property_names` also walks `prefixItems`, `patternProperties`, `$defs`/`definitions` values (a lazy or `.meta({id})` schema behind a `$ref`), `contains`, and `not`/`if`/`then`/`else`. To migrate: regenerate surface snapshots (inputs that were `null` are now described, and `diagnostics` gains the `info` rows), give any schema that now throws a JSON Schema form, or declare it `z.unknown()`, pass `surface_source` to the two data-exposure asserts, and add to `skip_routes` any output whose transform deliberately drops a blocklisted field. ([ac47958](https://github.com/fuzdev/fuz_app/commit/ac47958))

## 0.154.0

### Minor Changes

- break: the env API moves from Zod to `@fuzdev/fuz_schema`, whose peer range is now `^0.5.1`. `BaseServerEnv` is a fuz_schema strict `object` (type `Infer<typeof BaseServerEnv>`), and `load_env`, `env_schema_to_surface` and the `env_schema` option of `create_app_server`, `generate_app_surface` and `create_test_app_surface_spec` take a fuz_schema object schema, throwing a `TypeError` for one that isn't. `load_env` leaves an unset var out of the object it parses: the returned env has no key for an unset var without a default (`'X' in env` is false, `Object.keys` skips it), and a field that takes `undefined` only as a value (`unknown`, `literal(undefined)`, a union with `undefined`) now fails when its var is unset. `EnvValidationError` is constructed as `(raw, issues)`, its `zod_error` replaced by `issues` (fuz_schema `SchemaIssue`s), and `format_issues()` writes fuz_schema's `format_issue` text. The numeric vars (`PORT`, `FUZ_DB_CHECKOUT_TIMEOUT_MS`, `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS`) now read as the Rust spine reads them: trimmed of Unicode `White_Space`, then decimal digits after at most one `+`, so `5e3`, `0x1F90`, `1.5` and a blank value are refused. New: `env_integer({min?, max?})` and `EnvStringbool` (`env/env_schemas.ts`), the twins of the Rust spine's integer and `parse_stringbool` readers, and `find_schema_sensitivity` (`sensitivity.ts`), the strongest `sensitivity` on any schema a field reaches, a key `sensitivity.ts` declares on fuz_schema's `SchemaMeta`. To migrate: replace `BaseServerEnv.extend({...})` with `object({...BaseServerEnv.def, ...})`; write app env fields in fuz_schema with `meta(schema, {description, sensitivity})`, `env_integer` for `z.coerce.number().int()`, `EnvStringbool` for `z.stringbool()`, and `optional(...)` for a var that may be unset; test an unset var with `env.X === undefined`; read `error.issues` for `error.zod_error.issues`; and spell numeric env vars in decimal digits. ([d3ecd9a](https://github.com/fuzdev/fuz_app/commit/d3ecd9a))

## 0.153.0

### Minor Changes

- break: `AuditEmitter.emit` writes a success row inside the request's transaction when one is open (`ctx.db.in_transaction` — an action with `side_effects`, a route with `transaction: true`), so a change and the row reporting it commit or roll back together, as the Rust spine's `emit_in_tx` does; failure rows, and success rows with no transaction open (`/login`, `/password`, signup, bootstrap), stay fail-open pool writes that survive a rollback. `emit` and `emit_role_grant_target` now return `Promise<void>` and reject when the in-transaction INSERT fails, failing the handler; `AuditEmitterContext` gains `db`, `Db` gains `in_transaction`, `DbRouteDeps.audit` is `{emit_pool}`, and `emit_pool` writes are tracked by `drain_inflight`. To migrate: `await` every `emit` / `emit_role_grant_target` call (pass a context carrying the request `db` — `RouteContext` and `ActionContext` already do), make hand-built emitter stubs return a promise, and from a post-commit thunk call `emit_pool` instead of `emit` ([61a359c](https://github.com/fuzdev/fuz_app/commit/61a359c))

  fix: the pg driver's `db.transaction` throws when Postgres answers its `COMMIT` with `ROLLBACK` (a statement in it failed and the error was swallowed — an un-awaited `emit`, say), instead of returning as though the transaction committed; a handler that catches a failed statement's error and answers normally must run the statement under a savepoint and roll back to it, as the `db_routes` row delete now does for its 404 and 409 refusals

- feat: a conformance case can send its RPC params as raw JSON text (`ConformanceCaseRequest.params_json`, exclusive with `params` and `acting`), and so can `rpc_call` / `rpc_call_raw` (`RpcCallArgs.params_json`) and the new `create_rpc_request_text` in `testing/rpc_helpers.ts`, for a spelling `JSON.stringify` loses — `5.0`, `1e1`, `-0` — on POST, GET, and the WebSocket leg ([34b6129](https://github.com/fuzdev/fuz_app/commit/34b6129))
- break: a pool checkout is bounded — `FUZ_DB_CHECKOUT_TIMEOUT_MS` (default 5000) on every request, `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS` (default 30000) on the audit emitter's pool writes — and a failed checkout answers 503 on every surface (`service_unavailable` -32007 `database unavailable` on JSON-RPC, flat `{"error":"service_unavailable"}` on REST, SSE, fact serving, and the credential walk) while a failed query keeps its 500, as the Rust spine answers; a throw in the RPC dispatcher's authorization phase now answers the JSON-RPC envelope rather than the REST catch's flat body; a dropped audit pool write is logged with the whole row, secret metadata masked. New: `DbCheckoutError` / `is_db_checkout_error` (`db/db_checkout_error.ts`), `create_pg_pool` and the `DEFAULT_DB_*` constants (`db/db_pg.ts`), `Db.with_checkout_timeout`, `create_db`'s `options.checkout_timeout_ms`, `create_app_backend`'s `db_checkout_timeout_ms` / `db_audit_checkout_timeout_ms`, the `BaseServerEnv` vars, `ERROR_SERVICE_UNAVAILABLE`, `DB_UNAVAILABLE_MESSAGE`, `to_dropped_audit_row`, `zod_maybe_get_field_schema`, the server's `onError` (`server/app_error_handler.ts`), `is_pg_database_url` and `CreateDbOptions` (`db/create_db.ts`), `DbCheckoutPool`, `CreatePgPoolOptions` and `DB_CHECKOUT_TIMEOUT_MAX_MS` (`db/db_pg.ts`), and the cross-backend configs' `db_checkout_timeout_ms` / `db_audit_checkout_timeout_ms` options. PGlite and pglet have no pool, so the bounds are inert there. To migrate: `create_pg_db` takes a pool from `create_pg_pool(pg, {connection_string, checkout_timeout_ms})` in place of a bare `new pg.Pool`, a server passes `env.FUZ_DB_CHECKOUT_TIMEOUT_MS` / `env.FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS` to `create_app_backend`, and a connect error is now a `DbCheckoutError` whose `cause` is the pg error — read its SQLSTATE with `pg_error_code` ([3737a55](https://github.com/fuzdev/fuz_app/commit/3737a55))
- break: remove the unused `BroadcastApi` type from `actions/broadcast_api.ts` and `get_daemon_token_path` from `testing/daemon_token_rotation.ts`; `DaemonTokenWriteDeps` no longer requires `env_get`. To migrate: type a loose broadcast API as `Record<string, (input: never) => Promise<void>>`, and compute the token path directly from `get_app_dir` (`testing/daemon_info.ts`), joining `run/daemon_token` onto its result — it returns `null` when `$HOME` is unset, so guard that case as the removed helper did ([41095ab](https://github.com/fuzdev/fuz_app/commit/41095ab))
- break: `role_grant_revoke` of a global grant and a `self_service_role_set` disable close the account's connections gated on the revoked role themselves, after the revocation commits (`queue_connection_close`, `{kind: 'role'}`), instead of only through the revocation guard reacting to the `role_grant_revoke` audit row — that row is written on the pool, fail-open, so a failed write left a demoted account's role-gated sockets and audit stream open; the guard now repeats the close, as for every other revocation, and an endpoint mounted with `register_action_ws` whose registry joined `deps.connection_closer` closes on a role revoke with no guard registered. `create_role_grant_offer_actions` and `create_self_service_role_actions` take `RevokingActionFactoryDeps`, so `connection_closer` is required. To migrate: pass `connection_closer` (`AppDeps` already carries it; hand-built deps on a backend with no live-connection surface pass `noop_connection_closer`) ([e3ecb91](https://github.com/fuzdev/fuz_app/commit/e3ecb91))
- break: the RPC dispatcher refuses a call whose object `params` hold an own `__proto__` key at any depth — `invalid_params` (400) with `data.reason` `params_proto_key` (new `ERROR_PARAMS_PROTO_KEY`), on every method and transport, after the authority gates and the rate limit and before the input schema — as the Rust spine now does, instead of a loose input such as cell `data` or `policy` dropping a top-level one and storing a nested one (`json_has_own_proto_key`, new export of `http/schema_helpers.ts`, is the walk). Stored JSON holding the key is a prototype-pollution sink for a client that copies it back by assignment. A cell row that already stores one keeps it, and a write echoing it back is now refused. To migrate: find such rows with `SELECT id FROM cell WHERE position('"__proto__"' IN data::text) > 0 OR position('"__proto__"' IN coalesce(policy::text, '')) > 0` ([c8ac5e7](https://github.com/fuzdev/fuz_app/commit/c8ac5e7))
- break: `SessionOptions` drops `context_key` and `create_request_context_middleware` drops its `session_context_key` option — the session token lives under the fixed `SESSION_TOKEN_KEY` (`'auth_session_id'`, new export of `hono_context.ts`), which `create_session_middleware` writes and the session leg reads, so a session config can no longer disable session auth or write the token onto another spine key (`create_auth_middleware_specs` always read the default). `create_session_middleware` takes a `SessionOptions<string>`. The test-harness preset counts only when `TEST_CONTEXT_PRESET_KEY` holds the new `TEST_CONTEXT_PRESET` symbol, read with the new `has_test_context_preset(c)`; `true`, a string, or any other value is unset. To migrate: delete `context_key` from hand-built session configs (`create_session_config` needs no change) and `session_context_key` from `create_request_context_middleware` calls; a harness that sets the preset sets `c.set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET)` (or `[TEST_CONTEXT_PRESET_KEY]: TEST_CONTEXT_PRESET` in a fake context's variables) instead of `true` ([657fc94](https://github.com/fuzdev/fuz_app/commit/657fc94))

### Patch Changes

- fix: `setup_bootstrap_token` (and so `reset_bootstrap_token`) writes the token as 32 random bytes in 64 lowercase hex characters plus one LF, the file `openssl rand -hex 32` writes, instead of 43 base64url characters — the same shape as `generate_cookie_key` and the Rust generators. The readers are unchanged, so existing base64url tokens stay valid ([bf3e7f6](https://github.com/fuzdev/fuz_app/commit/bf3e7f6))
- fix: `classify_jsonrpc_message` hands on the request as parsed — validated, not Zod's rebuilt copy, which dropped an own `__proto__` key from `params` — so a POST or WebSocket call with `params` `{"__proto__": …}` is refused by a `z.void()` or strict input (`invalid_params`), as the `GET` path and the Rust spine already refused it, instead of running as if `params` were `{}` ([908ff9c](https://github.com/fuzdev/fuz_app/commit/908ff9c))

## 0.152.0

### Minor Changes

- Update dependencies (BREAKING CHANGES) ([ef13c07](https://github.com/fuzdev/fuz_app/commit/ef13c07))

  Breaking dependency changes:

  - @fuzdev/fuz_util: 0.78.0 → 0.79.0 (minor)
  - @fuzdev/fuz_css: 0.71.1 → 0.72.0 (minor)

## 0.151.0

### Minor Changes

- break: trim `actions/` surface nothing imports — delete `to_action_spec_input_identifier` / `to_action_spec_output_identifier`, the codegen block generators `generate_action_method_enum_block` and `generate_backend_action_handlers_map`, and the action-event guards `is_remote_notification` / `is_local_call` / `is_receive_request` / `is_send_response` / `is_receive_response` / `is_notification_receive` / `is_execute` / `is_initial` / `is_parsed` / `is_handling` / `is_handled` / `is_failed` plus `validate_phase_for_kind` (`actions/action_event_helpers.ts`); make module-private `create_banner`, `to_action_spec_identifier`, `to_action_property_key`, `resolve_spec_qualifier`, `generate_actions_api_method_signature`, `action_method_enum_kinds_all`, `DEFAULT_COLLECTIONS_PATH` / `DEFAULT_SPECS_MODULE` / `DEFAULT_METATYPES_PATH` (`actions/action_codegen.ts`) and `perform_action_result_to_envelope` (`actions/perform_action.ts`). To migrate: compose gen files from `compose_gen_file` and the block generators (`generate_frontend_actions_api` for `FrontendActionsApi` signatures, `generate_action_inputs_outputs` for `ActionInputs` / `ActionOutputs`), compare `data.kind` / `data.phase` / `data.step` for the removed guards, and use `serialize_action_result` for the serialized wire body (`{body, status}`) ([7fc0a74](https://github.com/fuzdev/fuz_app/commit/7fc0a74))
- break: the cross-backend action manifest carries each method's input shape — `ActionManifestEntry` gains a required `input: 'void' | 'object'` (`'void'` for a `z.void()` input, read by `is_void_schema`), `action_manifest_entry` / `build_action_manifest` read `spec.input`, and `diff_action_manifests` reports an `input_differs` diff (`testing/cross_backend/action_manifest.ts`, `action_manifest_parity.ts`). To migrate: pass `input` to any hand-built `action_manifest_entry` spec and add `input` to hand-built `ActionManifestEntry` values; a Rust backend's `_testing_action_manifest` must emit `input` too (the Rust spine's `ActionSpec` declares it as `InputShape`) ([bcc7510](https://github.com/fuzdev/fuz_app/commit/bcc7510))
- break: the handler types and binder move from `actions/action_rpc.ts` to `actions/action_types.ts` — `ActionContext`, `ActionHandler`, `ActionAuthContext`, `AuthActionHandler`, `ActionActorContext`, `ActorActionHandler`, `RpcAction`, `HandlerForSpec`, and `rpc_action`; `action_rpc.ts` keeps `create_rpc_endpoint` and `CreateRpcEndpointOptions`. To migrate: import those names from `@fuzdev/fuz_app/actions/action_types.ts` ([ef70cf0](https://github.com/fuzdev/fuz_app/commit/ef70cf0))
- break: `AuditLogState.connected` is replaced by `stream_status` (`'off' | 'connecting' | 'open' | 'closed'`) — a stream whose reconnect the server refused reads `'closed'` instead of reconnecting forever, and `AdminAuditLog` offers a retry. `subscribe(filter?: AuditLogFilter)` applies the filter to live events and the gap fill (which runs only while the list was fetched with the same filter), gap rows merge by `seq`, a failed fill surfaces on the new `gap_fill` slot, and a full gap page sets `gap_truncated`; a fill keeps its range when the stream reopens, retries or is resubscribed while it is in flight or after it failed — the next fill starts from the oldest uncovered `seq`, not past the live rows that arrived meanwhile — an open during a newest-page `fetch` leaves its fill to that fetch's page, and a fill resolving after a later-page `fetch` under another filter no longer merges into it. New exports: `AuditLogFilter`, `AuditLogStreamStatus`, `audit_log_filter_matches`. To migrate: read `stream_status === 'open'` where you read `connected` ([4506a06](https://github.com/fuzdev/fuz_app/commit/4506a06))
- break: remove auth exports nothing imports — the scope-blind `has_role` (`auth/request_context.ts`), `query_role_grant_has_role`, `query_role_grant_list_for_actor`, `query_role_grant_revoke_role` + `RevokeRoleResult` (`auth/role_grant_queries.ts`), `query_role_grant_offer_find_pending` (`auth/role_grant_offer_queries.ts`), and `query_invite_find_unclaimed_by_email` / `query_invite_find_unclaimed_by_username` / `query_invite_list_all` (`auth/invite_queries.ts`); rename `auth_migration_ns` to `AUTH_MIGRATION_NS`, matching `CELL_MIGRATION_NS` / `FACT_MIGRATION_NS`; and make module-private `AUTH_MIGRATION_NAMESPACE`, the migration arrays `auth_migrations` / `CELL_MIGRATIONS` / `FACT_MIGRATIONS`, `CELL_MIGRATION_NAMESPACE` / `FACT_MIGRATION_NAMESPACE`, and the cell and fact DDL fragments (`CELL_SCHEMA`, `CELL_INDEXES`, `CELL_*_INDEXES`, `FACTS_SCHEMA`, `MEMOS_SCHEMA`, …), so DDL runs only through the frozen namespaces. To migrate: gate on `has_scoped_role(ctx, role, null)` for a global grant, read `query_role_grant_find_active_for_actor` / `query_invite_list_all_with_usernames`, revoke one grant with `query_revoke_role_grant`, splice `AUTH_MIGRATION_NS`, and read a namespace's name off its `*_NS.namespace` ([75b9f5f](https://github.com/fuzdev/fuz_app/commit/75b9f5f))
- feat: add `ui/backend_probe.svelte.ts` — `probe_backend({fetch_health?, timeout_ms?, signal?}?)`, which counts the backend live only when `/health` answers `2xx` with a body parsing as `{status: 'ok'}` (a static SPA fallback's `200` HTML is not live), and the `BackendProbe` state class (`new BackendProbe(options?)`, the same `BackendProbeOptions` but for `signal`; `probing`, `reachable`, `error`, `probe()`) for login gates; `HEALTH_PATH` and the `HealthResponse` schema are new exports of the browser-safe `http/health_schema.ts`, shared with `create_health_route_spec`; a probe through the default fetch times out (`BACKEND_PROBE_TIMEOUT_MS`, covering the reply and its body) and reads as down with an error naming the ms, while an injected `fetch_health` owns its signal — `timeout_ms` and `signal` go unused with it — so its timeout reads `timed out`; `signal` cancels the default fetch alongside its timeout, and a probe it aborted reports `BACKEND_PROBE_ABORTED`; a `2xx` whose body isn't JSON is `BACKEND_PROBE_NOT_HEALTH`, while a body cut off mid-read reports the error ([24b9b59](https://github.com/fuzdev/fuz_app/commit/24b9b59))
- break: `BaseServerEnv` declares only the vars the spine reads (`NODE_ENV`, `PORT`, `HOST`, `DATABASE_URL`, `SECRET_FUZ_COOKIE_KEYS`, `FUZ_ALLOWED_ORIGINS`, `FUZ_ALLOW_ORIGIN_WILDCARDS`, `FUZ_BOOTSTRAP_TOKEN_PATH`), matching the Rust spine; `PUBLIC_FUZ_API_URL`, `PUBLIC_FUZ_WEBSOCKET_URL`, `PUBLIC_FUZ_CONTACT_EMAIL`, `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `FUZ_FACTS_DIR`, and `FUZ_FACTS_X_ACCEL_REDIRECT_PREFIX` are gone (nothing read them — setting the X-Accel prefix never enabled redirect delivery). To migrate: an app that needs one declares it with `.extend()` and, for X-Accel, builds the `XAccelConfig` from it; regenerate any attack-surface snapshot whose `env` table lists the removed vars ([e5f5af5](https://github.com/fuzdev/fuz_app/commit/e5f5af5))
- break: `create_broadcast_api` takes the connection registry it broadcasts on — `{registry: BroadcastTarget, specs, log?, should_deliver?}`, `BroadcastTarget = Pick<ConnectionRegistry, 'broadcast' | 'broadcast_filtered'>` — instead of an `ActionDispatcher` peer. The WS connection registry (formerly `BackendWebsocketTransport`) is no longer a `Transport`: `send`, `transport_name`, and `is_ready` are removed and `broadcast(notification)` (returning the count reached) is public; `FilterableBroadcastTransport` and `is_filterable_broadcast_transport` are removed. To migrate: pass the WS endpoint's registry as `registry`, and use `broadcast` / `connection_count() > 0` where `send` / `is_ready` were used ([15ea3ee](https://github.com/fuzdev/fuz_app/commit/15ea3ee))
- feat: the cell verbs' shared gates and audit emit are exported from `auth/cell_action_helpers.ts` (`require_viewable_cell` / `require_editable_cell` / `require_manageable_cell`, `cell_not_found_error`, `emit_cell_audit`), twins of the Rust `fuz_cell_actions` helpers ([29753b3](https://github.com/fuzdev/fuz_app/commit/29753b3))
- break: `CellCreateAuthorizeInput` drops its always-`null` `scope_id`, so a `CellCreateAuthorize.authorize` reads `{kind, data, parent_id, parent_kind, root_id, root_policy}`. To migrate: stop reading `scope_id` in a create authorizer ([29753b3](https://github.com/fuzdev/fuz_app/commit/29753b3))
- feat: `CellCreateAuthorizeInput` carries `parent_kind`, the parent's `kind` column (`null` for a root, a typeless parent, and every row `cell_clone` writes), so a create authorizer checks which kinds may sit under which without a read of its own ([1da3a09](https://github.com/fuzdev/fuz_app/commit/1da3a09))
- break: `CellActionDeps.validate_data` takes the cell's `kind` and returns nothing — `(kind, data) => void`, called with the input's `kind` on `cell_create`, the existing cell's on `cell_update`, and the source's on each row `cell_clone` writes — and the handlers store the caller's `data` as sent instead of the validator's return value, admitting refs on it too. To migrate: dispatch on the `kind` argument instead of on `data`, and drop the `return` — a validator that returned a parsed or defaulted value had that value stored, and now the input is, so apply any normalization on the client ([1da3a09](https://github.com/fuzdev/fuz_app/commit/1da3a09))
- feat: `cell_grant_revoke` takes an optional `authorize_grant_revoke` (`CellGrantRevokeAuthorize`, `(auth, input, ctx)`, on `create_cell_grant_actions` and `create_all_cell_actions`, input `CellGrantRevokeAuthorizeInput` `{grant_id, cell_id, cell_created_by, role, scope_id, level}`) that admits a scope's steward to revoke a role-shaped grant bound to that scope — the role-shaped twin of self-revoke. It is asked only when the caller neither manages the cell nor holds the grant, and only for a grant with a `role` and a non-null `scope_id`; `true` revokes the grant at the level the hook saw (`query_cell_grant_delete` takes an optional `expected_level`), answering the 404 `cell_grant_not_found` mask when the level changed in between, and audits `cell_grant_revoke` with `steward: true` (new optional field on `CellGrantRevokeAuditMetadata`); `false` answers the same mask as no hook. Testing: the spine binaries mount `test_cell_grant_steward_revoke_authorize` (a scoped `participant` grant stewards its scope) beside the gated-create policy, and the new `describe_cell_grant_steward_cross_tests` suite (registered as `cell_grant_steward`) runs on a backend declaring `cell_relations` and `cell_gated_create` ([81f1f59](https://github.com/fuzdev/fuz_app/commit/81f1f59))
- break: the cell authorize hooks take the request `ctx` as their last argument, as `RoleGrantOfferCreateAuthorize` already does — `CellCreateAuthorize.authorize(auth, input, ctx)` and `CellGrantCreateAuthorize(auth, input, ctx)` — so a hook needing the database reads through `ctx.db`, the request transaction, instead of a handle of its own; hooks must only read. To migrate: a hook that closed over its own `db` reads through `ctx.db`; a hook calling another hook passes `ctx` on ([ee7b5c6](https://github.com/fuzdev/fuz_app/commit/ee7b5c6))
- break: `query_cell_list`'s `CellListParams` takes the caller as one `viewer: CellViewer` in place of `viewer_actor_id`, `viewer_is_admin`, `caller_actor_id`, `caller_role_grant_roles` and `caller_role_grant_scope_ids`, so visibility and grant admission can no longer be read for two different callers; `query_cell_grants_for_caller_in_cells(deps, cell_ids, viewer)` takes the same `CellViewer` in place of the actor and the two role-grant arrays; `CellViewerSqlParams` drops `grant_actor_id`. To migrate: build the viewer with `cell_viewer_from_auth(auth)` (or pass `CELL_VIEWER_ANONYMOUS` / `CELL_VIEWER_UNRESTRICTED`) ([84377e6](https://github.com/fuzdev/fuz_app/commit/84377e6))
- break: one JSON-RPC envelope classifier for both transports — `classify_jsonrpc_message(json)` (`http/jsonrpc_helpers.ts`, returning `ClassifiedJsonrpcMessage`: `request` / `notification` / `response` / `invalid`, the twin of the Rust spine's `classify`), which the WebSocket frame handler and the RPC endpoint's `POST` handler both switch on; `to_jsonrpc_envelope_id` is removed. To migrate: classify the parsed message and read `id` off an `invalid` classification ([53e930b](https://github.com/fuzdev/fuz_app/commit/53e930b))
- break: `ConnectionCloser` has one close method — `close_connections(target: ConnectionCloseTarget)` — and `close_all_connections()` for shutdown, as the Rust spine's `ConnectionCloser`; `close_sockets_for_session` / `_token` / `_account` / `_role` and `close_all_sockets` are removed (`ConnectionRegistry`, `create_sse_connection_closer`, `noop_connection_closer`, and `RealtimeCloser` alike), and the free `close_connections(closer, target)` is now the method. `ConnectionCloseTarget`'s session variant is `{kind: 'session', session_hash}` (was `session_token_hash`), and `ConnectionIdentity.token_hash` is `session_hash`. New: `to_connection_close_target(event)` (`actions/connection_closer.ts`, the audit row → target mapping the revocation guard uses, twin of the Rust `ConnectionCloseTarget::from_audit_event`) and `connection_identity_matches(identity, target)` (`actions/connection_registry.ts`, the per-connection match, twin of the Rust `ConnectionIdentity::matches`). Testing: `RecordedClose` is `ConnectionCloseTarget | {kind: 'all'}` — `create_recording_closer` records each target as given, so `{method: 'session', id}` is `{kind: 'session', session_hash}`, `{method: 'token', id}` is `{kind: 'token', api_token_id}`, `{method: 'account', id}` is `{kind: 'account', account_id}`, `{method: 'role', id, role}` is `{kind: 'role', account_id, role}`, and `{method: 'all', id: null}` is `{kind: 'all'}` — and `assert_close_call(call, expected)` takes the expected record. To migrate: a hand-written closer implements the two methods (switch on `target.kind`); `registry.close_sockets_for_account(id)` is `registry.close_connections({kind: 'account', account_id: id})`, `close_sockets_for_session(hash)` is `close_connections({kind: 'session', session_hash: hash})`, `close_sockets_for_token(id)` is `close_connections({kind: 'token', api_token_id: id})`, `close_sockets_for_role(id, role)` is `close_connections({kind: 'role', account_id: id, role})`, and `close_all_sockets()` is `close_all_connections()`; read `identity.session_hash` where you read `identity.token_hash`; the free `close_connections(closer, target)` is `closer.close_connections(target)`; `assert_close_call(call, 'session', hash)` is `assert_close_call(call, {kind: 'session', session_hash: hash})` ([185ecb6](https://github.com/fuzdev/fuz_app/commit/185ecb6))
- break: `ConnectionRegistry.register_pending` and `add_connection` take the connection's `ConnectionIdentity` — `(ws, identity, abort_controller?)`, as the Rust `ConnectionRegistry::register_pending(sender, identity, signal)` — instead of the positional `token_hash, account_id, api_token_id?, abort_controller?, required_roles?`. To migrate: `registry.add_connection(ws, hash, account_id, token_id, controller, roles)` is `registry.add_connection(ws, {session_hash: hash, account_id, api_token_id: token_id, required_roles: roles}, controller)`, with `null` for an absent hash or token id and `[]` for an ungated endpoint ([c186de4](https://github.com/fuzdev/fuz_app/commit/c186de4))
- break: remove `CREDENTIAL_TYPES` / `CredentialType` from `hono_context.ts`, a copy of the builtin set. To migrate: import `BUILTIN_CREDENTIAL_TYPES` / `BuiltinCredentialType` from `auth/credential_type_schema.ts` ([cc2a329](https://github.com/fuzdev/fuz_app/commit/cc2a329))
- feat: the spine backend configs take `audit_sse_keep_alive_ms` and `ws_receive_timeout_ms` (`ts_spine_*_backend_config`, `rust_spine_stub_backend_config`), passed through `timing_env` (`testing/cross_backend/default_backend_configs.ts`) as `AUDIT_SSE_KEEP_ALIVE_MS_ENV` / `WS_RECEIVE_TIMEOUT_MS_ENV` (`FUZ_AUDIT_SSE_KEEP_ALIVE_MS` / `FUZ_WS_RECEIVE_TIMEOUT_MS`, in `spine_surface_constants.ts`), which both spine test binaries read to shorten the audit stream's keep-alive interval and the WS receive timeout ([ecb4e74](https://github.com/fuzdev/fuz_app/commit/ecb4e74))
- break: `Datatable`'s `row_key` is a required accessor `(row: T) => PropertyKey` instead of an optional property name defaulting to `'id'`, and rows no longer fall back to index keys (a missing key throws in DEV) — `AdminAccounts` rows, which have no top-level `id`, now key by `row.account.id`, so per-row popovers and pending state stay with their account across a delete or refetch. To migrate: pass `row_key={(row) => row.id}` ([c23a4c1](https://github.com/fuzdev/fuz_app/commit/c23a4c1))
- break: `create_frontend_rpc_client` builds its HTTP transport over the `specs`, so reads go as `GET`s (a consumer on the default HTTP transport moves its reads from `POST` to `GET`), and gains `http_headers`, `max_get_url_length`, and a WebSocket lane, `ws: {client, queue?, max_message_bytes?}` — a `FrontendWebsocketTransport` over the caller's client that every `request_response` method routes to (HTTP the fallback; `ws.queue` sets the peer's default `queue`); it returns the client as `socket`. New `to_same_origin_ws_url(path)` (`actions/transports_ws.ts`) builds the client's URL; the factory never imports the socket module. Reads now carry their params in the URL, which proxies and server logs record. To migrate: tag a credential-like read input `.meta({sensitivity: 'secret'})` (`'personal'` for personal data) so it goes as a `POST`, by the `FrontendHttpTransport` rule ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: `dev/setup.ts`'s `generate_random_key` (an `openssl rand -base64` shell-out) is replaced by `generate_cookie_key`, which generates 32 random bytes in-process as hex — not base64url, whose `_` could form the `__` key separator inside one key. To migrate: call `generate_cookie_key()` (sync, no deps) where you called `generate_random_key(deps)` ([a7b3ac3](https://github.com/fuzdev/fuz_app/commit/a7b3ac3))
- break: trim http/server surface nothing reads — drop the unused `deps` option from `create_serve_cell_fact_route_spec` / `create_serve_fact_route_spec` (`CreateServeFactRouteSpecOptions`); delete the test-only `routes_by_auth_type`, `RouteAuthCategory`, `filter_authenticated_routes`, `filter_routes_for_role`, `filter_routes_by_prefix`, `filter_mutation_routes`, `filter_rate_limited_routes` (`http/surface_query.ts`) and `is_jsonrpc_message` (`http/jsonrpc_helpers.ts`); rename `ServerEnvOptions` / `ServerEnvOptionsError` to `ValidatedServerEnv` / `ServerEnvValidationError`, with `validate_server_env` returning fuz_util's `Result<ValidatedServerEnv, ServerEnvValidationError>` (`ServerEnvOptionsResult` is removed). To migrate: stop passing `deps` to the fact route factories, count auth buckets with `surface_auth_summary` or filter `surface.routes` inline, and rename the env types — `ServerEnvOptions` / `ServerEnvOptionsError` are `ValidatedServerEnv` / `ServerEnvValidationError` (without `ok`), and a `ServerEnvOptionsResult` annotation is `Result<ValidatedServerEnv, ServerEnvValidationError>` (the `ok` check is unchanged) ([14e3bd5](https://github.com/fuzdev/fuz_app/commit/14e3bd5))
- break: `FrontendHttpTransport` takes an options object — `new FrontendHttpTransport({url, headers?, lookup_action_spec, max_get_url_length?})` — and derives its request policy from each method's spec instead of a `has_side_effects` callback: a read (`side_effects: false`) goes as a `GET`, now without a `content-type`, and as a `POST` when its input carries a `'secret'` or `'personal'` value at any depth (new `schema_has_sensitive_field` in `schema_meta.ts`, walked once per spec) or its path and query exceed `max_get_url_length` (`DEFAULT_MAX_GET_URL_LENGTH`, 4096); a method the lookup doesn't know is a `POST`. To migrate: `new FrontendHttpTransport(url, headers, has_side_effects)` becomes `new FrontendHttpTransport({url, headers, lookup_action_spec})`, passing the lookup your dispatcher environment uses (`(method) => registry.spec_by_method.get(method)`); a transport that should send every call as a `POST` passes `() => undefined` ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: one revocation guard — `create_revocation_guard(closer, log)` (`actions/connection_closer.ts`, with `AuditEventHandler`) replaces `create_ws_auth_guard` (`actions/transports_ws_auth_guard.ts`, deleted) and `create_sse_auth_guard`; `create_app_server` registers it once on `deps.connection_closer` when it mounts a WS endpoint or the audit stream, so its closes reach every WS transport and the audit stream registry through the fan-out. `WsEndpointSpec.auth_guard` and `extra_audit_handlers` are removed. `realtime/sse_auth_guard.ts` is renamed `realtime/audit_log_sse.ts`, and `create_audit_log_sse`'s `on_audit_event` only broadcasts — revocations close its streams through the closer it joined. To migrate: import from `realtime/audit_log_sse.ts`, and `AuditEventHandler` from `actions/connection_closer.ts`; register extra audit handlers on `deps.audit.add_listener`; a hand wiring registers `create_revocation_guard` over a closer holding its transports (`create_sse_connection_closer(registry, role)` for a registry) ([b8dcce1](https://github.com/fuzdev/fuz_app/commit/b8dcce1))
- break: a wildcard `FUZ_ALLOWED_ORIGINS` entry (`:*`, a `*` host label) now boots only with `FUZ_ALLOW_ORIGIN_WILDCARDS=true` — `BaseServerEnv` declares it (exactly `true` or `false`), `validate_server_env` refuses a wildcard without it and reads it into `allow_origin_wildcards`, and `create_app_server` takes `allow_origin_wildcards`, throwing without it on a wildcard entry (in `allowed_origins` or a `ws_endpoints` spec's own list) with what each admits, and warning of each on every boot with it; `create_app_server` also throws on any `allowed_origins` matcher `parse_allowed_origins` did not build, flag or not; `parse_allowed_origins` also returns the parsed `patterns`, classified by the new `http/origin_wildcard.ts` (`origin_wildcard_kind`, `origin_wildcard_warning`, `admit_origin_wildcards`), the Rust spine's rule and text; the testing helper `create_loopback_app_server_options` (and so `create_test_app`) now allows exactly `http://localhost:5173` instead of any `http://localhost` prefix. To migrate: build `allowed_origins` with `parse_allowed_origins`, and list exact origins or set `FUZ_ALLOW_ORIGIN_WILDCARDS=true` and pass `allow_origin_wildcards` from `validate_server_env` to `create_app_server` ([94abc79](https://github.com/fuzdev/fuz_app/commit/94abc79))
- break: remove `TransitionFunction` and `PopoverTriggerParameters` (`ui/popover.svelte.ts`) — its `content` snippet was never read; `Popover.trigger` takes `PopoverParameters`. To migrate: pass `PopoverParameters` and drop `content` ([e90a6c2](https://github.com/fuzdev/fuz_app/commit/e90a6c2))
- break: the live-connection registries take the Rust spine's names — `BackendWebsocketTransport` is `ConnectionRegistry` (module `actions/transports_ws_backend.ts` is `actions/connection_registry.ts`, where `ConnectionIdentity`, `DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT`, and `DEFAULT_WS_OUTBOUND_QUEUE_BYTES` live), `BackendWebsocketTransportOptions` is `ConnectionRegistryOptions`, `SubscriberRegistry` is `SseRegistry` (module `realtime/subscriber_registry.ts` is `realtime/sse_registry.ts`, where `Subscriber`, `SubscribeOptions`, and `PendingSubscription` live), and `SubscriberRegistryOptions` is `SseRegistryOptions`. The registry's `get_connection_count()` is `connection_count()` and `get_pending_connection_count()` is `pending_connection_count()`. The `transport` option on `RegisterActionWsOptions` and `WsEndpointSpec`, the `transport` field of `RegisterActionWsResult`, and `create_ws_test_harness`'s `transport` option and `WsTestHarness.transport` field are `registry`. To migrate: update the import paths and class names, `new BackendWebsocketTransport(opts)` is `new ConnectionRegistry(opts)`, `register_action_ws({transport})` and `{path, transport}` in a `ws_endpoints` entry become `registry`, `const {transport} = register_action_ws(...)` becomes `const {registry} = register_action_ws(...)`, `create_ws_test_harness({transport})` and `harness.transport` become `registry`, and the two count methods lose their `get_` prefix ([15ea3ee](https://github.com/fuzdev/fuz_app/commit/15ea3ee))
- break: remove the `cli/` module — `cli/args.ts`, `cli/help.ts`, `cli/logger.ts`, `cli/util.ts`, `cli/config.ts` (`load_config`, `save_config`, `get_config_path`) and `cli/daemon.ts` (`stop_daemon`, `check_daemon_health`); the daemon-info pieces the testing servers use move to `testing/daemon_info.ts` (`DaemonInfo`, `get_app_dir`, `get_daemon_info_path`, `write_daemon_info`, `read_daemon_info`, `is_daemon_running`). To migrate: parse a CLI's args with fuz_util's `args_parse(argv_parse(argv), schema)` and import the daemon-info helpers from `testing/daemon_info.ts` ([bbb9177](https://github.com/fuzdev/fuz_app/commit/bbb9177))
- break: remove exports nothing imports — `query_cell_list_by_creator` (`db/cell_queries.ts`), `query_cell_field_get` (`db/cell_field_queries.ts`), `query_cell_item_get` (`db/cell_item_queries.ts`), `parse_action_event` (`actions/action_event.ts`), `get_audit_metadata` (`auth/audit_log_schema.ts`), `needs_account` (`http/auth_shape.ts`), and the testing helpers `create_expired_test_cookie` / `check_error_response_fields` (`testing/integration_helpers.ts`). To migrate: read `metadata` off the event directly where `get_audit_metadata` narrowed it, and test `auth.account !== 'none'` for `needs_account` ([baa812e](https://github.com/fuzdev/fuz_app/commit/baa812e))
- break: remove the REST action bridge — `create_action_route_spec`, `derive_http_method`, and `ActionRouteOptions` (`actions/action_bridge.ts`, which keeps `create_action_event_spec`); request/response actions are served by the RPC and WS endpoints. With it goes the `rpc:<method>` arm of a route's `auth.required_scope`: a route spec declaring one now throws at registration (`require_token_scope` accepts only `surface:<name>`), since a route never reaches the dispatcher's per-method gate. `parse_token_scope_capability`, `token_scope_admits_capability`, and `TokenScopeCapability` (`auth/token_scope.ts`) are replaced by `is_route_scope_capability`. To migrate: serve a bridged action through `rpc_endpoints` (or `ws_endpoints`), and gate a hand-written route on `surface:<name>` instead of `rpc:<method>` ([ef70cf0](https://github.com/fuzdev/fuz_app/commit/ef70cf0))
- break: `run_migrations` and `baseline` refuse a namespace bearing a reserved spine name (`fuz_auth`, `fuz_cell`, `fuz_facts`) unless it is the spine's own namespace object (`AUTH_MIGRATION_NS`, `CELL_MIGRATION_NS`, `FACT_MIGRATION_NS`), throwing a `namespace-reserved` `MigrationError` that names it before touching the database — so `create_app_backend` and every direct `run_migrations` caller refuse a copy or a consumer namespace named `fuz_cell` / `fuz_facts`. `reserved_migration_namespaces` moves from `auth/migrations.ts` to `db/migrate.ts` and lists all three names; `create_spine_migration_namespace` builds the spine's namespaces and `assert_migration_namespaces` runs the check alone. To migrate: import `reserved_migration_namespaces` from `@fuzdev/fuz_app/db/migrate.ts`, splice the exported spine namespace objects rather than copies, and branch on `err.kind === 'namespace-reserved'` rather than the old message ([18c2574](https://github.com/fuzdev/fuz_app/commit/18c2574))
- break: the auth middleware leaves the request's credential on the Hono context as one value, `ResolvedAuth`, under `RESOLVED_AUTH_KEY` (`'resolved_auth'`), read with `get_resolved_auth(c)`. `ResolvedAuth` is a union on `credential_type`, each arm carrying only its own fields: `session` (`account_id`, `session_hash`, `credential_deadline`), `api_token` (`account_id`, `api_token_id`, `scope`, `credential_deadline`), `daemon_token` (`account_id`, `credential_deadline: null`) — `token_hash` is now `session_hash`, and the arms are exported as `ResolvedSessionAuth` / `ResolvedApiTokenAuth` / `ResolvedDaemonTokenAuth`. New accessors in `auth/resolved_auth.ts`: `resolved_auth_scope(auth)` (an API token's scope, `full` for a session or daemon token, `null` for anonymous), `resolved_auth_session_hash(auth)`, `resolved_auth_api_token_id(auth)`. Removed, with their `ContextVariableMap` entries: `ACCOUNT_ID_KEY` (`auth_account_id`) → `get_resolved_auth(c)?.account_id`; `CREDENTIAL_TYPE_KEY` (`credential_type`) → `get_resolved_auth(c)?.credential_type`; `TOKEN_SCOPE_KEY` (`token_scope`) → `resolved_auth_scope(get_resolved_auth(c))`; `AUTH_SESSION_TOKEN_HASH_KEY` (`auth_session_token_hash`, from `auth/request_context.ts`) → `resolved_auth_session_hash(get_resolved_auth(c))`; `AUTH_API_TOKEN_ID_KEY` (`auth_api_token_id`) → `resolved_auth_api_token_id(get_resolved_auth(c))`; `CREDENTIAL_DEADLINE_KEY` (`credential_deadline`) → `get_resolved_auth(c)?.credential_deadline`. A harness that set those keys sets `RESOLVED_AUTH_KEY` instead — `create_test_resolved_auth` (new, `testing/resolved_auth.ts`) builds the arm. `create_auth_middleware_specs` now returns `[origin, daemon_token?, session, request_context, bearer_auth]`: the credential legs run daemon token → session cookie → bearer, as the Rust spine resolves, the first that authenticates winning and the later legs skipping — so a cookie or bearer sent beside a valid daemon token is never looked up, and the bearer's `last_used_at` / `last_used_ip` no longer move; an attack-surface snapshot that lists the stack's names in order changes with it. The first credential leg composed (the daemon token's, else the session's) clears `RESOLVED_AUTH_KEY` on entry, so a layer mounted before the stack can't pre-set an identity the legs would skip past. `create_request_context_middleware(deps, options?)` takes `{session_context_key?, starts_chain?, log?}` (new `RequestContextMiddlewareOptions`; `log` debug-logs a chain start that clears a credential set before it, as the daemon-token leg does) in place of a positional `session_context_key`; `starts_chain` (default `true`) is the clear, and the stack passes `false` behind the daemon leg. `PerformActionInput` takes `auth: ResolvedAuth | null` in place of `account_id`, `credential_type`, and `token_scope` (`ActionContext` keeps `credential_type`). Testing: `create_fake_hono_context`'s `auth_session_id` and `api_token_id` and `WsConnectIdentity.api_token_id` take a string or nothing (not `null`); `create_fake_hono_context` ignores `auth_session_id` for a non-session credential (no session hash is set and none is left for the handler), and an `api_token` identity's `api_token_id` — on both helpers — defaults to a fresh uuid rather than `null`, so a harness that registers or closes connections by token id sees one; `create_bearer_auth_test_app`'s echo returns `{ok, resolved_auth, request_context_set}` ([5086781](https://github.com/fuzdev/fuz_app/commit/5086781))
- break: `role_grant_offer_create` is session-only (`credential_types: ['session']`, beside `role_grant_offer_accept`) — an API or daemon token is refused with 403 `ERROR_CREDENTIAL_TYPE_REQUIRED` before the handler, writing no offer and no audit row — since a leaked bearer could offer a role to an account its holder controls, whose own-session accept left a grant outliving the token, and under an `authorize` callback that delegates offering every scoped holder's token was a role-minting credential. To migrate: drive offers from a browser session; a script conferring roles uses `role_grant_assign` (admin-gated, narrowable with a token scoped to it) instead ([c5b10d4](https://github.com/fuzdev/fuz_app/commit/c5b10d4))
- break: `role_grant_offer_decline` and `role_grant_offer_retract` answer the terminal offer, `{offer}`, as `role_grant_offer_accept` answers its own, instead of `{ok: true}` — `RoleGrantOfferOkOutput` is replaced by `RoleGrantOfferDeclineOutput` and `RoleGrantOfferRetractOutput`, and the `decline` / `retract` methods of `RoleGrantOffersRpc` and `AdminAccountsRpc.retract_offer` return them. `RoleGrantOffersState.accept` / `decline` / `retract` are `KeyedAsyncSlot<string>`s keyed by offer id, `submit_decline` / `submit_retract` stamp the returned offer into the cache so `history` shows it without waiting on the WS notification, a pending copy of an offer never replaces a terminal one, and `RoleGrantOfferInbox` shows each row's pending state and error on that row. To migrate: read the terminal offer off `{offer}` where a `decline` / `retract` (or `retract_offer`) call read `ok`, import `RoleGrantOfferDeclineOutput` / `RoleGrantOfferRetractOutput` where you imported `RoleGrantOfferOkOutput`, and read `state.decline.loading(offer_id)` / `.error(offer_id)` where you read `state.decline.loading` / `.error` ([ccb0a26](https://github.com/fuzdev/fuz_app/commit/ccb0a26))
- break: every narrow `*Rpc` adapter method takes its action's input as one params object and returns its output, both typed from the action specs; the params are optional where the input defaults to `{}`, and absent where the action takes no input. Changed: `AdminAccountsRpc.list_accounts(params?)`, `list_sessions(params?)`, `delete_account({account_id})`, `undelete_account({account_id})` and `retract_offer({offer_id})`; `RoleGrantOffersRpc.list(params?)`, `history(params?)`, `create(params: RoleGrantOfferCreateInput)`, `accept({offer_id})`, `decline({offer_id, reason})` and `retract({offer_id})`; `AdminInvitesRpc.list(params?)`; `AppSettingsRpc.get(params?)`; `AccountSessionsRpc` returns the `account_session_*` output types (`SessionListOutput`, `SessionRevokeOutput`, `SessionRevokeAllOutput`). `delete_account` requires its params and their `account_id` (non-null, non-optional), since its empty input deletes the caller. `AdminRpcApi`'s `admin_session_list`, `invite_list`, `app_settings_get`, `audit_log_list` and `audit_log_role_grant_history` take an optional input, matching the typed throwing client. `RoleGrantOffersState.submit_accept` / `submit_decline` / `submit_retract` take a `Uuid`, `RoleGrantOfferScope.scope_id` is a `Uuid`, `RoleGrantOfferCreateParams` is `RoleGrantOfferCreateInput` with the paired scope, and `RoleGrantOfferForm`'s `to_account_id` / `to_actor_id` props are `Uuid`s. To migrate: pass each adapter call its action's params object — `list_accounts(include_deleted)` is `list_accounts({include_deleted})`, `delete_account(account_id)` is `delete_account({account_id})`, `accept(offer_id)` is `accept({offer_id})`, `decline(offer_id, reason)` is `decline({offer_id, reason})` — so an adapter over the typed throwing client passes each call straight through (`accept: (params) => api.role_grant_offer_accept(params)`) ([d90a0c6](https://github.com/fuzdev/fuz_app/commit/d90a0c6))
- feat: every response the RPC endpoint's `GET` handler writes, its refusals included, carries `Cache-Control: no-store` (`RPC_GET_CACHE_CONTROL`, `actions/action_rpc.ts`), so no browser or proxy cache keeps a read; the `query_shape` cross suite pins it on every backend, for a dispatched read and for the handler's own refusal; the route's surface description says "side-effect-free reads" instead of "cacheable reads" — regenerate a committed surface snapshot ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: `cancel_handler` is removed and `cancel_action` is `{spec: cancel_action_spec}` — the dispatcher owns cancel, and the stub never ran; new `serialize_action_result(id, result, method, log)` (`actions/perform_action.ts`, returning `SerializedActionResult` `{body, status}`) is the one serializer HTTP RPC and WS share, answering `internal_error` for a result that cannot be serialized. To migrate: drop any reference to `cancel_handler` ([ef70cf0](https://github.com/fuzdev/fuz_app/commit/ef70cf0))
- feat: new `Sensitivity` level `'personal'` (`sensitivity.ts`) for personal data such as search terms about people — kept out of URLs (a sensitive read goes as a `POST`, by the `FrontendHttpTransport` rule) but, unlike `'secret'`, not masked in logs or UI; `schema_sensitivity` answers the strongest level reached, `'secret'` over `'personal'`. `actor_search`'s `query` is tagged `'personal'` ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: `AuthSessionJson` gains `is_current: boolean` — `account_session_list` marks the session the request authenticated with, and no row for a bearer or daemon-token caller (no column holds it). `AuthSession`, the DB row type, is `AuthSessionJson` without it, and `AdminSessionJson` omits it. `ActionContext` gains `session_hash: string | null`, the hash of the session token the request authenticated with. `AccountSessions` marks the current session and logs out (`auth_state.logout`) in place of revoking it, puts `revoke all` behind a `ConfirmButton`, and logs out after a revoke-all only when it succeeded, not whenever it left no error. To migrate: a hand-built `ActionContext` passes `session_hash` (`null` outside a session), and a hand-built `AuthSessionJson` sets `is_current` ([3e8086e](https://github.com/fuzdev/fuz_app/commit/3e8086e))
- feat: an SSE stream writes `SSE_KEEP_ALIVE_COMMENT` (`: keepalive`) every `SSE_KEEP_ALIVE_INTERVAL_MS` (15 s, `realtime/sse_constants.ts`), so a proxy's idle read timeout no longer cuts a quiet audit stream; `SseResponseOptions.keep_alive_ms` sets the interval, `null` turns it off, and a value a timer cannot honor — not positive, or past `SSE_KEEP_ALIVE_INTERVAL_MS_MAX` (2³¹ − 1 ms) — throws (`validate_sse_keep_alive_ms`). The keep-alive is held to the stream's outbound budget like any frame. The audit stream's interval is configurable: `create_app_server`'s `audit_log_sse: {keep_alive_ms}`, `create_audit_log_sse({keep_alive_ms})` (carried on `AuditLogSse.keep_alive_ms`), and `AuditLogRouteOptions.stream.keep_alive_ms`, each validated at assembly ([ef70cf0](https://github.com/fuzdev/fuz_app/commit/ef70cf0))
- break: `SseStream.comment()` is removed — nothing called it, and it wrote no terminating blank line; the stream's keep-alive writes its own comment. To migrate: drop `comment` from a hand-built `SseStream` ([ef70cf0](https://github.com/fuzdev/fuz_app/commit/ef70cf0))
- break: remove testing toolkit surface nothing runs — `testing/testing_rate_limiter.ts` (`TestingRateLimiter`), `testing/standard.ts` (`describe_standard_tests`, `StandardTestOptions`), `testing/bootstrap_success.ts` (`describe_bootstrap_success_tests`), and `create_test_app_for_bootstrap` with `CreateTestAppForBootstrapOptions` / `TestAppForBootstrap` (`testing/app_server.ts`). To migrate: call the individual `describe_*` suites (or `describe_standard_cross_process_tests` against a spawned backend), whose cross-backend harness exercises the bootstrap success response ([9f67c70](https://github.com/fuzdev/fuz_app/commit/9f67c70))
- feat: add shared testing helpers — `raw_http_send_head` and `RawHttpHeadRequest` (`testing/transports/raw_http.ts`), the head-only over-cap probe that reads the refusal without racing the upload; `RAW_WS_UPGRADE_HEADERS` (`testing/transports/ws_raw_client.ts`), an upgrade request's headers for probing an upgrade refusal; `empty_owned_database` and `EmptyOwnedDatabaseOptions` (`testing/cross_backend/postgres_database.ts`), which empties the one database a cross-backend setup owns and reports a missing database or an unreachable server with what to check; and `TEST_ORIGIN` + `create_test_request_headers` (`testing/test_origin.ts`), the origin the in-process test server allows and the headers its requests start from ([8d4c450](https://github.com/fuzdev/fuz_app/commit/8d4c450))
- break: `_testing_migration_tracker` and `_testing_action_manifest` take a `z.void()` input (was `z.strictObject({})`), so the action manifest reports their `input` as `'void'`; the Rust `fuz_testing` specs declare `InputShape::Void` in lockstep, and a TS spine and Rust backend straddling the change diff in `assert_action_manifests_equal`. Both spines still accept the same calls — an absent, `null` or `{}` params is the no-arg call, and anything else is `invalid params` — while `capture_migration_tracker`, `capture_action_manifest` and `describe_testing_backdoor_cross_tests`'s calls to the two methods now send no params. To migrate: move both spines together; a harness that types its call from either spec's input passes nothing ([96b0851](https://github.com/fuzdev/fuz_app/commit/96b0851))
- break: a `ThrownJsonrpcError` is recognized by a realm-global brand (`Symbol.for`) rather than `instanceof`, so one from a second copy of fuz_app (two resolved copies in one process) maps to its own status and body on every path — the REST catch layer, `perform_action`, `create_jsonrpc_error_response_from_thrown`, the frontend HTTP and WebSocket transports, and `ActionEvent` — through one recognizer, `to_thrown_jsonrpc_error` (`http/jsonrpc_errors.ts`); any other error, a foreign class carrying a JSON-RPC `code` included, is masked as `internal_error`, and so is a `ThrownJsonrpcError` whose `code` was cast outside the JSON-RPC set; RPC dispatch, which accepted a plain `Error` carrying a JSON-RPC `code` as that error, now masks it too. To migrate: throw `jsonrpc_errors.*` or `ThrownJsonrpcError` where a handler threw a plain `Error` with a JSON-RPC `code` ([adf79a6](https://github.com/fuzdev/fuz_app/commit/adf79a6))
- break: `Transports` keeps `register_transport` and `get_transport` — `set_current_transport`, `get_current_transport`, `get_current_transport_name`, `get_transport_by_name`, `is_ready`, and `allow_fallback` are removed (the first registered transport is the default, and fallback to a ready transport always applies). To migrate: name the transport per call (`transport_name`, `transport_for_method`) or register the preferred one first ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: names follow the Rust spine — `DEFAULT_SERVER_HEARTBEAT_TIMEOUT` is `DEFAULT_WS_RECEIVE_TIMEOUT`, and the WS endpoint's `heartbeat` option (`boolean | ServerHeartbeatOptions`) on `RegisterActionWsOptions` and `WsEndpointSpec` is `receive_timeout?: number | null` (ms; `null` keeps silent sockets open, and a value that is not positive or is past the new `WS_RECEIVE_TIMEOUT_MAX` — 2³¹ − 1 ms, the longest delay a timer honors — throws at registration; `ServerHeartbeatOptions` is removed), as is `create_ws_test_harness`'s `heartbeat` option (default `null`); `MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION` is `DEFAULT_MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION`; `DEFAULT_MAX_BODY_SIZE` is `DEFAULT_BODY_LIMIT_BYTES` (the `max_body_size` option keeps its name). To migrate: `heartbeat: {timeout: n}` → `receive_timeout: n`, `heartbeat: false` → `receive_timeout: null`, `heartbeat: true` or `heartbeat: {}` → omit it, and rename the imported constants ([0a46655](https://github.com/fuzdev/fuz_app/commit/0a46655))
- break: `update_env_variable(deps, env_path, key, value)` takes `FsReadDeps & FsWriteDeps & Partial<FsRemoveDeps>` instead of `UpdateEnvVariableOptions` (`env_file_path` plus the `node:fs/promises` `read_file` / `write_file` defaults, now removed) and replaces the file atomically at mode `0o600`; `testing/mock_fs.ts` (`create_mock_fs`, `MockFs`), which modelled those callbacks, is removed. To migrate: pass a runtime (`create_node_runtime()`, or `create_mock_runtime()` in tests) and the path as the first two arguments ([c425d56](https://github.com/fuzdev/fuz_app/commit/c425d56))
- break: a `WsEndpointSpec` may omit `actions` to serve the sole `rpc_endpoints` entry's — `to_ws_actions` (`actions/protocol.ts`): `protocol_actions` first, then the RPC list less any protocol action it carries — so one set of handler closures runs on both transports (assembly throws unless exactly one RPC endpoint resolves). `resolve_ws_endpoints` takes `{allowed_origins, rpc_endpoints}` (the new `ResolveWsEndpointsOptions`) and `ResolvedWsEndpointSpec` carries the resolved `actions`. To migrate: `resolve_ws_endpoints(endpoints, allowed_origins)` is `resolve_ws_endpoints(endpoints, {allowed_origins, rpc_endpoints})`, with `rpc_endpoints` the server's resolved RPC endpoints (`undefined` when it mounts none) ([b8dcce1](https://github.com/fuzdev/fuz_app/commit/b8dcce1))
- feat: close-reason constants for every WebSocket close the server sends, in `actions/transports.ts` beside their codes — `WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON`, `WS_CLOSE_CONNECTION_LIMIT_REASON`, `WS_CLOSE_MESSAGE_TOO_BIG_REASON`, and `WS_CLOSE_INTERNAL_ERROR_REASON` (shared with the Rust spine), and the TS-only `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT_REASON`, `WS_CLOSE_SOCKET_OPEN_FAILED_REASON`, and `WS_CLOSE_CONNECTION_UNREGISTERED_REASON`; the texts are unchanged. A test that compared a close reason to a literal can import the constant ([a413312](https://github.com/fuzdev/fuz_app/commit/a413312))
- break: `WebsocketRpcConnection` requires `readonly will_reconnect: boolean` — whether the connection is down but opening on its own (`FrontendWebsocketClient`: `connecting` or `reconnecting`). `FrontendWebsocketTransport.queues` reads it. To migrate: a custom connection provides `will_reconnect` (`false` if it never reconnects on its own) ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))
- break: a rejected pending effect of a WS frame's action reaches `on_effect_error`, which `create_app_server` threads to every WS endpoint it mounts (`RegisterActionWsOptions.on_effect_error`); HTTP and WS drain through one `flush_request_effects` in `http/pending_effects.ts`, and the callback now fires in `await_pending_effects` mode too. `EffectErrorContext` moved from `server/app_server.ts` to `http/pending_effects.ts` and gained `transport: 'http' | 'ws'` (for WS, `method` is the action method and `path` the endpoint's mount path). To migrate: import `EffectErrorContext` from `http/pending_effects.ts`; an `on_effect_error` that assumed production-only now also runs under `await_pending_effects` ([dfc3833](https://github.com/fuzdev/fuz_app/commit/dfc3833))
- break: `register_ws_endpoint` (`actions/register_ws_endpoint.ts`) is merged into `register_action_ws`, which now mounts the whole upgrade as one `GET` route — origin, auth, `surface:ws_upgrade` token scope, acting actor, and the optional `required_roles` gate, from `fuz_auth_guard_resolver`, ahead of the upgrade — and takes a required `allowed_origins`. A request with any method other than `GET` (or `HEAD`, which Hono serves through the `GET` route) on the WS path is now a 404 rather than the guards' 401 / 403. New `run_authorization_phase(c, deps, auth, acting)` (`auth/request_context.ts`) is the phase the route-spec handler and the upgrade share. `artificial_delay` is removed from `RegisterActionWsOptions` and `WsEndpointSpec`. To migrate: call `register_action_ws` with `allowed_origins` where `register_ws_endpoint` was called, and drop `artificial_delay`. The `transport_composition` cross suite pins the WS path on every backend: a non-`GET` method is a 404, and a `GET` that asks for no upgrade is refused by the gates as an upgrade is (403 / 401), or a 404 once they admit it. None of those cases upgrades, so they run wherever `capabilities.ws` is set, in-process too. `in_process_capabilities` already sets `ws: true`, so an in-process caller using it must now mount a WS endpoint — `create_upgrade_websocket: () => create_stub_upgrade().upgradeWebSocket` (`testing/ws_round_trip.ts`) plus `ws_endpoints` in its app options — or pass `ws: false` ([b8dcce1](https://github.com/fuzdev/fuz_app/commit/b8dcce1))
- feat: the `ws_envelope` cross suite (`describe_ws_envelope_cross_tests`, run by `describe_spine_cross_suites`) pins the WS read loop's answers to a parse error, a non-object frame, a batch, a notification, a stray response, and `cancel`; the cross-process `create_ws_transport` / `open_session_ws` return a `WsTransportClient` with `send_text` for frames that are not JSON, and `create_holding_peer_ping_responder` is exported from `testing/cross_backend/ws_inbound_dispatch.ts`. `ws_action_rate_limit` adds a case pinning that a malformed `acting` selector is still charged ([dfc3833](https://github.com/fuzdev/fuz_app/commit/dfc3833))
- break: names leave `actions/register_action_ws.ts` — the per-socket half of the WebSocket endpoint moves to the new `actions/ws_socket_session.ts` (`MAX_PRE_ADMISSION_FRAMES`, `PRE_ADMISSION_QUEUE_BYTES_FACTOR`, `MAX_INBOUND_DISPATCHES_PER_CONNECTION`, `WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE`, `ERROR_DUPLICATE_REQUEST_ID`, `SocketOpenContext`, `SocketCloseContext`), and `WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON` moves to `actions/transports.ts` beside the other close reasons; `register_action_ws.ts` keeps `register_action_ws`, its options, and the receive-timeout constants. To migrate: import those names from `@fuzdev/fuz_app/actions/ws_socket_session.ts`, and the reason from `@fuzdev/fuz_app/actions/transports.ts` ([05900f6](https://github.com/fuzdev/fuz_app/commit/05900f6))

### Patch Changes

- fix: `admin_account_list` (`query_admin_account_list`) orders deterministically, on the Rust spine's keys — accounts by `created_at` then `username`, each entry's `role_grants` by `created_at`, `role`, `scope_id` (they were unordered), pending offers by `expires_at`, `role`, `scope_id`, and an account with several actors shows its oldest (`created_at`, then `name`) instead of an arbitrary one, so rows written in one transaction list in a stable order (alike on both spines under the same text collation) ([4b9c7cf](https://github.com/fuzdev/fuz_app/commit/4b9c7cf))
- fix: `AdminOverview`'s security counts come from their own queries — failed logins from `audit_log_list` filtered to failed logins, role grant changes from the role-grant history, each counted over the last 24 hours (with the new `count_in_window` in `ui_format.ts`) and shown as `N+` when the list cap may cut that window off — instead of counting within the 30 newest events of any type, the security panel reads loading until its fetches start, and the public-signup chip waits for settings to load (no `closed` while loading or after a failed fetch) and reads `invite-only` in both panels ([301e632](https://github.com/fuzdev/fuz_app/commit/301e632))
- fix: `audit_log_list`'s `account_id` description says it matches the actor or the target account (it read "Filter by actor account id") — regenerate a committed surface snapshot ([29753b3](https://github.com/fuzdev/fuz_app/commit/29753b3))
- fix: the bare-hash fact route logs at error when its defense-in-depth global-admin re-check refuses a request — that fires only when the auth gate did not run ([14e3bd5](https://github.com/fuzdev/fuz_app/commit/14e3bd5))
- fix: the `cell_create` / `cell_update` / `cell_delete` audit metadata omits `path` (and `kind`) when the cell has none, as the Rust spine does, instead of writing `path: null`; `CellAuditMetadata.path` is `string | undefined`, though rows written before this release may still carry `path: null` ([efa6db0](https://github.com/fuzdev/fuz_app/commit/efa6db0))
- fix: the cell-scoped fact read (`create_serve_cell_fact_route_spec`) runs the cell view check before the `cell.refs` check, so a cell the caller can't view does the same work, and answers the same bodyless `404`, whether or not it references the hash — its refs no longer show through response timing; `describe_fact_serving_cross_tests` pins the alike answer for an unviewable private cell ([ef22ff7](https://github.com/fuzdev/fuz_app/commit/ef22ff7))
- fix: the cross-backend builders' default per-backend tmpdir (`make_default_ts_backend_config`, `make_default_rust_backend_config`, `ts_spine_*_backend_config`, `rust_spine_stub_backend_config` with no `paths`) is namespaced by the running repo's directory — the new `default_test_backend_paths` / `default_test_backend_prefix` — so two repos that both name a backend `'rust'` no longer share one bootstrap and daemon token; `build_test_backend_paths(prefix)` still takes an explicit prefix as given ([418056b](https://github.com/fuzdev/fuz_app/commit/418056b))
- fix: `setup_env_file` writes through the new pure `update_env_content`, the one env-file writer `update_env_variable` also builds on — a generated or consumer-supplied value is never interpreted as a `String.replace` pattern (`$'`, `$&`) and is quoted whenever it wouldn't read back bare (surrounding whitespace, a `#` comment marker, a leading quote, a line break); an empty `KEY=""` or `KEY= # comment` is backfilled too, and `SECRET_FUZ_COOKIE_KEYS` and the bootstrap token are generated in-process, so `setup_env_file`, `setup_bootstrap_token`, and `reset_bootstrap_token` no longer need `CommandDeps` or `openssl` ([a7b3ac3](https://github.com/fuzdev/fuz_app/commit/a7b3ac3))
- fix: a login or signup failure floor of `0` or less (`login_fail_floor_ms` / `signup_fail_floor_ms`), which turns off the username-enumeration timing defense, is announced once per fuz_app module instance (per resolved copy) on stderr (`LOGIN_FAIL_FLOOR_DISABLED_BANNER` / `SIGNUP_FAIL_FLOOR_DISABLED_BANNER` from `auth/fail_floor.ts`, the Rust spine's text) and logged at warn by the route factory; login and signup share `start_fail_floor` ([9ec6457](https://github.com/fuzdev/fuz_app/commit/9ec6457))
- fix: `query_role_grant_find_account_id_for_role` (the daemon-token keeper resolution) matches only global grants of the role — for every role it is passed, not just `keeper` — so a scoped `keeper` row no longer resolves the keeper account ([4043abd](https://github.com/fuzdev/fuz_app/commit/4043abd))
- fix: the Node cross-backend test adapter (`create_node_testing_adapter`) sets the `ws` frame cap at twice `max_message_bytes`, as the Bun adapter does, so a message just over the limit closes with `WS_CLOSE_MESSAGE_TOO_BIG` and `WS_CLOSE_MESSAGE_TOO_BIG_REASON` rather than the frame layer's reasonless 1009 — the `ws_round_trip` cross suite now pins the reason on every backend ([29753b3](https://github.com/fuzdev/fuz_app/commit/29753b3))
- fix: `OpenSignupToggle` re-syncs its checkbox to the server's `open_signup` once a write settles, so a refused write no longer leaves the box showing the state the server refused ([97a9b2e](https://github.com/fuzdev/fuz_app/commit/97a9b2e))
- fix: the audit stream refuses an acting actor soft-deleted during its request (401 `authentication_required`), as the WebSocket upgrade does; both now run one admission re-check, `recheck_admission(deps, {resolved, request_context, required_roles})` (`auth/resolved_auth.ts`), answering `'admitted'`, `'credential_revoked'`, `'actor_inactive'`, or `'role_revoked'` ([b8dcce1](https://github.com/fuzdev/fuz_app/commit/b8dcce1))
- fix: `query_create_role_grant` over an expired but unrevoked grant revokes it (`revoked_reason = 'expired'`) and inserts a fresh grant instead of returning the expired row, so a re-grant, offer accept, or self-service role set confers the role ([8b67ee0](https://github.com/fuzdev/fuz_app/commit/8b67ee0))
- fix: an RPC `POST` whose body is a response (`{jsonrpc, id, result | error}`) answers `invalid_request` on `id: null`, as a notification does and as the Rust spine answers both, rather than echoing its `id`, and only a refused request envelope carries the DEV-only `data.issues`; `create_rpc_envelope_cases` gains the response-shaped-body case, so a consumer's `describe_rpc_attack_surface_tests` and `describe_rpc_adversarial_cross_tests` run it against its own backends ([53e930b](https://github.com/fuzdev/fuz_app/commit/53e930b))
- fix: the fact routes open a disk-backed fact's file before answering, so a missing file is a bodyless `404` and any other open failure a logged `500` `{"error":"internal_error"}`, as on the Rust spine, instead of a `200` with a truncated body; `describe_fact_serving_cross_tests` pins the missing-file `404` ([fc6153b](https://github.com/fuzdev/fuz_app/commit/fc6153b))
- fix: an invite-gated signup whose invite claim matches no row (a broken `FOR UPDATE` invariant) now throws, rolling the account back and answering 500 with an `internal_error` audit, instead of keeping an account no invite admitted ([75b9f5f](https://github.com/fuzdev/fuz_app/commit/75b9f5f))
- fix: the default SPA route filter of `create_static_middleware` leaves a bare `/api` to the API like `/api/…`, instead of answering it with the SPA fallback's 200 HTML ([14e3bd5](https://github.com/fuzdev/fuz_app/commit/14e3bd5))
- fix: UI accessibility — `Popover` closes on Escape while visible (before an enclosing `AppShell` overlay, which stays open; the newest visible popover first; never past an open modal it isn't inside), labels its dialog by the trigger, and sets `aria-controls` only while visible; `Datatable` is an ARIA `table` with `row`/`cell` roles and an empty state inside a row spanning every column; `SurfaceExplorer` rows expand from a keyboard-reachable `<button aria-expanded>`, and its auth chips label credential-gated routes instead of `other` ([70beba3](https://github.com/fuzdev/fuz_app/commit/70beba3))
- fix: a request sent with `queue` reaches the WebSocket's durable queue while the socket is down — `ActionDispatcher.send` resolves a request's `queue` once (the call's, else `default_send_options.queue`) and `Transports.get_transport(name?, {queue?})` chooses a not-ready transport that `queues` (new `Transport.queues`, which `FrontendWebsocketTransport` answers while its connection `will_reconnect`) for it, where it used to fall back to HTTP or fail; after a close that schedules no reconnect (superseded, permission revoked, `disconnect()`) the request still falls back to HTTP. A notification never queues: its `queue` reaches the transport as `false` ([dbb5647](https://github.com/fuzdev/fuz_app/commit/dbb5647))

## 0.150.0

### Minor Changes

- break: `create_app_server` throws at assembly when `allowed_origins` is empty — the list refused every browser request — as `FUZ_ALLOWED_ORIGINS` parsing already refuses an empty value — and likewise when a `ws_endpoints` entry sets its own `allowed_origins: []`, which refused every browser upgrade, the error naming the endpoint path. To migrate: a server that passed `allowed_origins: []` lists at least one origin pattern, and a WS endpoint that set an empty list lists one or omits it to take the server's ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- break: a bootstrap token under the new `BOOTSTRAP_TOKEN_MIN_BYTES` (32, counted after its one optional trailing LF) reads as unreadable, with an error log naming the file — `check_bootstrap_status` reports bootstrap unavailable and `bootstrap_account` answers `token_file_missing` — through the new `read_bootstrap_token` both use; an empty or `"\n"` file used to advertise an open window nothing could match, and a short token was guessable. To migrate: regenerate a short token file (`reset_bootstrap_token` writes 32 random bytes), and give `create_test_app_for_bootstrap` a `bootstrap_token` of at least that length ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- break: `create_action_route_spec` throws for an action that declares `rate_limit` — its limiters run in `perform_action`, which a bridged REST route never reaches, so the route served the action unthrottled beside the throttled RPC and WS paths. To migrate: serve a rate-limited action over RPC or WS rather than bridging it ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- break: `cell_moderate` transitions carry their from-state — `query_cell_set_moderation` moves an approval only from `pending` and a rejection only from `pending` or `approved` (the takedown, visibility untouched); any other transition (approving an approved, rejected, or unmoderated contribution, rejecting a rejected or unmoderated one) answers 400 `invalid_params` with the new reason `ERROR_CELL_NOT_PENDING` (`cell_not_pending`), so a root owner a private contribution was shared with can no longer force it public by "approving" it ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- break: a root's contribution policy moves out of `data` into a manage-tier `cell.policy` column (`JSONB`, nullable, a table CHECK holding it to roots and to JSON objects), since `cell_update` let an editor-grant holder rewrite `data.policy` and turn moderation off for a space. The policy is opaque to the spine: `CellCreateAuthorize` is now an object — `authorize(auth, input)`, whose input carries `root_policy` (the governing root's column) in place of `root_data`, and an optional `validate_policy(policy)` that accepts or refuses every non-null policy write; with no authorizer, or one without `validate_policy`, a policy write is 400 `cell_policy_unsupported`. A root takes its policy at `cell_create` (new `policy` input; beside a `parent_id` it is 400 `cell_policy_root_only`) and changes it through the new manage-tier `cell_policy_set` verb `{cell_id, policy}` (`null` clears) — the 404 mask, then 403 `cell_policy_manage_only` for a viewer who doesn't manage the root (an editor grant included), then `cell_policy_root_only`, then validation — audited as the new `cell_policy_set` event with the policy written and the one it replaced (`CellPolicySetAuditMetadata`, in `cell_audit_events`). `CellJson` gains `policy` (readable by any viewer), `CellRow` / `CELL_COLUMNS` gain it after `moderation`, and a clone is born without one. New: `CellPolicy`, `cell_policy_set_action_spec`, `query_cell_set_policy`, `ERROR_CELL_POLICY_ROOT_ONLY` / `_UNSUPPORTED` / `_MANAGE_ONLY` / `_INVALID` (the conventional reason a `validate_policy` refuses with). `cell_grant_create` takes an optional `authorize_grant_create` (`CellGrantCreateAuthorize`, on `create_cell_grant_actions` and `create_all_cell_actions`), asked of a manager after the spine's gates and before the write, a level change included; `false` is 403 `ERROR_CELL_GRANT_NOT_AUTHORIZED` with no grant and no audit row. The `fuz_cell` migration is rewritten in place. To migrate: drop and re-bootstrap your cell tables (a database with live cell data — visiones — exports and re-imports it, moving each root's `data.policy` into its `policy`), since the `full_cell_schema` migration already applied won't re-run; turn a function `authorize_create` into `{authorize, validate_policy}`, reading `input.root_policy[kind]` where it read `input.root_data.policy[kind]`; set a root's policy through `cell_create`'s `policy` or `cell_policy_set` — `data.policy` is no longer read by anything; add `policy: null` to any hand-built `CellJson` fixture, since `CellJson` now requires it; regenerate any committed schema fixture (`expected_schema.json`), and the generated action codegen and attack-surface snapshots, which gain the `cell_policy_set` method; and read `TEST_SPACE_POLICY` as the policy map itself — it no longer wraps it in `{policy: …}` ([4db7c5d](https://github.com/fuzdev/fuz_app/commit/4db7c5d))
- break: `create_app_server` refuses a `max_body_size` that is not a safe integer `0` or more at assembly, before acquiring anything — a `NaN` cap compared false against every length and silently admitted any body — and `create_body_limit_middleware` throws on the same values; `max_body_size: null` still disables the cap and now adds a security warning to the surface diagnostics, logged by the startup summary. To migrate: pass a whole byte count, or `null` where your routes cap their own bodies ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- break: revoking a role grant and deleting or purging an account supersede the pending offers the principal made — `role_grant_revoke` every outgoing offer of the revokee's actor (`reason: 'role_grant_revoked'`, beside the incoming siblings it already superseded), `account_delete` / `account_purge` every offer of the account's actors (the new `role_grant_offer_supersede` reason `'account_deleted'`, `cause_id` the account, audited without a notification) — through the new `query_role_grant_offer_supersede_outgoing`; an offer recorded no authority, so one outliving its grantor's grant or account still conferred its role on accept. To migrate: an audit reader matching `role_grant_offer_supersede` reasons handles `'account_deleted'` ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- break: `role_grant_revoke` refuses the keeper account's global `admin` grant (403 `ERROR_CANNOT_REVOKE_KEEPER_ADMIN`) and any admin grant whose revoke would leave no active admin account (403 `ERROR_CANNOT_REVOKE_LAST_ADMIN`), failure-audited — no web path grants admin back — and the last-admin count locks the rows it counts (`FOR UPDATE`), so concurrent revokes and account removals can't both pass it; `query_count_active_accounts_with_global_role` is renamed `query_count_active_accounts_with_global_role_for_update` to say so and takes an optional `exclude_role_grant_id` to leave the revoked grant out of the count, and `query_role_grant_find_active_role_for_actor` also returns `scope_id`. To migrate: rename the query, and run it inside the transaction that does the removal ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- break: `role_grant_assign` runs the role-grant-offer `authorize` callback too, refusing with 403 `role_grant_offer_not_authorized` (failure-audited) a grant the consumer's offer policy refuses — the admin path skipped it, so a policy over which grants may exist (a role that must be scoped, a scope that must be real) held on offers only — and `RoleGrantOfferCreateAuthorize`'s input gains `scope_kind`, as the Rust twin's has. To migrate: a callback that refused admins on purpose now also refuses their assigns; one that should admit an admin's immediate grant admits it ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- break: `parse_proxy_entry` refuses a `/0` trusted-proxy entry (`0.0.0.0/0`, `::/0`, any network) with an error naming the entry — it trusted every client as a proxy, so any caller's `X-Forwarded-For` picked the IP every per-IP limiter keys on. To migrate: list the proxies' own addresses or ranges ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))

### Patch Changes

- fix: `ActionEventEnvironment.log` is typed `ActionLog | null` (the `error` / `warn` / `debug` surface dispatch uses), not `Logger | null`, so an environment can pass any `ActionLog` — `console_action_log` or a plain adapter — and `create_frontend_rpc_client`'s `log` option takes the same; a `Logger` still fits ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- fix: `actor_lookup` (`query_actors_by_ids`) and `actor_search` (`query_actor_search`, both paths) return only active actors of active accounts — a soft-deleted actor, or any actor of a soft-deleted account, drops out as an unknown id does ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- fix: `describe_cell_ref_admission_cross_tests` gates its cases that drive `cell_grant_create`, `cell_item_insert` or `cell_clone` on `capabilities.cell_relations` as well as `capabilities.fact_serving`, so a backend serving facts with plain cell CRUD only skips them instead of failing on an unmounted verb ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- fix: `describe_differential_conformance_tests` sends every HTTP request with `accept-encoding: identity` (the new `DIFFERENTIAL_REQUEST_HEADERS`), so a backend runtime that compresses for a request accepting gzip — `Deno.serve`, against Node's `fetch` default — no longer reads as a `content-encoding` and `vary` difference on every case against one that doesn't; `send_conformance_case` takes the new `request_headers` option, sent on the HTTP request beneath the principal's headers, which win on a name clash. To migrate: delete any known-divergence entry tracking a `content-encoding` / `vary` difference — it now fails as closed. ([812f42e](https://github.com/fuzdev/fuz_app/commit/812f42e))
- fix: `perform_action` treats a thrown error as a JSON-RPC error only when its `code` is a valid JSON-RPC code (the new `is_jsonrpc_error_code`, `http/jsonrpc.ts`), not any number, so a `DOMException` (`code` 20, 23, …) or another error carrying a numeric `code` is logged and answered as an `internal_error` 500, masked outside DEV, instead of reaching the wire with its own code and message ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- fix: `create_ws_auth_guard` and `create_sse_auth_guard` act only on an `outcome === 'success'` audit event rather than on any outcome but `'failure'`, so an event with an outcome outside the enum closes nothing, as on the Rust spine ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- fix: `env_schema_to_surface` reads `sensitivity` through every wrapping layer of a field — optional, nullable, default, prefault, nonoptional, catch, readonly, both sides of a pipe (so `.transform()`, `z.preprocess()` and `.pipe(secret)`), `z.lazy()`, and every member of a union or intersection — so `.meta({sensitivity: 'secret'}).optional()` is masked in `log_startup_summary` instead of logged in clear, and `description` through its optional, nullable, default, prefault, transform and pipe layers; new `schema_sensitivity(schema)` (`schema_meta.ts`) answers `'secret'` when any reachable layer declares it, and `schema_meta_value(schema, key)` reads any `SchemaFieldMeta` key along the wrapper chain, the outermost declaration winning, `schema_invalid_reason` now built on it ([7b033a3](https://github.com/fuzdev/fuz_app/commit/7b033a3))
- fix: `self_service_role_set` with `enabled: false` writes a `role_grant_offer_supersede` audit row (`reason: 'role_grant_revoked'`, `cause_id` = the revoked grant) for each pending offer the revoke supersedes, as the admin revoke and the Rust spine do ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))
- fix: `register_action_ws` admission re-reads the upgrade's acting actor on every endpoint, gated or not, and refuses one soft-deleted mid-upgrade with `WS_CLOSE_SESSION_REVOKED` — its live account credential and grant rows no longer admit it, as on the Rust spine ([c3aa745](https://github.com/fuzdev/fuz_app/commit/c3aa745))

## 0.149.0

### Minor Changes

- break: an action input field can declare the `error.data.reason` its refusal carries — `invalid_reason` in its `.meta()` (`SchemaFieldMeta`) — and the RPC dispatcher (HTTP and WS, via `perform_action`'s new `to_invalid_params_error`) answers every `invalid_params` whose first Zod issue lands on that field with it, the message staying `invalid params` and the issues staying DEV-only; a local `ActionEvent` parse puts the same `reason` beside its `validation_errors`. A body with an unknown key on the input itself answers no reason, whatever else is wrong with it. Declared reasons are named `<field>_invalid`: the paged reads now declare `limit_invalid` / `offset_invalid` (and `audit_log_list` `since_seq_invalid` / `outcome_invalid`), and `account_token_create` `token_scope_invalid` / `token_lifetime_invalid` (its over-cap scope refusal included), matching the Rust spine — new constants `ERROR_LIMIT_INVALID`, `ERROR_OFFSET_INVALID`, `ERROR_SINCE_SEQ_INVALID`, `ERROR_OUTCOME_INVALID` (`http/error_schemas.ts`) and `ERROR_TOKEN_SCOPE_INVALID`, `ERROR_TOKEN_LIFETIME_INVALID` (`auth/account_action_specs.ts`), and `schema_invalid_reason` / `resolve_invalid_reason` / `resolve_issues_invalid_reason` (`schema_meta.ts`), `zod_get_schema_layers` (`zod.ts`). The generated params cases now name the field they break (`InputTestCase.field`), and `describe_rpc_adversarial_cross_tests` (which expected no reason) and `describe_rpc_attack_surface_tests` (which did not check `data.reason`) now expect each case's declared reason (`expected_invalid_reason`) — a consumer backend that answers a declared field's refusal without that reason, on any case kind, now fails them. To migrate: declare `invalid_reason` on your own input fields where your backend names a reason on schema refusals, drop any `xfail_params` rows that tracked the token-create or pagination reasons, and match the new reason strings where a client compared a Rust backend's `limit_out_of_range`, `offset_negative`, `since_seq_negative`, `invalid_token_scope` or `invalid_token_lifetime` ([48d98c4](https://github.com/fuzdev/fuz_app/commit/48d98c4))
- break: the JSON-RPC code → HTTP status table is no longer exported — `JSONRPC_ERROR_CODE_TO_HTTP_STATUS` is gone, read a status through `jsonrpc_error_code_to_http_status` — and a consumer declares its own code's status with the new `register_jsonrpc_error_code(code, http_status)` (`http/jsonrpc_errors.ts`), which throws when the code is outside -32099..-32000 or is a code `JSONRPC_ERROR_CODES` defines (so a consumer can no longer remap a base code), when the status is outside 400–599, or when the code is already registered with another status; the same code and status again is a no-op. A registered code joins neither `HTTP_STATUS_TO_JSONRPC_ERROR_CODE`, now frozen, nor `JSONRPC_ERROR_CODE_TO_NAME`, matching the Rust spine's `ConsumerErrorCode`. To migrate: replace `JSONRPC_ERROR_CODE_TO_HTTP_STATUS[code] = status` with `register_jsonrpc_error_code(code, status)`, keeping the module that calls it in `sideEffects` ([c46d2c2](https://github.com/fuzdev/fuz_app/commit/c46d2c2))
- break: backends declare their `_testing_*` backdoors as `capabilities.testing_backdoors` (from the new `TESTING_BACKDOOR_METHODS`), with no family default, so a config fails typecheck until it states the list; `describe_testing_backdoor_cross_tests` now takes `capabilities`, checks the declaration (an undeclared known backdoor must answer `method_not_found`, a declared one must be mounted), fires its credential rows at the declared ones plus `extra_methods` (a consumer's own daemon-token seams), and can't be excluded, by suite or by case, nor handed another `capabilities.testing_backdoors` through `overrides`; `describe_spine_cross_suites` requires `_testing_reset` + `_testing_drain_effects` (and `_testing_put_fact` with `fact_serving`), skips `credential_deadline` / `origin_conformance` / `ws_outbound_overflow` with a reason naming the backdoor when it isn't declared, refuses an exclude or override of a suite that skips itself, and gains `exclude_cases` — `{[suite]: {[describe > test name path]: reason}}`, each test skipped at run time with its reason, an entry naming no collected test failing the run. To migrate: add `testing_backdoors: [...]` listing what your test binary mounts to each config's `capabilities`, drop `exclude` entries for `testing_backdoor` and for suites you excluded only for a missing backdoor, and narrow a wholesale suite exclude to `exclude_cases` where only some of its tests can't run; a backend whose WS endpoint doesn't serve its backdoors passes `overrides.testing_backdoor: {ws: undefined}` ([51c7e07](https://github.com/fuzdev/fuz_app/commit/51c7e07))
- feat: `describe_cell_crud_cross_tests` gains a `mistyped data` describe — a `data` that is no `CellData` (a non-object, or a non-string `label` / `summary`) must answer 400 `invalid_params` with the generic message and no reason on `cell_create`, on `cell_update` of a missing and of a hidden cell, and, with `capabilities.cell_relations`, in `cell_clone`'s `with_data_patch`, ahead of the 404 mask and writing no cell, so a backend that checks a cell before the data shape fails it; `RpcResult` (`testing/cross_backend/cross_rpc.ts`) now carries the reply's HTTP `status` ([16309b1](https://github.com/fuzdev/fuz_app/commit/16309b1))
- break: `_testing_drain_effects` answers `{ok: true, tracked}`, `tracked` read from the new `AuditEmitter.is_tracking_inflight()` (true only for an emitter built with `track_inflight: true`), and `cross_drain_effects` — so every audit read through `list_audit_events` — refuses an answer without `tracked: true`, failing a test binary whose emitter can't make the drain wait instead of letting its audit reads race the writes. A hand-written `AuditEmitter` must add `is_tracking_inflight`. To migrate: build your test binary's audit emitter with `track_inflight: true` (TS) or `AuditEmitter::new_with_inflight_tracking` (Rust), and run a Rust backend on a spine whose `_testing_drain_effects` answers `tracked` ([b10d746](https://github.com/fuzdev/fuz_app/commit/b10d746))
- feat: the adversarial input generators read each field's input-side JSON Schema through the new `to_field_json_schema` (through a `.transform()` or pipe, under a nullable's `anyOf`), so a `Username` field gets its pattern and length cases; every generated case is single-fault — emitted only when the field refuses its value, and for a field the base omits built on a valid body that carries it (the new `generate_valid_object_with_field`: a paired field added, an exactly-one-of branch swapped), with no format or boundary cases for a field no valid body carries; new boundary cases one under `minLength` and `minItems`, a non-integer for an integer field and a value off a `multipleOf` grid; the params and query bases come from the new `generate_valid_string_param` and must pass the schema (a params or query base the generator can't build throws), and a query field whose absence a default fills gets no missing case ([a52482b](https://github.com/fuzdev/fuz_app/commit/a52482b))
- break: `_testing_reset` runs the consumer's `reset_state(db)` first, before the auth wipe, so a domain table with a restricting FK to `actor` or `account` no longer makes every later reset fail; `reset_state` can no longer see the fresh keeper, and the daemon-token cache refresh is queued as soon as the keeper is seeded ([c70923e](https://github.com/fuzdev/fuz_app/commit/c70923e))
- feat: the generated valid body satisfies a nested object's `.refine()` over optional fields (exactly one of `email` / `username`), via the new `generate_valid_object`, which tries each optional field alone before filling them cumulatively, so an optional field the refine doesn't need (an `acting`) stays out; `generate_input_test_cases` / `generate_rpc_params_test_cases` take `{base?, label?}` to seed the cases from a valid body, and `describe_spine_cross_suites`'s `rpc_input_overrides` now seeds `rpc_adversarial` too (`input_overrides` on `describe_rpc_adversarial_cross_tests` and `describe_rpc_attack_surface_tests`), and an `rpc_input_overrides` key naming no declared or live-mounted method throws at collection ([13c64cf](https://github.com/fuzdev/fuz_app/commit/13c64cf))

## 0.148.0

### Minor Changes

- break: `CellGetInput`, `CellFieldListInput` and `CellItemListInput` drop their top-level `.refine()`, so each is a plain `z.strictObject` that admits `{}` and, for the relation lists, both endpoints; their handlers refuse those requests as `invalid_params` carrying the declared reason (`cell_get_requires_id_or_path`, `cell_field_list_requires_source_or_target`, `cell_item_list_requires_parent_or_child`), as the Rust spine does, where the schema step used to answer a reason-less `invalid params`; the typed client keeps their input required — each carries `.meta({empty_input_handler_guarded: true})` (`SchemaFieldMeta`, read by `is_empty_input_handler_guarded` in `schema_meta.ts`, which a consumer sets on its own handler-guarded inputs), and `action_input_is_optional` (`actions/action_codegen.ts`) is the rule codegen emits `input?:` by, which an input-shape invariant test should read too (skipping the marked inputs); the key also appears in those inputs' generated JSON Schema, so a committed attack-surface snapshot listing them needs regenerating ([8525cb2](https://github.com/fuzdev/fuz_app/commit/8525cb2))
- break: the conformance table resolves methods off the declared surface — `live_rpc_endpoints` on `describe_conformance_table_tests` and `describe_differential_conformance_tests` (looked up after `rpc_endpoints`; `resolve_conformance_rpc_endpoints` builds the lookup list), and on `generate_rpc_auth_conformance_cases`, which now generates rows for the live-mounted methods the declared surface lacks and no longer skips `_testing_*` methods; `create_spine_live_rpc_endpoints` (`testing/cross_backend/full_spine_mount.ts`) is the spine binary's whole live mount as that value; `describe_actor_search_cross_tests` (`testing/cross_backend/actor_search.ts`) is removed and `describe_actor_lookup_cross_tests` keeps only its keeper round trip — their single-request rows are conformance rows now; `describe_cell_crud_cross_tests` pages `cell_list` (`limit` + `offset`, hidden rows never crowding a page), `describe_cell_relations_cross_tests` refuses an insert or move onto a taken item position (`cell_item_position_taken`), and `describe_cell_moderate_cross_tests` refuses moderating a cell with no governing root (`cell_not_a_contribution`) ([a539aa3](https://github.com/fuzdev/fuz_app/commit/a539aa3))
- feat: `generate_rpc_auth_conformance_cases` (`testing/cross_backend/conformance_rpc_auth.ts`) turns each declared RPC method's auth into conformance rows — anonymous → 401, each refused credential channel → 403 `credential_type_required`, a role-less session → 403 `insufficient_permissions` — so `describe_conformance_table_tests` checks every method's live gate on every backend; `ROLE_GRANT_OFFER_HISTORY_LIMIT_MAX` exports the `role_grant_offer_history` page cap ([643f862](https://github.com/fuzdev/fuz_app/commit/643f862))
- feat: the conformance runner gets a WebSocket leg — `ws` on `describe_conformance_table_tests` and `send_conformance_case`, and per backend on `describe_differential_conformance_tests`, sends each RPC case as a frame on a socket the principal opens (`is_ws_conformance_case` picks the cases a socket can carry); a case can bind `params.acting` at run time with the new optional `request.acting` (`ConformanceActingBinding`: `principal`, `extra_actor`, `keeper_actor`), and `generate_rpc_auth_conformance_cases` binds it to the principal's actor on actor-bound methods, so the generated rows hold for a keeper seeded with `extra_actors`; the cross-process fixture's `create_account` acts as the keeper's bootstrap actor, so it works for a multi-actor keeper too; `create_test_extra_actor` (`testing/db_entities.ts`) stamps `created_at` from `clock_timestamp()` and seeds `extra_actors` in `_testing_reset` and the in-process setup, so a multi-actor keeper's actors list bootstrap-first in insert order, as on the Rust spine; `describe_transport_composition_cross_tests` takes `multi_actor: {setup_test, xfail?}` for its multi-actor upgrade row (`transport_composition_multi_actor_cases`: no `?acting=` → 400 `actor_required`) ([0078be4](https://github.com/fuzdev/fuz_app/commit/0078be4))
- test: `describe_credential_deadline_cross_tests` runs its cases concurrently under one `setup_test()` for the suite, each on its own account, so a backend waits out one credential deadline rather than one per case ([5d3f372](https://github.com/fuzdev/fuz_app/commit/5d3f372))
- fix: `describe_role_grant_participation_cross_tests` counts audit rows behind `_testing_drain_effects`, so its replay-writes-no-row cases can't pass vacuously — the suite now requires the backend to mount `_testing_drain_effects` (in-process: `create_testing_drain_effects_action` over an emitter built with `track_inflight: true`); new `testing/cross_backend/audit_cross_helpers.ts` (`cross_drain_effects`, `list_audit_events`) is the one drain-then-list read the cross suites share ([3e30022](https://github.com/fuzdev/fuz_app/commit/3e30022))
- feat: `rpc_max_body_bytes` on `describe_body_size_cross_tests`, `describe_body_size_smuggling_cross_tests` and `describe_transport_composition_cross_tests` (its RPC over-cap row) — the backend's request-body cap on its RPC path, default `SPINE_BODY_LIMIT_DEFAULT_BYTES`; `describe_spine_cross_suites` takes it once as `rpc_max_body_bytes`, and the WebSocket message cap once as `ws_max_message_bytes` (forwarded to `ws_round_trip`'s `max_message_bytes`) ([039287f](https://github.com/fuzdev/fuz_app/commit/039287f))
- break: the cross-backend family defaults no longer carry mount flags — `ts_default_capabilities` and `rust_default_capabilities` are `FamilyDefaultCapabilities` (`account_lifecycle`, `account_status`, `ws_handshake_pipelining`, `ws_refusal_body`), and `capabilities` is required on `make_default_ts_backend_config` / `make_default_rust_backend_config`; a backend config states every `MountFlag` (`ws`, `sse`, `cell_crud`, `cell_relations`, `cell_gated_create`, `fact_serving`, `fact_serving_admin_hash`, `ready`, `peer_request`, `ws_account_actions`, `ws_role_gated`), and the typecheck names any it leaves out — `{...rust_default_capabilities, ready: true}` becomes `{...rust_default_capabilities, ws: true, sse: false, cell_crud: false, cell_relations: false, cell_gated_create: false, fact_serving: false, fact_serving_admin_hash: false, ready: true, peer_request: false, ws_account_actions: false, ws_role_gated: false}` ([75f8fdb](https://github.com/fuzdev/fuz_app/commit/75f8fdb))
- feat: `prepare_cargo_binary` builds a Rust test binary before its backend spawns, and `create_cross_backend_global_setup` takes it as a `before_spawn` hook ([0dd000f](https://github.com/fuzdev/fuz_app/commit/0dd000f))

  - adds `testing/cross_backend/cargo_binary.ts`: `prepare_cargo_binary({workspace_dir, package, bin?, profile?})` runs `cargo build -p <package> --bin <bin> --profile <profile>` with its output shown (a failed build throws) unless `FUZ_TESTING_NO_REBUILD` is `1` / `true`, and returns the binary's path; `resolve_cargo_binary_path(options)` gives the path alone, from the `target_directory` `cargo metadata` reports, for a config's `start_command`; also `to_cargo_binary_path`, `to_cargo_profile_dir`, `NO_REBUILD_ENV`, `is_no_rebuild_requested`
  - `create_cross_backend_global_setup` takes `before_spawn`, hooks by backend name run for the selected backend before its config is built; a key naming no config throws; an optional second argument (`CrossBackendGlobalSetupDeps`) swaps the database creator and the spawn
  - a config spawning `cargo run` can spawn the built binary instead, so a cold build no longer runs inside the startup window with its output hidden

- break: `describe_cell_moderate_cross_tests` moves from `testing/cross_backend/cell_gated_create.ts` to its own `testing/cross_backend/cell_moderate.ts`; the space policy both suites build on is `TEST_SPACE_POLICY` in `testing/cross_backend/test_cell_gated_create_authorize.ts` ([ec7ab08](https://github.com/fuzdev/fuz_app/commit/ec7ab08))
- feat: `rust_spine_stub_backend_config` and the `ts_spine_*_backend_config` presets take a `name` option (the spawn's label and its directory under `os.tmpdir()`), so two backends of one preset can run at once, and `spawn_backend` logs one `spawn_backend(<name>): healthy in <ms>` line per spawn; `spawn_backend` also tears its backends down on `SIGHUP` as on `SIGINT` / `SIGTERM`, so a closed terminal no longer strands them on their ports ([4fc2fbb](https://github.com/fuzdev/fuz_app/commit/4fc2fbb))
- break: `testing/cross_backend/cell_cross_helpers.ts` is `testing/cross_backend/cross_rpc.ts` — `cross_rpc_call`, `error_reason`, `expect_output` and `RpcResult` move there unchanged, as most of their callers are not cell suites; a `cross_rpc_call` reply that is no JSON object now throws naming the method, the HTTP status and the body's head, where it threw a bare JSON parse error ([9373d82](https://github.com/fuzdev/fuz_app/commit/9373d82))
- break: the cross-backend config builders set the spawned binary's `HOST` to `127.0.0.1` (`DEFAULT_TEST_BACKEND_HOST`) instead of `localhost`, which can resolve to `::1`; `create_cross_backend_global_setup` can create each backend's Postgres database ([5688d30](https://github.com/fuzdev/fuz_app/commit/5688d30))

  - `make_default_ts_backend_config` and `make_default_rust_backend_config` default the `HOST` env to `DEFAULT_TEST_BACKEND_HOST`; `base_url` stays `http://localhost:<port>`. What changes is the address a binary reading `HOST` binds: a backend that relied on the `localhost` default sets `HOST: 'localhost'` in `extra_env` (no known consumer does — the ones overriding it to `127.0.0.1` can drop the override, and zzz's binary doesn't read `HOST`)
  - both builders take `daemon_token_dir_env`, the name of the env var the binary reads its daemon-token directory from, and set it to the `{dir}` whose `{dir}/run/daemon_token` is the bootstrap's `daemon_token_path`, the file `spawn_backend` reads (`to_daemon_token_dir`; a path in another layout throws) — replacing a `<APP>_DAEMON_TOKEN_DIR: paths.root` entry in `extra_env`
  - `create_cross_backend_global_setup` takes `ensure_databases`: given `true`, the database the selected config's `postgres:` `env.DATABASE_URL` names is created on the server it names when missing (idempotent `createdb`), so the manual `createdb` step goes
  - adds `testing/cross_backend/postgres_database.ts`: `ensure_database` (a `createdb` failure other than the database already existing is reported with its stderr, never thrown), `ensure_database_for_url`, `is_createdb_already_exists`, `EnsureDatabaseDeps`, `with_database_name`, `to_maintenance_database_url`, `redact_database_url`, `is_postgres_url`, `POSTGRES_URL_PROTOCOLS`

- feat: `describe_differential_conformance_tests` (`testing/cross_backend/differential.ts`) sends the same conformance cases to two backends and asserts their normalized responses equal, with a self-cleaning `KnownDivergence` ledger for tracked differences (`check_known_divergence_ledger` checks one against a case list — an entry matching no case, and every `case_name` or `method` an entry lists that no case carries or sends); `normalize_differential_response` and `diff_differential_responses` (`testing/cross_backend/differential_normalize.ts`) are the positional-placeholder normalizer and its path-level diff; `send_conformance_case` exports the table runner's send half, and `rpc_call_raw` / `parse_rpc_call_result` split `rpc_call` into the unparsed send and the envelope parse ([a047d02](https://github.com/fuzdev/fuz_app/commit/a047d02))
- break: `BackendShapeNotes` and its `in_process_shape_notes` / `ts_default_shape_notes` / `rust_default_shape_notes` records are removed — no suite or consumer read them ([20944bf](https://github.com/fuzdev/fuz_app/commit/20944bf))
- break: the `fact_serving` capability splits in two — `fact_serving` is the cell-gated fact route and `_testing_put_fact`, and the new `fact_serving_admin_hash` is the admin-only bare-hash route `GET /api/facts/:hash`; both are `MountFlag`s, so every backend config states the new one ([86f0661](https://github.com/fuzdev/fuz_app/commit/86f0661))

  - a backend serving both routes adds `fact_serving_admin_hash: true`; one serving only the cell-gated route states `fact_serving: true, fact_serving_admin_hash: false` and now runs the cell-gated fact-serving cases and `describe_cell_ref_admission_cross_tests` under its own capabilities, with no per-file `fact_serving: true` override
  - the bare-hash cases of `describe_fact_serving_cross_tests` gate on both flags, and those of `describe_query_shape_cross_tests` and `describe_token_scope_surface_cross_tests` on `fact_serving_admin_hash`
  - the fact-serving suite's foreign-URL case is two, one per route: `an external_url naming another fact's file is a masked 404 on the cell route` and `… on the bare-hash route`

- break: the cross-backend fixture names one account shape — `TestAccountFixture` and `ExtraAccountFixture` are gone, `fixture.create_account` and `fixture.extra_accounts` hand out `TestAccount` (`testing/app_server.ts`); `build_extra_account_fixture` is `to_test_account`, which the cross-process `create_account` now builds through too; `TestFixtureBase` is folded into `TestFixture` ([c4d5412](https://github.com/fuzdev/fuz_app/commit/c4d5412))
- feat: `testing/transports/raw_http.ts` exports `raw_http_header_lines`, `raw_http_parse_json` and `RAW_HTTP_READ_TIMEOUT_MS`, and `testing/cross_backend/spine_surface_constants.ts` exports `SPINE_BODY_LIMIT_DEFAULT_BYTES`, replacing the copies the raw-socket cross suites each kept ([c4f8e4f](https://github.com/fuzdev/fuz_app/commit/c4f8e4f))
- feat: `create_rust_spine_consumer_surface_spec` builds a Rust spine consumer's declared cross-suite surface from its own action specs ([c835fe9](https://github.com/fuzdev/fuz_app/commit/c835fe9))

  - adds `testing/cross_backend/rust_spine_consumer_surface.ts`: `create_rust_spine_consumer_surface_spec({session_options, domain_action_specs, extra_rpc_actions?, roles?, exclude_methods?, rpc_path?, host_gate?})`, on `create_test_app_surface_spec` — `/health`, the account routes the Rust `account_router` mounts, signup, bootstrap as a `surface_only` shape, the daemon-token layer, the `host_validation` layer when `host_gate` says the server turns on the spine's opt-in host gate, and one RPC endpoint with the standard actions, the extras and the request-response, non-protocol domain specs
  - `create_rust_spine_consumer_rpc_endpoints(options)` is that RPC endpoint on its own, for `describe_spine_cross_suites`'s `rpc_endpoints`
  - `ACCOUNT_ROUTER_PATHS` (`/status`, `/login`, `/logout`, `/password`) is the allowlist the account routes come from, so the TS-only `/verify` is never declared for a Rust backend

- feat: `testing/cross_backend/spine_surface_constants.ts` adds `SPINE_WS_PATH`, `SPINE_ACCOUNT_PATH_PREFIX` and the `SPINE_ACCOUNT_{LOGIN,LOGOUT,PASSWORD,STATUS,SIGNUP,BOOTSTRAP}_PATH` routes, which the cross suites' RPC, WebSocket, audit-stream and account-route defaults now read (`/health` and the admin, fact and cell routes stay literals); `default_cross_process_setup` takes `signup_path` / `login_path` for the routes `fixture.create_account` mints through (defaults unchanged) ([9fecccd](https://github.com/fuzdev/fuz_app/commit/9fecccd))
- feat: `describe_spine_cross_suites` runs every shipped single-backend cross suite against one spawned backend in one call; `inject_backend_handle` reads the provided handle with no `ProvidedContext` augmentation of your own ([0afcfa6](https://github.com/fuzdev/fuz_app/commit/0afcfa6))

  - adds `describe_spine_cross_suites(handle, options)` (`testing/cross_backend/spine_suites.ts`): each suite's options built from the handle and its `setup_test` seeded as it needs, each gating its cases on the backend's capabilities; options are the declared surface (`surface_source`, `session_options`, `rpc_endpoints`, `roles`), a base `setup`, and the standard bundle's `rpc_success_fixtures` / `rpc_skip_methods` / `rpc_input_overrides`
  - `exclude` names a suite with a required reason, shown in the run as a skipped test; an empty reason, an unknown suite name, or a suite both excluded and overridden throws
  - `overrides` (`SuiteOverrides`, one `SuiteOverride` per suite) is a shallow merge over the derived options, typed by `SuiteOptionsMap`, or a function of the derived options returning the patch; a required option the merge leaves `undefined`, or an input the handle doesn't carry and no override gives, throws naming the suite and key
  - `SUITE_NAMES` / `SuiteName` is the closed registry of the suites the call runs; `STANDALONE_CROSS_SUITES` (keyed by `StandaloneSuiteName`) the suites left out, with why — the differential, `login_security`, `ws_action_rate_limit`, the conformance runner
  - `to_cross_suite_options(handle)` gives the paths, cookie name and capabilities a handle's config supplies, for a suite called on its own
  - adds `testing/cross_backend/provided_context.ts`: declares `backend_handle` and `parity_handle_a` / `parity_handle_b` on vitest's `ProvidedContext`, read with `inject_backend_handle()` / `inject_parity_handles()` (`InjectedParityHandles`), so a consumer's own augmentation for those keys can go

- feat: the role-shaped cross suites take their role as an option, so a backend with only the builtin roles can run them ([af2fc38](https://github.com/fuzdev/fuz_app/commit/af2fc38))

  - `describe_cell_grant_role_cross_tests` takes `role` (default `CELL_EDITOR_ROLE`), which the `CELL_ROLE_HOLDER_USERNAME` holder must hold; `ROLE_ADMIN` throws, since an admin reaches every cell whatever its grants, and `ROLE_KEEPER` serves a backend with only the builtins; its options type is `CellGrantRoleCrossTestOptions`
  - `describe_role_grant_offer_lifecycle_cross_tests` and `describe_role_grant_participation_cross_tests` take `role` (default `SPINE_PARTICIPANT_ROLE`, any admin-grantable role — `ROLE_ADMIN` for the builtins); the participation suite also takes `scope_kind` for its scoped-assign case (default `'space'`, `null` for a builtin role, `null` skips the case); `RoleGrantOfferLifecycleCrossTestOptions` is an interface over `RpcPathCrossSuiteOptions`
  - `describe_spine_cross_suites` takes `suite_roles` (`SpineSuiteRoles`: `cell_grant`, `conferral`) and seeds `cell_grant_role`'s holder with the role it names

- test: the cross suites need a cross project with a 30 s `testTimeout` / `hookTimeout`, which `make_cross_backend_project` sets — the connection-cap, outbound-overflow and role-grammar suites drop their own 30 s `describe` timeout and take the project's ([e87714c](https://github.com/fuzdev/fuz_app/commit/e87714c))
- feat: the socket-opening cross suites take `ws_account_roles`, and `describe_spine_cross_suites` derives it from one `ws_required_roles` ([aa2e87e](https://github.com/fuzdev/fuz_app/commit/aa2e87e))

  - `describe_credential_deadline_cross_tests`, `describe_session_cap_cross_tests` and `describe_cross_process_ws_tests` take `ws_account_roles`, the roles each account they open a socket for is created with — for a backend whose WS upgrade requires a role, where a roleless account's upgrade is refused; each must be admin-grantable
  - `describe_spine_cross_suites` takes `ws_required_roles` and passes it to those three as `ws_account_roles` and to `role_grant_offer_notification_ws` as its `ws_required_roles`, so an admin-gated backend no longer drops their socket cases (`ws: false`, no `ws`, no `rpc_path`) to keep them green

- feat: `WsEndpointTarget` (`testing/cross_backend/ws_endpoint.ts`, `{base_url, ws_path, origin?}`) is the endpoint shape the socket-driving cross suites' options extend (the session-cap and testing-backdoor suites' optional `ws` included), so the suites that took no `origin` accept one, and the conformance table's and the differential's `ws` take it; `open_session_ws(target, account, {admitted, ...})` and `to_session_cookie` open a socket on an account's session cookie ([d84cd25](https://github.com/fuzdev/fuz_app/commit/d84cd25))
- break: shipped cross suites parse audit metadata against its event's schema and drive more verbs ([4ae9374](https://github.com/fuzdev/fuz_app/commit/4ae9374))

  - `list_audit_events` (`testing/cross_backend/audit_cross_helpers.ts`) and the audit reads of `describe_standard_admin_integration_tests` parse every row's `metadata` against `audit_metadata_schemas[event_type]` as declared, through the new `assert_audit_event_metadata` (`testing/audit_drift_guard.ts`): a mistyped, `null`, or missing field fails the read; a key the event doesn't declare passes, and consumer-registered event types pass unexamined. A backend whose metadata drifts from its event's schema now turns these suites red
  - `assert_audit_event_metadata(event, {reject_unknown_keys: true})` also refuses undeclared keys; the setups take `reject_unknown_audit_metadata_keys` (`default_cross_process_setup`, `default_in_process_setup`, `default_in_process_suite_options`), exposed on the fixture, which every reader above passes through — for a spine's own suite, where no consumer adds fields; `assert_audit_metadata_fields` (`audit_cross_helpers.ts`) checks a row's metadata values field by field, comparing the whole object only under that flag
  - the admin suite's completeness test also drives `account_token_revoke`, `account_session_revoke`, `invite_create` + `invite_delete`, and `app_settings_update`, expecting their audit rows; a step whose actions the surface doesn't mount is skipped
  - `describe_account_lifecycle_cross_tests` reads the `account_delete`, `account_undelete` and `account_purge` success rows, each snapshotting the target's username, and the refused undelete's `outcome=failure` row naming the probed id
  - `describe_role_grant_offer_notification_ws_tests` opens a third account's socket in every case and fails when it receives anything but the answers to its own requests
  - adds `describe_role_grant_offer_lifecycle_cross_tests` (`testing/cross_backend/role_grant_offer_lifecycle.ts`): a decline or retract by a non-party → 404 identical to a missing offer, a decided offer → 400 `role_grant_offer_terminal`, and one audit row per success, none per refusal

- feat: `unrouted_status` on `describe_origin_scope_cross_tests` — the status the backend's fallback answers an unrouted `GET` past the origin check, default `404`, `200` for a backend serving an SPA shell; the absent-`Origin` unrouted case is renamed to `an absent Origin on an unrouted path → passes to the fallback (<status>)` ([039287f](https://github.com/fuzdev/fuz_app/commit/039287f))
- break: the RPC and WS role gate's 403 answers the message `forbidden`, as the Rust spine and the dispatcher's other authority gates do, instead of `requires role: <roles>`; the roles stay in `error.data.required_roles` beside `reason: 'insufficient_permissions'` ([a534fbb](https://github.com/fuzdev/fuz_app/commit/a534fbb))
- break: `describe_rpc_adversarial_cross_tests` sends the RPC attack-surface cases to a spawned backend; the input generators move to a hono-free module ([2a3b893](https://github.com/fuzdev/fuz_app/commit/2a3b893))

  - `generate_input_test_cases`, `generate_params_test_cases` and `generate_query_test_cases` move from `testing/adversarial_input.ts` to the hono-free `testing/adversarial_input_cases.ts`, with their `InputTestCase` / `ParamsTestCase` / `QueryTestCase` types
  - `testing/cross_backend/conformance_table.ts` exports its principal resolver as `resolve_conformance_principal`, with `ResolvedConformancePrincipal`
  - the in-process envelope group of `describe_rpc_attack_surface_tests` sends each case as an authorized caller and pins the echoed `id` and `data.reason`; `GET` non-object params now expects `invalid_params`, on every read
  - adds `describe_rpc_adversarial_cross_tests` (`testing/cross_backend/rpc_adversarial.ts`): the malformed-envelope and generated invalid-params cases sent as a principal each method admits, pinning status, code, echoed `id` and `data.reason` — including non-object `GET` params on every read, and that an anonymous `GET` of a mutating method and an anonymous batch are `invalid_request` while an anonymous `GET` with non-object params is the 401
  - `xfail_params` (`RpcParamsXfail`) marks named params cases of one method `xfail_until` for a backend known to diverge
  - the shared cases are data in the new hono-free `testing/rpc_envelope_cases.ts` (`create_rpc_envelope_cases`, `RpcEnvelopeCase`, `RPC_NON_OBJECT_PARAMS`, `to_rpc_envelope_request`, `assert_rpc_envelope_refusal`, `rpc_get_side_effects_reason`, `RPC_ENVELOPE_PROBE_ID`, `generate_rpc_params_test_cases`)
  - exports `RUST_SPINE_STUB_DEFAULT_NAME`, the stub preset's default name

- feat: `describe_rpc_adversarial_cross_tests` takes `live_rpc_endpoints` (resolved), running its envelope cases and a params test per method over the methods the endpoint live-mounts beyond the declared surface, `_testing_*` backdoors included (sent with the keeper's daemon token), and `describe_spine_cross_suites` forwards a `live_rpc_endpoints` option to it ([235f8f9](https://github.com/fuzdev/fuz_app/commit/235f8f9))
- fix: `create_rpc_envelope_cases` pins its anonymous non-object `GET` params ordering case on a read that requires an identity, no longer on an identity-optional read whose anonymous caller is admitted; `generate_valid_value` picks a number inside the schema's bounds (`.negative()`, `.min(n)`) instead of always `1` ([dcc6718](https://github.com/fuzdev/fuz_app/commit/dcc6718))
- break: `describe_rpc_round_trip_tests` and `describe_round_trip_validation` fail a 401 to any non-public call that reads `authentication_required` or names no reason (`is_unauthenticated_refusal` in `testing/integration_helpers.ts`), naming the method or route and the principal it called as — the call carried a credential its auth admits, so such a 401 means that credential stopped working, which used to pass as a refusal and left every later call's coverage vacuous; a handler's own 401 reason on an authenticated call (`invalid_credentials`) still passes; the principal choice is shared by both suites (`pick_auth_principal` / `to_principal_headers`, `AuthPrincipal`; `pick_rpc_auth` and `assert_rpc_authenticated` in `testing/rpc_round_trip.ts`) ([ae026a2](https://github.com/fuzdev/fuz_app/commit/ae026a2))
- break: the RPC and REST round-trips call each side-effecting method or non-`GET` route they would call as the authed account on a fresh account of its own (`round_trip_uses_fresh_account` in `testing/integration_helpers.ts`), so a self-targeting call — `account_delete` with no `account_id`, `account_session_revoke_all`, a logout — no longer ends the shared account's credential and turns every later account call into a 401; those calls now reach their handlers with a live caller, so a crash on their success path (an unmapped 500) goes red where it used to hide behind the 401 ([ae026a2](https://github.com/fuzdev/fuz_app/commit/ae026a2))
- break: `describe_rpc_round_trip_tests` fails a method that crashes on generated params, and success-fixture factories return `{params, headers?}` ([0b6af99](https://github.com/fuzdev/fuz_app/commit/0b6af99))

  - a refusal fails when it is HTTP 500, the JSON-RPC `internal_error` code (-32603), or a ≥500 with no JSON-RPC error envelope, naming the method, status, code and message; a ≥500 carrying a declared code (`service_unavailable`, `timeout`, a consumer's code mapped to a status other than 500) still passes
  - `success_fixtures` factories return `RpcSuccessFixtureCase` (`{params, headers?}`) in place of the bare params; `headers` replaces the suite-picked identity
  - `describe_standard_tests` and `describe_standard_cross_process_tests` take `rpc_skip_methods`, `rpc_input_overrides` and `rpc_success_fixtures`, forwarded to the round-trip
  - adds `create_spine_rpc_success_fixtures()` (`testing/cross_backend/rpc_success_fixtures.ts`), success fixtures for the standard spine methods that act on an existing row: token and session revoke, invite delete, role grant revoke, offer accept / decline / retract

- fix: `spawn_backend` refuses a `base_url` whose port already accepts connections, deletes a stale daemon-token file before spawning, bounds each health probe by a request timeout, keeps a bounded stderr tail, reports an early exit's code or signal, logs an unexpected exit after startup, and tears down the child's whole process group even once the child itself has exited; new `is_port_accepting` and `create_output_tail` ([320dbdd](https://github.com/fuzdev/fuz_app/commit/320dbdd))
- fix: the full spine mount's `_testing_reset` (`build_full_spine_rpc_actions`) empties the cell and fact tables too, so a cross-backend test no longer sees the cells and facts a previous test left ([a45a93e](https://github.com/fuzdev/fuz_app/commit/a45a93e))
- chore: upgrade fuz_css 0.71.1 ([0184dfc](https://github.com/fuzdev/fuz_app/commit/0184dfc))

## 0.147.0

### Minor Changes

- **breaking** fix: `bootstrap_account` compares the token with the token file's raw bytes less one optional trailing LF, the Rust spine's rule ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - the file is no longer trimmed: a token file holding `tok\r\n`, `tok  \n`, two trailing newlines, or a leading newline now refuses `tok` with `invalid_token`; write the token exactly, with at most one trailing LF

- fix: the disk CAS renames a verified temp over an existing file, so a repeat put heals a corrupt one ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - applies to `put` (oversize bodies) and `put_stream`; `stream_fact_to_disk` and `write_fact_bytes_to_disk` no longer take `stat` in their deps

- **breaking** feat: `PgFactStore.put` records only the refs a put declares ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - JSON content (`content_type: 'application/json'`) is no longer scanned for fact hashes when `refs` is omitted; pass `refs` explicitly, as `put_stream` and the Rust spine already required

- **breaking** feat: the fact streaming path hashes BLAKE3 only ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - `PgFactStore.put_stream` returns `{hash, size}` (the `@fuzdev/fuz_util` `PutStreamOutcome`), and `StreamFactToDiskResult` drops `sha256`
  - requires the `@fuzdev/fuz_util` release whose `PutStreamOutcome` drops `sha256`

- **breaking** fix: fact serving refuses an `external_url` that is not the requested hash's own address ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - both serve routes answer the masked 404, with an error log, for a row whose well-formed `file:<shard>/<rest>` URL names another fact's file, so another fact's bytes never serve under a hash; `PgFactStore.get` refuses it the same way before reading the file. Twin of the Rust spine
  - new `file_fact_url_addresses(parsed, hash)` in `db/file_fact_url.ts`
  - `is_file_fact_url` is removed: a shape check alone doesn't bind a URL to its hash; call `parse_file_fact_url` then `file_fact_url_addresses`

- **breaking** chore: peer '@fuzdev/fuz_util' `>=0.78.0`, the first whose `PutStreamOutcome` drops `sha256` ([a41945c](https://github.com/fuzdev/fuz_app/commit/a41945c))
- **breaking** fix: `create_keyring` validates its keys and decodes cookie signatures strictly ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - `create_keyring(value)` returns `{ok: true, keyring}` or `{ok: false, errors}` and refuses a value with no key or any key shorter than 32 characters, the Rust spine's `Keyring::new` rule; it was unvalidated and returned `Keyring | null`
  - `create_validated_keyring` and `ValidatedKeyringResult` are removed: call `create_keyring` (type `CreateKeyringResult`); `validate_keyring` stays
  - a cookie signature must be the exact padded standard base64 of the 32-byte MAC (43 characters then one `=`, no whitespace, no non-zero trailing bits), as on the Rust spine; `atob`'s other spellings of the same MAC no longer verify
  - a session cookie whose `expires_at` is all digits but past `u64::MAX` no longer parses, as on the Rust spine
  - add `describe_session_cookie_codec_cross_tests` (`testing/cross_backend/session_cookie_codec.ts`), a cross-backend suite that signs cookie variants with the backend's keyring and asserts each spine accepts one spelling

- test: cross-backend harness pins the fact URL binding and gains a pre-bootstrap hook ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

  - `_testing_put_fact` takes an optional `external_url`, writing a bare external row naming that URL verbatim; a backend's Rust binary needs the `fuz_testing` spec that takes the same key for the new fact case to pass
  - `describe_fact_serving_cross_tests` requires a row whose `external_url` names another hash's file answered as the masked 404 on the cell-scoped and the bare-hash read; `CrossPutFactInput` gains `external_url`
  - `bootstrap_backend(config, {before_bootstrap?})` runs a hook after the binary is up and before the keeper bootstrap, the one window where the bootstrap route still answers on the token

- fix: `verify_dummy` verifies against a precomputed PHC string (the Rust spine's `DUMMY_HASH`), so the first account-lookup miss costs no extra hash ([d1924c4](https://github.com/fuzdev/fuz_app/commit/d1924c4))

## 0.146.1

### Patch Changes

- fix: `Datatable` reads the `--shade_00` and `--border_width` fuz_css tokens without redundant fallbacks, so svelte-docinfo no longer lists them as its styling API ([5c24736](https://github.com/fuzdev/fuz_app/commit/5c24736))

## 0.146.0

### Minor Changes

- **breaking** fix: a scope-narrowed API token is answered as anonymous on the account status and cell fact reads, and refused the `/verify` probe ([1adf212](https://github.com/fuzdev/fuz_app/commit/1adf212))

  - `GET /api/account/verify` declares `required_scope: 'surface:account_verify'` (a new `TOKEN_SURFACES` entry, TS spine only): a narrowed token gets 403 `token_scope_required`, so it no longer passes an nginx `auth_request` gate as its account
  - `GET /api/account/status` answers a narrowed token as the anonymous caller — 401 with the bootstrap flag, byte for byte — instead of returning the account, as the Rust spine now does
  - `GET /api/cells/:cell_id/facts/:hash` resolves a narrowed token to the anonymous caller, as the Rust spine already did: it reads public cells' facts only, never a private cell its account can view; use a full-scope token or a session for those
  - new `get_public_account_id(c)` (`auth/request_context.ts`) is that downgrade as one call — the account id, or `null` for an anonymous caller or a narrowed token; the status and cell fact routes read the credential through it, and a consumer's own `reads_credential` route should too, so a narrowed token is answered as anonymous there (the RPC endpoint excepted — its dispatcher gates each method)
  - regenerate a committed attack-surface snapshot (the `/verify` route's `auth` gains `required_scope` and its description names the 403, and the `TokenCreateInput.scope` description changes), and add `surface:account_verify` to a token-surface census that lists the spine's declared surfaces
  - `describe_token_scope_surface_cross_tests` pins the status answer (with `capabilities.account_status`) and `describe_fact_serving_cross_tests` the fact downgrade (with `capabilities.fact_serving`)

- test: shipped cross-backend suites pin the revocation closes, fact headers, creation-username padding, and malformed JSON bodies ([1109d98](https://github.com/fuzdev/fuz_app/commit/1109d98))

  - `describe_cross_process_ws_tests` (with `rpc_path`) requires a second account's socket closed with `WS_CLOSE_SESSION_REVOKED` and its reason on `account_token_revoke` (that token's bearer socket only), `admin_token_revoke_all`, `POST /logout`, `POST /password`, `account_purge` (also gated on `capabilities.account_lifecycle`), and a token the per-account cap evicts; bearer sockets open with no `Origin`. New options `logout_path` / `password_path` (default `/api/account/logout` / `/api/account/password`) and `max_tokens` (default `DEFAULT_MAX_TOKENS`, `null` skips the cap case)
  - the session revoke-all, account delete, and self-revocation closes now also require `WS_CLOSE_SESSION_REVOKED_REASON` (session revoke-all used to accept any close)
  - `describe_cross_process_sse_tests` (with `rpc_path`) requires a second admin's stream closed on `admin_token_revoke_all`, `POST /logout`, `POST /password`, and `account_purge` (also gated on `capabilities.account_lifecycle`); it takes the same `logout_path` / `password_path`
  - both suites drive those account-wide revocations from one table, `create_account_revocations` in the new `testing/cross_backend/revocation_drivers.ts`, which also exports the drivers `cross_post_as`, `cross_admin_token_revoke_all`, and `cross_account_purge`
  - `describe_fact_serving_cross_tests` requires a served fact's `X-Content-Type-Options`, `Content-Security-Policy`, and `Cache-Control: private, max-age=300` on the cell-scoped and the admin bare-hash read (a `text/html` fact there), and a bodiless masked 404; `FACT_CACHE_CONTROL` is exported from `server/fact_security_headers.ts` beside the two hardening values
  - `describe_identity_parity_cross_tests` requires a padded creation username refused 400 at signup and at bootstrap — at bootstrap ahead of the window check, so after bootstrap completed too — and the login trim set of JS `trim` (U+FEFF trimmed, U+0085 not); new `bootstrap_path` option (default `/api/account/bootstrap`, `null` for a surface without the route)
  - `describe_identity_parity_cross_tests` also requires an unparseable (`{`) or non-object (`[]`) JSON body answered 400 `{"error": "invalid_json_body"}` and nothing else on login, signup, bootstrap, and the password change with a session (an anonymous one still 401); new `password_path` option (default `/api/account/password`, `null` skips). A Rust spine backend passes only once it includes the spine's matching JSON body-parse fix

- **breaking** test: remove `BackendCapabilities.ws_self_revocation_reply` ([3500904](https://github.com/fuzdev/fuz_app/commit/3500904))

  - the Rust spine now answers a socket's self-revoking request before the revocation close, so the self-revocation case of `describe_cross_process_ws_tests` requires the reply, then `WS_CLOSE_SESSION_REVOKED`, on every backend
  - drop the field from capability presets; a Rust backend running the case (`ws_account_actions: true`) needs a spine with the reply-first fix

- **breaking** fix: `create_x_accel_config` refuses more nginx configs at boot, matching the Rust `XAccelConfig` ([64f9c48](https://github.com/fuzdev/fuz_app/commit/64f9c48))

  - the redirect prefix must end in exactly one `/` (`/_facts/`, not `/_facts` or `/_facts//`)
  - a location must sit exactly at the prefix (`/_facts` or `/_facts/`); one only below it, `/_facts//` included, no longer satisfies the check — nginx compares location paths byte for byte
  - the facts location may set `X-Content-Type-Options` and `Content-Security-Policy` only with their required lines: another `add_header` for either name, in any case, is refused
  - `ssi` with any value but `off` is refused anywhere in the config, and `more_set_headers` / `more_clear_headers` everywhere except inside a location that doesn't serve the prefix
  - blocks nested more than 64 deep are refused as a parse error instead of throwing `RangeError`
  - `validate_facts_internal_location` reports the same errors
  - the `FUZ_FACTS_X_ACCEL_REDIRECT_PREFIX` env description says the prefix ends in `/`

- **breaking** fix: the `X-Forwarded-For` walk stops at the first malformed entry ([3a2136b](https://github.com/fuzdev/fuz_app/commit/3a2136b))

  - `resolve_client_ip` still walks right to left past trusted proxies, but an entry that fails `validate_ip_strict` (`ip:port`, `[v6]:port`, `unknown`, `unix:`) now ends the walk with `undefined`, so `create_proxy_middleware` takes the connection IP as the client IP — for rate limits and audit rows alike. It used to skip the entry and walk on into client-written ones, and a malformed entry left of only trusted ones resolved to the leftmost trusted entry
  - behind a proxy that appends anything but a bare IP, every client now shares the proxy's rate-limit bucket and audit rows record the proxy's address; have it append bare IPs (nginx's `$remote_addr` does)
  - `describe_login_security_cross_tests` gains the case: after one forwarded IP is exhausted, a chain with that IP left of an `ip:port` entry answers 401, and its audit row carries the connection IP

## 0.145.0

### Minor Changes

- **breaking** fix: peer '@fuzdev/pglet-wasm' `>=0.1.2`, whose server-runtime `transaction()` queues a concurrent top-level call instead of rejecting it — concurrent fact puts on pglet no longer fail ([ed6bb36](https://github.com/fuzdev/fuz_app/commit/ed6bb36))
- **breaking** fix: `create_x_accel_config` tokenizes the nginx config as nginx does and refuses a config that passed before unless every location serving the facts prefix is a `location ^~` directly in a `server` block, holds only simple directives (no nested block, no `include`), and carries `internal;` plus `add_header X-Content-Type-Options "nosniff" always;` and `add_header Content-Security-Policy "default-src 'none'; sandbox" always;`; an `=` or regex location over the prefix is refused. New `server/fact_security_headers.ts` exports `FACT_X_CONTENT_TYPE_OPTIONS`, `FACT_CONTENT_SECURITY_POLICY`, `FACT_SECURITY_HEADERS`, and `fact_security_header_directives` ([7495c78](https://github.com/fuzdev/fuz_app/commit/7495c78))

### Patch Changes

- fix: the orphan-fact queries keep a fact any holder put within the `older_than` window, and `query_put_fact_holder` refreshes a repeat put's `created_at`, so a sweep between a deduplicated re-upload and its cell write no longer deletes the fact ([2302d1d](https://github.com/fuzdev/fuz_app/commit/2302d1d))

## 0.144.0

### Minor Changes

- break: cell fact refs are possession-gated; fact puts name a holder ([7735ac8](https://github.com/fuzdev/fuz_app/commit/7735ac8))

  - new `fuz_facts` migration `fact_holder` — `(actor_id → actor, hash → fact, created_at)`, both FKs `ON DELETE CASCADE`; `fuz_facts` is now frozen and append-only like `fuz_auth`, and must run after `fuz_auth` (`create_app_backend` already orders it so); deployed databases converge by running migrations, no re-bootstrap
  - `PgFactStore.put` / `put_stream` take a required `HeldFactPutOptions` (`FactPutOptions` plus `holder: Uuid | null`): an upload passes the acting actor, a seed or server-side import passes `null`; a named holder gets a `fact_holder` row on every put, a deduplicated one included, in one transaction with the fact row and its refs. `PgFactStore` no longer implements the `@fuzdev/fuz_util` `FactStore` (whose puts name no actor): it implements the new `HeldFactStore` — `FactStore`'s reads plus puts taking `HeldFactPutOptions` — and `AppDeps.fact_store` is typed `HeldFactStore`
  - `cell_create`, `cell_update`, and `cell_clone` refuse a non-admin write whose `data` introduces a fact ref its acting actor holds no `fact_holder` row for: 403 `forbidden`, message `cell data references a fact the caller does not hold`, `data: {reason: 'cell_ref_not_held'}` (`ERROR_CELL_REF_NOT_HELD`), the same answer for a stored and an unstored hash. Refs a cell already carries stay admitted through `cell_update`; each cloned row is checked against its own source row's refs, so a clone carries what its source carries; a global admin is not gated (a scoped `admin` is); a database without the fact chain refuses every new ref. The gate runs last, after the 404 masks, the validator, and the create policy
  - the admission reads the `data` the write stores — the `validate_data` output, not the raw input `authorize_create` sees
  - `cell.refs` derives from whole string values that are exactly a fact hash (`blake3:` + 64 lowercase hex) via the exported `derive_cell_refs` — a hash inside prose or markup is no longer a ref; JSON facts' `fact_ref` extraction is unchanged. Existing cells keep their stored `refs` until their next `data` write, which re-derives them by the exact grammar — a hash only in prose or markup stops being a ref (and stops pinning its fact against the orphan sweep)
  - `FACT_DROP_TABLES` now leads with `fact_holder` (`['fact_holder', 'memo', 'fact_ref', 'fact']`)
  - `_testing_put_fact` takes an optional `holder` (actor uuid), recorded like a real upload's; cross-backend suites whose non-admin accounts reference seeded facts pass it
  - adds `db/fact_holder_queries.ts` (`FactHolderRow`, `FACT_HOLDER_COLUMNS`, `query_put_fact_holder`, `query_fact_holder_table_exists`, `query_fact_holder_unheld`), `auth/cell_ref_admission.ts` (`require_new_refs_held`, `CELL_REF_NOT_HELD_MESSAGE`), `HeldFactStore` + `HeldFactPutOptions` (`db/fact_store.ts`), `ERROR_CELL_REF_NOT_HELD`, `derive_cell_refs` (`db/cell_queries.ts`), `PutFactInput` (`query_put_fact`'s input, now named), `FACT_HOLDER_SCHEMA`, `FACT_HOLDER_HASH_INDEX`, and the shared cross suite `describe_cell_ref_admission_cross_tests` with its `cross_put_fact` helper (`CrossPutFactInput`); `expected_schema.json` gains `fact_holder`

## 0.143.0

### Minor Changes

- break: `_testing_origin_check` moves to `testing/cross_backend/testing_origin_check.ts` ([aa5bfac](https://github.com/fuzdev/fuz_app/commit/aa5bfac))

  - `TestingOriginCheckInput`, `TestingOriginCheckOutput`, `run_testing_origin_check`, `testing_origin_check_action_spec`, and `create_testing_origin_check_action` move out of `testing/cross_backend/testing_reset_actions.ts`; import them from the new path
  - the new module is hono-free, so `origin_conformance.ts` no longer pulls the in-process app server and a consumer without `hono` can run the origin conformance table
  - exports `TESTING_ACTION_AUTH`, the shared `auth` of every `_testing_*` spec, from `testing/cross_backend/spine_surface_constants.ts`

### Patch Changes

- fix: `actions/perform_action.ts` loads without the optional `hono` peer ([aa5bfac](https://github.com/fuzdev/fuz_app/commit/aa5bfac))

  - `http/ip_canonical.ts` parses addresses itself instead of importing `hono/utils/ipaddr`; since 0.142.0 the dispatcher keys its IP limiter through `rate_limit_ip_key`, so a consumer without `hono` couldn't load the cross-process suites (`Could not resolve "hono/utils/ipaddr"`)
  - adds `parse_ipv4_bits` and `parse_ipv6_bits`, to the grammar of Rust's `IpAddr::from_str`; `canonicalize_ip` and `rate_limit_ip_key` answer as before

## 0.142.0

### Minor Changes

- break: `account_delete`'s self path is session-only ([8bd8a3d](https://github.com/fuzdev/fuz_app/commit/8bd8a3d))

  - a self-delete (`account_id` omitted or the caller's own) over an API token or a daemon token is refused with 403 `forbidden`, `data: {reason: 'credential_type_required', required_credential_types: ['session']}` — the dispatcher's own credential-gate refusal, byte for byte — before the keeper and last-admin guards run, so a leaked token can't end the account it belongs to (a keeper self-deleting over a token now hears `credential_type_required`, not `cannot_delete_keeper`)
  - the input `account_id` is lowercased before any comparison, so an own id in uppercase is the self path too (the `Uuid` schema admits either case and Postgres matches either)
  - an admin deleting another account still admits any credential; `account_delete_action_spec` declares no `credential_types`, so the gate is the handler's and does not show in the action manifest
  - adds `credential_type_required_error(required_credential_types)` in `actions/perform_action.ts`, the builder the dispatcher's credential gate and the handler share
  - the `account_lifecycle` cross-backend suite gains the case (a bearer self-delete → 403 with the session still live, the keeper's bearer deleting another account → 200, a session self-delete → 200), and the security conformance slate gains API-token and daemon-token self-delete rows in one equivalence group with the dispatcher's own session-only refusal

- fix: `cell_create` under a soft-deleted root answers 404 `cell_not_found` ([d152778](https://github.com/fuzdev/fuz_app/commit/d152778))

  - a contribution whose parent is live but whose governing root is missing or soft-deleted (soft delete doesn't cascade) is refused with the same 404 `cell_not_found` a missing parent gets, with or without `authorize_create` mounted; it used to be written with `root_id` pointing at the tombstone, and a mounted authorizer saw `root_data: null`
  - the root is now read on every contribution, not only when an authorizer is mounted, and `CellCreateAuthorizeInput.root_data` is non-null whenever `root_id` is — an authorizer is never consulted for a deleted root
  - the `cell_gated_create` cross-backend suite gains the case: a comment under a post whose space was deleted → 404, byte-identical to the missing-parent refusal

- break: `cell_grant_create` refuses a contribution that isn't approved ([d786712](https://github.com/fuzdev/fuz_app/commit/d786712))

  - a grant on a cell whose `moderation` doesn't admit an audience — pending, rejected, or any marker but `'approved'` — answers 403 `forbidden` with reason `cell_grant_unapproved` (new `ERROR_CELL_GRANT_UNAPPROVED` in `auth/cell_grant_action_specs.ts`), for the owner and a global admin alike, actor- and role-shaped; the read predicate wouldn't honor the grant until approval, so minting it would only stage access for later
  - the refusal comes right after the manage gate, so a non-manager still gets the 404 `cell_not_found` mask, and before the role-registry and owner-as-principal checks
  - the `cell_moderate` cross-backend suite gains the case: author and admin refused on a pending post, a non-manager masked, the same grants landing once the post is approved

- break: remove the never-written `cell_history` table and its `fuz_cell_history` namespace ([96cb6ab](https://github.com/fuzdev/fuz_app/commit/96cb6ab))

  - `db/cell_history_ddl.ts` is gone (`CELL_HISTORY_MIGRATION_NS`, `CELL_HISTORY_MIGRATIONS`, `CELL_HISTORY_MIGRATION_NAMESPACE`, `CELL_HISTORY_SCHEMA`, `CELL_HISTORY_INDEXES`, `CELL_HISTORY_DROP_TABLES`); drop it from `migration_namespaces`
  - the committed spine `expected_schema.json` loses `cell_history`, and both spines now record no `fuz_cell_history` row in `schema_version`
  - no migration drops the table from an existing database; to clean one up run `DROP TABLE IF EXISTS cell_history; DELETE FROM schema_version WHERE namespace = 'fuz_cell_history';` — a leftover tracker row is inert; a leftover table still carries its foreign key into `cell`, so drop it before any change that rewrites `cell`

- break: a pending or rejected contribution is readable through `can_view_cell` by its author and admins alone ([727cbb8](https://github.com/fuzdev/fuz_app/commit/727cbb8))

  - `can_view_cell`'s public and grant arms now also require the cell's `moderation` to admit an audience — unmoderated (`null`) or `'approved'`, an allowlist, so `'pending'`, `'rejected'`, and any other marker admit no one past the owner and a global admin; the owner and admin arms are unchanged. Before, an author could flip their own pending post public and every reader saw it, and a grant made while a post was approved kept admitting after it was rejected
  - `can_edit_cell`'s `editor` grant arm requires the same admission, so a grant made while a contribution was approved admits no write once it is rejected — `cell_update` (which echoed the row), `cell_delete`, the `source` of `cell_field_set` / `cell_field_delete`, and the `parent` of `cell_item_*` answer the read's 404 `cell_not_found`, and `cell_get`'s `can_edit` reads false; the owner, admin, and manage arms are unchanged
  - `query_cell_list` applies the same rule in SQL to its general predicate and its `shared_with: 'me'` semi-join, so `cell_list` matches `cell_get`
  - everything that composes `can_view_cell` follows: `cell_get`, `cell_clone`, `cell_moderate`, a contribution's parent check, the relation reads' visibility filter and endpoint gates, `cell_grant_revoke`'s `still_admitted`, and the cell-scoped fact route
  - adds `db/cell_moderation.ts`: `cell_moderation_admits_audience` and its SQL form `cell_moderation_admits_audience_sql(alias)`, side by side, and the `CELL_MODERATION_PENDING` / `_APPROVED` / `_REJECTED` literals
  - the `cell_moderate` cross-backend suite gains the read cases: an author's self-flip to public, pending → rejected → public, approved → rejected (visibility stays public; a grant made while approved stops admitting, on `cell_get` and `shared_with: 'me'`, and an editor grant on the write verbs), the approved control, a pending post omitted from anon `cell_item_list`, and its fact 404 to anon

- break: a root owner reads and moderates the pending contributions under their root ([6f1bc42](https://github.com/fuzdev/fuz_app/commit/6f1bc42))

  - adds `can_steward_cell(auth, cell, root)` in `auth/cell_authorize.ts`: the governing root's manager (global admin or the root's owner) on a `'pending'` or `'rejected'` contribution under a live root. `can_view_cell` is unchanged; the steward arm is separate and composed only at the moderation surfaces
  - adds `auth/cell_steward.ts` with `cell_steward_admits(deps, auth, cell)`, the arm with its governing-root load, run after `can_view_cell` denies; and `cell_moderation_is_stewardable` / `_sql` in `db/cell_moderation.ts`
  - `cell_get`, `cell_moderate`, and the cell-scoped fact route admit a steward, and `query_cell_list`'s general predicate gains the arm in SQL, so `cell_list({root_id, moderation: 'pending'})` is the root owner's moderation queue and a non-admin root owner can approve or reject (`cell_moderate` used to 404 them); a steward's `cell_get` reads `can_edit: false` and `can_grant: false`
  - a root owner's unfiltered `cell_list({root_id})` now also returns the pending and rejected contributions under their root, so a feed rendered for a root owner should filter on `moderation`; and a non-admin root owner's `cell_moderate` on a pending or rejected contribution moves from 404 to 200
  - clone, a contribution's parent check, the relation reads, `shared_with: 'me'`, and `cell_grant_revoke`'s `still_admitted` keep `can_view_cell` alone, so a steward still gets 404 cloning a pending contribution or creating under it
  - the `cell_moderate` and fact route spec descriptions now name the steward arm
  - the `cell_moderate` cross-backend suite gains the steward cases on a non-admin-owned policy root: the queue, `cell_get`, moderation (author 403, stranger 404), the fact, the 404s on clone and create-under, and a nested comment stewarded by the root's owner rather than its post's author

- feat: `describe_login_security_cross_tests` pins that every `X-Forwarded-For` line is read ([2675ca8](https://github.com/fuzdev/fuz_app/commit/2675ca8))

  - `LoginSecurityCrossTestOptions` gains an optional `base_url`; given one, a raw-socket case exhausts a forwarded IP and then sends a login with a spoofed `X-Forwarded-For` line ahead of that IP's line, which must still `429` — a backend that read only the first line would key it on the spoofed address. Without `base_url` the case is skipped

- fix: a replayed offer accept confers nothing — terminal once its grant is revoked, silent while it stands ([0555918](https://github.com/fuzdev/fuz_app/commit/0555918))

  - `query_accept_offer` on an accepted offer whose grant was revoked, or is gone, throws `RoleGrantOfferAlreadyTerminalError`, so `role_grant_offer_accept` answers 400 `invalid_request` with reason `role_grant_offer_terminal` instead of `200` with the revoked grant's id (a missing grant used to answer 500)
  - a replay of an accepted offer whose grant stands still answers `200` with the same `role_grant_id`, and no longer notifies the grantor again (`role_grant_offer_accepted`); it writes no audit row, as before
  - `role_grant_offer_accept_action_spec` gains `rate_limit: 'account'`, matching `role_grant_offer_create`
  - the `role_grant_participation` cross-backend suite gains the replay cases (same grant and no new audit rows while held, terminal after revoke)

- fix: IP rate limits key an IPv6 client by its `/64`, and `max_attempts: 0` refuses every attempt ([5a6958c](https://github.com/fuzdev/fuz_app/commit/5a6958c))

  - adds `rate_limit_ip_key(ip)` in `http/ip_canonical.ts`: an IPv6 address keys its `/64` network in RFC 5952 form (`2001:db8:1:2::/64`, the all-zero prefix `::/64`, a `%zone` dropped first); an IPv4 address — IPv4-mapped included — keys itself; anything else is returned unchanged
  - every IP-keyed limiter applies it — the action dispatcher's IP axis, login, password change, signup, bootstrap — so rotating addresses within one `/64` no longer buys a fresh budget; the client IP stays whole everywhere else (audit rows, `last_used_ip`, `get_client_ip`)
  - a `RateLimiter` with `max_attempts: 0` refuses every `check`, `try_reserve`, and `reserve` at once — a fresh key included, with no entry tracked and no wait — with the window's length (at least a second) as `retry_after`; it used to admit a fresh key's first attempt, and a key holding only in-flight attempts answered `retry_after: NaN`
  - the `RateLimiter` constructor throws a `RangeError` when `max_attempts`, `window_ms`, or `cleanup_interval_ms` is not a safe integer ≥ 0, `cleanup_interval_ms` exceeds `PERIODIC_INTERVAL_MS_MAX` (2^31−1, the largest delay a timer honours), or `max_keys` is neither `null` nor a positive safe integer
  - the `login_security` cross-backend suite gains an IPv6 case (an address in the exhausted `/64` is refused, one in the next `/64` is not, and the login audit rows keep the full addresses), and `ws_action_rate_limit` the same `/64` case for an IP-limited action

- fix: reserve each rate-limited attempt so a concurrent burst gets at most the cap through ([4487455](https://github.com/fuzdev/fuz_app/commit/4487455))

  - adds `RateLimiter.try_reserve(key)` — admits an attempt and counts it in flight in one synchronous step, returning `{ok: true, reservation}` or `{ok: false, retry_after}`; a `RateLimitReservation` is settled once with `record` or `release` (both idempotent, the first wins), and a reservation whose entry was evicted or reset still records into the key's current entry and releases as a no-op
  - adds `try_reserve_optional(limiter, key)`, the `RateLimitReserveResult` type, and `IN_FLIGHT_RETRY_AFTER_SECONDS` (1) — the `retry_after` a `429` carries while the cap is reached only because of attempts in flight
  - adds `RateLimiter.reserve(key, {max_wait_ms, signal})` and `reserve_optional`, used by every password surface: attempts count while in flight whatever their outcome, so a request past a cap reached only by attempts in flight waits up to `RESERVATION_WAIT_MAX_MS` (5 s) for a slot, then answers `429` with `retry_after: 1`; recorded failures reaching the cap refuse a waiter at once with the real `retry_after`, and at most `max_attempts` requests wait on one key (one more is refused at once). A burst of up to twice the cap of correct logins from one address all succeeds; the action dispatchers' limiters still never wait
  - `/login` and `/password` are `transaction: false` (so their surfaces' `transaction` reads `false`): each opens its own transaction around just its writes — the session insert and cap eviction, the password update and the two revocations — after the rate-limit wait and the Argon2 work, so a waiting or verifying request holds no database connection; each closes the connections its revocation ends straight after that commit, through the new `close_connections_after_commit`, which logs a failing close as the post-commit flush does rather than failing a request whose revocation committed
  - a settle, record, or reset wakes only the waiters parked on its own key
  - `try_reserve_optional` and `reserve_optional` hand out an inert reservation when there is no limiter or key, so `RateLimitReserveResult` is the one result type
  - `check` and `record` count attempts in flight, so `remaining` does too; `reset` and `cleanup` keep a key that has attempts in flight or waiting
  - `AuthState` shows a short `retry_after` as "Try again in a moment." or in seconds, instead of rounding it up to a minute (`format_rate_limit_message`)
  - login, password change, signup, and bootstrap reserve instead of check-then-record: a burst of concurrent wrong logins from one address now gets exactly `max_attempts` `401`s and `429`s for the rest, where every request of the burst used to reach the password verify
  - a successful open signup now records on `signup_ip_rate_limiter`, like a failure; an invite-gated success still records nothing
  - the `login_security` cross-backend suite gains concurrent-burst cases: wrong logins get exactly the cap of `401`s, and twice the cap of correct logins all get `200`

- break: `cell_field_list` and `cell_item_list` return a capped page of visible edges in either direction — omitting `limit` no longer returns everything ([c451ae9](https://github.com/fuzdev/fuz_app/commit/c451ae9))

  - a page is up to `limit` edges whose other end the caller can view: the view check runs in SQL before the limit, so edges to or from cells the caller can't see never crowd out ones it can (a page of private sources older than one public source used to leave an anonymous reverse page empty)
  - an omitted `limit` is a page of `CELL_RELATION_LIST_LIMIT_DEFAULT` (50) edges, forward and reverse alike; `limit` still caps at `CELL_RELATION_LIST_LIMIT_MAX` (500). Both lists are public reads, and anyone can pad a public cell's inbound links, so no call reads them unbounded. A caller that wants more passes `limit`; the forward lists page on with `name_after` / `position_after`, and the reverse lists have no cursor
  - adds `auth/cell_relation_list_limit.ts` with the two constants and `CellRelationListLimit`, the `limit` schema both list inputs share; its description no longer says "Forward only" or "Omit for unbounded"
  - adds `db/cell_view_sql.ts`: `can_view_cell_sql`, the one SQL form of `can_view_cell` (`query_cell_list` now embeds it too), with `CellViewer`, `CELL_VIEWER_ANONYMOUS`, `CELL_VIEWER_UNRESTRICTED`, `caller_role_grants_cte`, and `cell_grant_admits_caller_sql`; `auth/cell_authorize.ts` gains `cell_viewer_from_auth`
  - `query_cell_field_list_for_source` / `_for_target` and `query_cell_item_list_for_parent` / `_for_child` take a `CellViewer` after `deps` and return only the edges it can view; pass `CELL_VIEWER_UNRESTRICTED` for a read that filters nothing
  - the reverse lists order the oldest edge first with the edge key as the tiebreak, so a page is stable
  - `filter_visible_target_ids` now serves the `cell_get` bundle and the clone walk only, and reads just the view facts through the new `CELL_VIEW_COLUMNS` / `query_cell_view_load_many` (`db/cell_queries.ts`), never the cells' `data`; `can_view_cell` takes those facts (a full `CellRow` still fits)
  - the Rust spine filters the same way and now honors `limit` on the reverse lists too (it used to ignore it), with the same default; the cross-backend suites pin the default page, an explicit `limit`, the refused `limit` values, the visible-edge page, the moderation arms through every list, and the reverse order on both spines

- fix: `account_token_create` refuses an over-cap scope with 400 and dedups method names ([2c0b3cb](https://github.com/fuzdev/fuz_app/commit/2c0b3cb))

  - a `scope` whose stored document would pass `MAX_TOKEN_SCOPE_BYTES` answers `400 invalid_params` before anything is written, instead of `500` from the insert
  - `token_scope_from_input` collapses duplicate `methods` (first occurrence kept), so `account_token_list` labels a `['a', 'a']` scope `1 methods`, as the Rust spine does

- fix: `Uuid` outputs lowercase, so a client id compares equal to the same id read back from the database ([bd15073](https://github.com/fuzdev/fuz_app/commit/bd15073))

  - `Uuid` (`primitive_schemas.ts`) is now `z.uuid().toLowerCase().brand('Uuid')`: it accepts either case, as before, and outputs lowercase — the form Postgres renders and every server-minted id takes. Its JSON schema is unchanged
  - closes the case-sensitive comparisons a client could slip an uppercased id past: an admin's `role_grant_offer_create` to their own account in uppercase is refused `role_grant_offer_self_target` (it used to land, and its accept granted the caller the role), a `cell_grant_create` naming the owner in uppercase is refused `cell_grant_principal_is_owner`, and an uppercased own id on `role_grant_offer_list` / `role_grant_offer_history` is self rather than a cross-account read — matching the Rust spine, which canonicalizes the same way
  - the `?acting=` selector of `GET /status` and the WebSocket upgrade now goes through `parse_acting`, like every other selector: an uppercased id resolves its actor where it used to be compared raw. A malformed one reads as omitted on the upgrade; on the status route it is a missing persona — account-only, never a default-actor resolve, as on the Rust spine
  - `resolve_acting_actor` compares the requested actor id lowercased
  - `account_delete` drops its own `.toLowerCase()`, now redundant
  - the `role_grant_participation` and `cell_relations` cross-backend suites gain uppercase cases for the self-offer and owner-principal refusals

## 0.141.0

### Minor Changes

- feat: refuse malformed bearer tokens before the database and return a parsed scope from `query_validate_api_token` ([aa7cd14](https://github.com/fuzdev/fuz_app/commit/aa7cd14))

  - `query_validate_api_token` returns `ValidatedApiToken` — the row with `scope` parsed to a `TokenScope` (it still refuses a row whose stored scope is unreadable); callers drop their own `parse_stored_token_scope` call
  - the bearer middleware soft-fails a value that fails `is_api_token_shaped` (`secret_fuz_token_` plus exactly 43 base64url chars) before any query; tests that mock the lookup need well-formed bearer values — `create_test_raw_api_token` in `testing/entities.ts` makes them
  - adds `API_TOKEN_ENTROPY_BYTES`, `API_TOKEN_BODY_LENGTH`, `API_TOKEN_REGEX`, and `is_api_token_shaped` to `auth/api_token.ts`, `create_test_validated_api_token` to `testing/entities.ts`, and the `malformed_bearer` conformance principal; the `browser_bearer_replay` equivalence group is renamed `bearer_soft_fail`

- feat: close a WebSocket or audit stream when the credential it opened on expires ([c402dcd](https://github.com/fuzdev/fuz_app/commit/c402dcd))

  - `ResolvedAuth` gains `credential_deadline` — when the credential stops authenticating, as a `performance.now()` timestamp: the earlier of a session's signed cookie expiry and its row's, an API token's row expiry, `null` for an eternal token and the daemon token; a row's expiry is read as the time left on the database clock, so server-DB clock skew moves no deadline
  - a WebSocket closes at the deadline with `WS_CLOSE_SESSION_REVOKED` and the new `WS_CLOSE_CREDENTIAL_EXPIRED_REASON` (`'Credential expired'`), and an audit stream ends there; the Rust spine closes at the same deadline with the same code and reason
  - adds `auth/credential_deadline.ts` (`credential_deadline_after`, `schedule_credential_deadline` — a chain of timers of at most `CREDENTIAL_DEADLINE_TIMER_CAP_MS` (an hour), so a 30-day session never meets `setTimeout`'s 24.8-day ceiling, each also checking the wall clock so a host suspend does not extend the deadline — and `EXPIRES_IN_MS_SQL`) and the `CREDENTIAL_DEADLINE_KEY` / `SESSION_COOKIE_EXPIRES_AT_KEY` context keys, set by the session, request-context, bearer, and daemon-token middleware
  - `query_session_get_valid` returns `ValidAuthSession` (the row plus `expires_in_ms`); `ValidatedApiToken` gains `expires_in_ms` (`null` for an eternal token); `ParsedSession` and `ProcessSessionResult` carry the cookie's `expires_at`. A hand-built `ResolvedAuth` or `ValidatedApiToken` needs the new field
  - the auth cleanup's session sweep now repeats a close the deadline already made, rather than being the only close on expiry
  - adds the daemon-token `_testing_shorten_credential_expiry` test action (`create_testing_shorten_credential_expiry_action`, shorten-only, 1–60 s; mounted by `build_full_spine_rpc_actions`, not bundled by `create_testing_actions`) and the cross-process `describe_credential_deadline_cross_tests` suite; `create_bearer_auth_test_app` echoes the deadline and `BearerAuthTestCase` takes `expected_credential_deadline_ms`

- feat: check the request origin on every path, with named carve-outs ([e9556a0](https://github.com/fuzdev/fuz_app/commit/e9556a0))

  - `create_app_server` mounts the origin check at `'*'` (`ORIGIN_MIDDLEWARE_PATH`) instead of `/api/*`, so a foreign `Origin` is refused on every route, the static fallback included; a request with no `Origin` still passes
  - a cross-origin CORS-mode request for a static asset now gets `403` unless its origin is allowlisted or its path is carved out — fonts loaded by another site, `crossorigin` images and scripts, a `fetch()` from another origin; same-origin loads (the server's own origin is in its allowlist already, as `/api` needs) and plain `<img>`/`<script>` tags, which send no `Origin`, are unaffected
  - adds `origin_carve_outs` to `AppServerOptions`, `AuthMiddlewareOptions`, and `CreateTestAppSurfaceSpecOptions` — each a `MiddlewareCarveOut` (`{path, reason}`), copied and frozen at assembly (`freeze_origin_carve_outs`); assembly throws on a carve-out with no reason, or one overlapping the auth middleware's scope (`/api/*`), where every RPC, WS, bootstrap, and account route sits (`assert_origin_carve_outs_valid`)
  - adds `RouteSpec.mints_credential`, set on the login, signup, and bootstrap shapes, and `RouteSpec.reads_credential`, set on the account status shape, the cell-scoped fact read, and the GET + POST pair `create_rpc_endpoint` builds (handlers that read the resolved account behind no gate); assembly (`create_app_server`, `create_test_app_surface_spec`) throws on a route that mints a credential, or reads one (`auth.account` not `'none'`, or `reads_credential`), outside the auth middleware's scope — so account or signup routes mounted under a prefix outside `/api/` (`prefix_route_specs('/auth', ...)`) are refused rather than left where a carve-out could reach them, as is a `create_rpc_endpoint` pair returned from `create_route_specs` at a path outside `/api/` (`assert_credential_routes_in_auth_scope`)
  - adds `middleware_paths_overlap` (`http/schema_helpers.ts`), the pattern-against-pattern form of `middleware_applies`
  - `verify_request_source` takes the carve-outs as a second argument; `MiddlewareSpec` and `AppSurfaceMiddleware` gain an optional `carve_outs`, and surface generation merges a layer's errors by `middleware_spec_applies`, so a carved-out route's surface omits the origin `403`
  - a `transform_middleware` must keep the origin spec at `'*'`; generated surfaces list `origin` on routes outside `/api` and merge its `403` into their error schemas
  - adds the `describe_origin_scope_cross_tests` cross-backend suite (`testing/cross_backend/origin_scope.ts`, with an optional `base_url`): a foreign `Origin` on `GET /ready` or an unrouted path is refused, an absent or allowed one passes, and an over-cap `POST` to an unrouted path answers `413` ahead of the origin check

- feat: validate the origin allowlist strictly, to the grammar the Rust spine shares ([564a8be](https://github.com/fuzdev/fuz_app/commit/564a8be))

  - `parse_allowed_origins(raw)` now returns `Result<{origins}, {errors}>` instead of throwing, and reports every refused entry as `{kind, index, entry}` (a blank value is `{kind: 'no_origins'}`); `validate_server_env` returns one error line per refused entry
  - nothing is normalized any more: entries a browser would never send are refused — a non-ASCII host (write its punycode), the scheme's default port (`https://example.com:443`), IPv4 or IPv6 written other than a browser writes it (`127.1`, `[::ffff:127.0.0.1]`), a leading-zero port, a stray comma, and anything that isn't http or https
  - `should_allow_origin` refuses an `Origin` that isn't visible ASCII, and a repeated `Origin` (which the runtimes join into one value) matches nothing
  - adds `OriginPatternErrorKind`, `AllowedOriginsErrorKind`, `ALLOWED_ORIGINS_ERROR_MESSAGES`, and `format_allowed_origins_error` to `http/origin.ts`
  - adds the shared conformance table `testing/cross_backend/origin_conformance.json` with `testing/cross_backend/origin_conformance.ts` (`describe_origin_conformance_cross_tests`, `load_origin_conformance`), and the `_testing_origin_check` action (`create_testing_origin_check_action`, not in `create_testing_actions`)
  - the front-door table gains unreadable-`Origin` and duplicated-`Origin` rows (403 on every surface)

- feat: add the cross-backend front-door table and a shared narrowed-token mint ([021ec42](https://github.com/fuzdev/fuz_app/commit/021ec42))

  - adds `describe_transport_composition_cross_tests` and its `transport_composition_cases` table in `testing/cross_backend/transport_composition.ts` — the front-door contract: on REST `POST`, RPC `POST` and `GET`, the WebSocket upgrade and the audit stream, a foreign `Origin` → 403, an over-cap declared length with a foreign `Origin` and no credential → 413, no credential → 401, and a narrowed api token → the surface's denial, status and body, plus the `/password` 401; not part of `describe_standard_cross_process_tests`
  - adds the `ws_refusal_body` capability — whether a refused WebSocket upgrade carries its refusal body (`false` on Node, whose `@hono/node-ws` drops it; `true` on Deno, Bun and the Rust spine) — a new required field of `BackendCapabilities`, so a hand-written capabilities literal must declare it (one spreading `ts_default_capabilities` gets `false`, `rust_default_capabilities` `true`; a Deno- or Bun-served consumer may opt in)
  - adds `mint_narrowed_api_token` in `testing/cross_backend/narrowed_api_token.ts`
  - `describe_origin_cross_tests` drops its disallowed-`Origin` case and `describe_body_size_cross_tests` its disallowed-`Origin` and no-credential over-cap cases and their under-cap control — a consumer wiring either keeps that coverage by wiring the front-door table

- fix: close a role-gated WebSocket when its account loses the gating role ([e88ecc7](https://github.com/fuzdev/fuz_app/commit/e88ecc7))

  - a revoked global grant of a role an endpoint's `required_roles` lists closes the account's sockets on that endpoint with the new close code `WS_CLOSE_PERMISSION_REVOKED` (4006, reason `WS_CLOSE_PERMISSION_REVOKED_REASON`), through `create_ws_auth_guard`; nothing is sent on them after the close. An any-of gate closes on the loss of any listed role. A scoped revoke closes nothing, and the account's ungated sockets stay open
  - `register_action_ws` takes `required_roles` (`register_ws_endpoint` passes its own), records them on each registration, and re-reads them at admission: a role revoked while the upgrade was in flight closes the socket with 4006, and a failed re-read with 1011
  - `FrontendWebsocketClient` stays closed after a 4006 close until `connect()` is called, without setting `revoked` or `superseded`, and rejects pending and queued requests with `forbidden`
  - `BackendWebsocketTransport.take_pending_close_code(connection_id)` reads the close code the transport closed a still-pending registration with, so a refused admission logs why (credential revocation, permission revocation, or shutdown)
  - `ConnectionCloser` gains `close_sockets_for_role(account_id, role)` and `ConnectionCloseTarget` a `role` variant — every hand-written closer must implement it; `ConnectionIdentity` gains `required_roles`, and `register_pending` / `add_connection` take them as a trailing argument
  - `create_sse_connection_closer(registry, required_role)` takes the role its streams are gated on; `AuditLogSse` carries `required_role`
  - adds `to_global_role_revocation` to `auth/audit_log_schema.ts`
  - testing: `RecordedClose` gains a `role` variant; `create_active_role_grant` / `create_pending_role_grant_offer` move to `testing/cross_backend/role_grant_cross_helpers.ts`; `describe_role_grant_offer_notification_ws_tests` takes `ws_required_roles` — a backend whose socket is gated on `admin` declares it, and the revoke case then expects the revokee's socket to close with 4006 instead of the notification frame (a frame that lands before the close is still held to the flat shape); adds the `ws_role_gated` capability — a new required field of `BackendCapabilities`, so a hand-written capabilities literal must declare it (one spreading `ts_default_capabilities` / `rust_default_capabilities` gets `false`) — `describe_ws_role_gated_cross_tests`, and `SPINE_ROLE_GATED_WS_PATH` / `SPINE_ROLE_GATED_WS_ROLES`

### Patch Changes

- fix: close an audit stream on a role revoke only when the revoked grant was global ([6649741](https://github.com/fuzdev/fuz_app/commit/6649741))

  - `create_sse_auth_guard` used to close the target account's streams on any `role_grant_revoke` of the stream's role, a scoped grant included; the stream's role gate admits on global grants only, so a scoped revoke now closes nothing, as on WebSockets

## 0.140.0

### Minor Changes

- **breaking** chore: peer '@fuzdev/fuz_schema' `^0.5.0`, which caps a parse at a hundred issues (a `SchemaError` lists the first ten and `and N more`), labels every issue beneath a `message`, and refuses a `pipe` action narrower than the step before it ([faa88b9](https://github.com/fuzdev/fuz_app/commit/faa88b9))
- chore: upgrade fuz_css 0.70.0 and fuz_util 0.77.0 ([24480eb](https://github.com/fuzdev/fuz_app/commit/24480eb))

## 0.139.0

### Minor Changes

- **breaking** feat: `load_config` in `cli/config.ts` takes a `@fuzdev/fuz_schema` schema instead of a Zod schema; `DaemonInfo` in `cli/daemon.ts` is a fuz_schema schema, so `DaemonInfo.parse`/`safeParse` become `parse_or_throw(DaemonInfo, …)`/`parse(DaemonInfo, …)` from `@fuzdev/fuz_schema/schema.ts`; the invalid-file warnings list issues as `format_issue` writes them ([f92e161](https://github.com/fuzdev/fuz_app/commit/f92e161))
- **breaking** fix: the confirm-button grounds in `ConfirmButton`, `AdminAccounts`, and `RoleGrantOfferInbox` read `--paper_100` instead of `--bg_100`; the peer floor of `@fuzdev/fuz_css` is `>=0.67.0` ([5c40c79](https://github.com/fuzdev/fuz_app/commit/5c40c79))
- **breaking** chore: peer '@fuzdev/fuz_schema' `^0.4.0` and '@fuzdev/fuz_util' `>=0.76.0`, the first fuz_util on that fuz_schema ([1ccb008](https://github.com/fuzdev/fuz_app/commit/1ccb008))

### Patch Changes

- fix: `create_extract_global_flags` resolves a global `no-` pair given both ways (`--color -C`, `-C --color`) to the side given last, not the side declared last in the schema, with `@fuzdev/fuz_util` >=0.75.1; of two aliases of one global given without its canonical name, the one given first wins, not the one listed first in the schema; an arg named `__proto__` is an own key of `remaining`, and an entry named like an `Object.prototype` member reads as absent when not given ([adf7f0e](https://github.com/fuzdev/fuz_app/commit/adf7f0e))

## 0.138.0

### Minor Changes

- **breaking** feat: the Zod schemas and walkers that `@fuzdev/fuz_util` `0.75.0` removed move here; the peer floor of `@fuzdev/fuz_util` is `>=0.75.0` and `@fuzdev/fuz_schema` is `^0.2.2` ([83ae2f8](https://github.com/fuzdev/fuz_app/commit/83ae2f8))

  - `primitive_schemas.ts` adds `Uuid`, `UuidWithDefault`, and `create_uuid` (were `@fuzdev/fuz_util/id.ts`), `Datetime`, `DatetimeNow`, and `get_datetime_now` (were `@fuzdev/fuz_util/datetime.ts`), and `Blake3Hash` and `FactHashSchema` (were `@fuzdev/fuz_util/hash_schemas.ts`), with the same runtime behavior; the new `zod.ts` has the walkers `zod_unwrap_def`, `zod_get_base_type`, `zod_get_innermost_type`, `zod_get_schema_keys`, `zod_get_field_schema`, `zod_unwrap_to_object`, `zod_extract_fields`, and the `ZodFieldInfo` type (were `@fuzdev/fuz_util/zod.ts`)
  - to upgrade: import those names from `@fuzdev/fuz_app/primitive_schemas.ts` in place of `@fuzdev/fuz_util/id.ts` and `@fuzdev/fuz_util/datetime.ts`, `Blake3Hash` and `FactHashSchema` from it in place of `@fuzdev/fuz_util/hash_schemas.ts`, and the walkers from `@fuzdev/fuz_app/zod.ts` in place of `@fuzdev/fuz_util/zod.ts`; `FactHash`, `FACT_HASH_PREFIX`, `FACT_HASH_EXACT`, and `is_fact_hash` stay in `@fuzdev/fuz_util/hash_schemas.ts`
  - not carried, as nothing used them: `is_uuid`, `UUID_MATCHER`, `ClientIdCreator`, `create_client_id_creator`, `zod_to_subschema`, `ZOD_WRAPPER_TYPES`, `zod_is_optional`, `zod_is_nullable`, `zod_has_default`, and `zod_maybe_get_field_schema`; `zod_extract_fields` still reports what the three predicates did, as `required`, `nullable`, and `has_default`
  - `FactHashSchema` outputs `@fuzdev/fuz_util`'s `FactHash`, now `@fuzdev/fuz_schema`'s `Branded<string, 'FactHash'>`, in place of Zod's `.brand('FactHash')`, so a parsed hash passes to `FactStore` and the `fact_hash_*` functions; it is `z.string().regex(FACT_HASH_EXACT)` typed `z.ZodString & z.ZodType<FactHash, string>`, so it composes and generates JSON Schema as before. A value branded by Zod's `.brand('FactHash')` no longer fits `FactHash`
  - the brand only matches when `@fuzdev/fuz_util` and the app resolve one copy of `@fuzdev/fuz_schema`; check with `npm ls @fuzdev/fuz_schema`

## 0.137.0

### Minor Changes

- **breaking** feat: the CLI arg surface takes `@fuzdev/fuz_schema` object schemas instead of Zod's — `parse_command_args` and `create_extract_global_flags` in `cli/args.ts`, which parse with `args_parse` from `@fuzdev/fuz_util` `0.73.0`, and `CommandMeta.schema` and `HelpOptions.global_args_schema` in `cli/help.ts`. `parse_command_args` returns `{ok: true, value}` or `{ok: false, error}` in place of `{success: true, data}` or `{success: false, error}`, typed by `ParseCommandArgsResult<T>`, which replaces `ParseResult<T>`; `error` lists each issue as fuz_schema's `format_issue` text on a line of its own, like `verbose: expected boolean, received string`, instead of Zod's `prettifyError` text. Aliases are read with `meta(entry, {aliases})` on any wrapper layer of an entry. The peer floor of `@fuzdev/fuz_util` is `>=0.73.0`, and `@fuzdev/fuz_schema` `^0.2.0` is a new required peer. Zod stays the schema library everywhere else in the package ([cf89733](https://github.com/fuzdev/fuz_app/commit/cf89733))

  - to upgrade: write each command's and the globals' schema with fuz*schema, importing `* as s`from`@fuzdev/fuz_schema/schema.ts`and`meta`from`@fuzdev/fuz_schema/meta.ts`—`z.strictObject({...})`becomes`s.object({...})`, `z.boolean().meta({description, aliases: ['v']}).default(false)`becomes`s.with_default(meta(s.boolean, {description, aliases: ['v']}), false)`, and `\*: z.array(z.string()).default([])`becomes`\_: s.with_default_fn(s.array(s.string), () => [])`, because a `with_default`value is the same object on every parse; read`result.ok`and`result.value`where you read`result.success`and`result.data`
  - help: each arg's type is `format_schema_type`'s, so a string literal shows as `"dev"` where it showed `'dev'`, a union as its options (`string | number | undefined` where it showed `union | undefined`), and an object as its entries (`{a: number}` where it showed `object`). A string default shows as JSON, `(default: "dev")` where it showed `(default: 'dev')`, and an array default as its items, `(default: ["a","b"])` where every array showed `[]`. A `with_default_fn`'s default is made by calling its function. `format_arg_name` takes the new `HelpArgProperty`, read from a schema by the new `to_help_arg_properties`, in place of fuz_util's `ZodSchemaProperty`, and the new `format_arg_default` formats a default
  - an alias declared under a wrapper, like `.meta({aliases}).default(x)` in Zod, now expands in `parse_command_args` too, where `args_parse` from `@fuzdev/fuz_util` `0.72` read it only on the outermost layer and refused the alias as an unknown key
  - fix: `create_extract_global_flags` treats both entries of a `no-` pair like `color` and `no-color` as global flags. It used to skip `color`, as help output does, so `--no-color` (which `argv_parse` reads as `color: false`) and `--color` and `color`'s aliases landed in `remaining` while the extracted flags kept their defaults. Help still shows such a pair once, as `--no-color`. An invalid value for either entry now gives the fallback flags, as an invalid value for any global flag does, where `color`'s used to fail the command's parse as an unknown key

### Patch Changes

- fix: string length bounds are enforced on `String.length` — UTF-16 code units, the count the Rust spine uses — whatever the installed Zod counts. They were enforced by Zod's `.min()` / `.max()` alone, and a newer Zod within the `^4` peer range counts Unicode code points there, so on it a string of astral-plane characters over a cap in code units was accepted (a 64-unit `kind` cap admitted up to 64 emoji, 128 units) and a `Password` of 6–11 astral characters was refused. Every `.min()` / `.max()`-bounded wire string schema (a bare `.min(1)` aside, which reads the same in either count) is now built by the new `bounded_string({min?, max, max_message?})` in `primitive_schemas.ts`: `Username`, `UsernameProvided`, `Password`, `PasswordProvided`, `RoleName`, `ScopeKindName`, `CellPath`, `CellItemPosition`, the cell `kind` on `cell_create` and `cell_list`, the API token `name`, the grant `scope_kind`, the offer `message`, decline `reason` and revoke `reason`, and the `actor_search` `query`. On a Zod that counts code units nothing changes; on one that counts code points an over-cap astral string is now refused at input validation. On a Zod that counts code points, a stored offer `message` or decline `reason` over its cap in code units, accepted before this fix, now fails `RoleGrantOfferJson`, the offer output and notification schema: the server's output validation logs it (DEV only), and a typed RPC client, which validates every response against its output schema in every mode, refuses the response carrying it. The generated JSON Schema (`minLength` / `maxLength`) is unchanged, and a refusal carries the issues a code-unit Zod reports, whichever Zod is installed ([283166d](https://github.com/fuzdev/fuz_app/commit/283166d))

## 0.136.0

### Minor Changes

- **breaking** feat: `install_audit_drift_guard` also fails a test in which an audit row failed to write. The emitter's pool write stays fail-open — logged, the request proceeds — and now counts each lost row (new `get_audit_write_failures` / `reset_audit_write_failures` in `auth/audit_emitter.ts`); the guard resets the count before each test and asserts zero after. A test that fails an audit write on purpose calls `reset_audit_write_failures` once it has asserted the count. New `assert_no_audit_drift`, the guard's zero-check ([bf76829](https://github.com/fuzdev/fuz_app/commit/bf76829))
- **breaking** fix: `describe_body_size_cross_tests` no longer loses its `413` to the close that follows it — against a fast backend that closes with the upload unread, a whole over-cap body sent through `fetch` could fail on its own write (`EPIPE`) before reading the answer. Over a real socket the over-cap cases now write the bytes themselves and send nothing the server leaves unread: a declared `Content-Length` over the cap is sent as the request head alone, and the chunked body stops one byte past the cap, unterminated. Each `413` must arrive within two seconds, so a backend that reads the body before refusing a declared length, or waits for a chunked body's end, fails the suite ([1367a03](https://github.com/fuzdev/fuz_app/commit/1367a03))

  - testing: `describe_body_size_cross_tests` takes a required `base_url` — the spawned backend's URL (`handle.config.base_url`) for a cross-process run, `null` for an in-process one, which keeps sending whole bodies through the fixture's transport
  - testing: new `testing/transports/raw_http.ts` — `raw_http_exchange` (write caller-built HTTP/1.1 bytes to a raw socket, read until the server closes or until one whole response has arrived), `raw_http_parse_response`, `raw_http_count_responses`, `raw_http_first_status`; the body-size, body-size smuggling and credential-header suites share it

- **breaking** fix: Bun closes the connection after an oversized-body `413`, like every other backend — Bun 1.4.3 honours the `Connection: close` the body limit sends, where an older Bun kept the connection and served the next request (correctly framed). Bun 1.4.3 is the tested floor: run Bun deployments and the Bun leg of the cross-backend suites at it or later ([d9cb0b1](https://github.com/fuzdev/fuz_app/commit/d9cb0b1))

  - testing: the `oversized_reject_closes_connection` capability is removed from `BackendCapabilities`, and `describe_body_size_smuggling_cross_tests` loses its `closes_connection` option and its keep-the-connection arm — every backend must answer the oversized `POST` + pipelined `GET` with at most one response. A consumer that sets the flag on a capabilities literal, or passes `closes_connection`, deletes both; a backend that keeps the connection after the `413` fails the suite

- **breaking** fix: three caller-supplied strings that are copied into audit metadata are length-capped at input validation, counted in UTF-16 code units — `account_token_create`'s `name` at 255 (new `API_TOKEN_NAME_LENGTH_MAX`), the `kind` on `cell_create` and on the `cell_list` filter at 64 (new `CELL_KIND_LENGTH_MAX`), and the `scope_kind` on `role_grant_offer_create` and `role_grant_assign` at 64 (new `SCOPE_KIND_LENGTH_MAX`). A longer value is refused `invalid_params`, where it used to be stored and written to the audit log up to the body cap. `ScopeKindName` gains the same cap, so `create_scope_kind_schema` throws on a registered kind longer than 64 characters. No migration and no column constraint: a longer value already stored is untouched, but a cell whose `kind` is longer than 64 can no longer be selected by the `cell_list` `kind` filter ([af0e629](https://github.com/fuzdev/fuz_app/commit/af0e629))

  - testing: `describe_token_lifetime_cross_tests` gains a case (a `name` at the cap mints and reads back whole; one unit past it is `invalid_params`), `describe_cell_crud_cross_tests` gains a case (the same for `kind`, on create and as a list filter). A twin-impl consumer's other backend holds the same caps, counted in UTF-16 code units, or the suites fail

- **breaking** feat: `query_schema_snapshot` throws on pglet when the snapshot holds an index, and the `_testing_schema_snapshot` action with it. pglet's `pg_indexes.indexdef` omits index modifiers (sort direction, `NULLS` placement, operator classes, `NULLS NOT DISTINCT`), so a pglet snapshot reported false differences against PostgreSQL and false agreement with another pglet snapshot. Take parity snapshots on PostgreSQL; a caller that compares no index definition passes the new `accept_pglet_index_definitions: true` ([bf76829](https://github.com/fuzdev/fuz_app/commit/bf76829))
- **breaking** chore: remove the unused `env/resolve.ts` — the `$$VAR$$` reference suite (`resolve_env_vars`, `has_env_vars`, `get_env_var_names`, `resolve_env_vars_in_object`, `resolve_env_vars_required`, `scan_env_vars`, `validate_env_vars`, `format_missing_env_vars`, and the types `EnvVarRef`, `EnvValidationResult`, `FormatMissingEnvVarsOptions`). Nothing in the package used it, and there is no replacement ([1a5dc27](https://github.com/fuzdev/fuz_app/commit/1a5dc27))

### Patch Changes

- test: `describe_body_size_cross_tests` gains four cases — a declared `Content-Length` over the cap answers `413` with a disallowed `Origin` (not `403`; the same `Origin` on an under-limit body still answers `403`) and with no credentials (not `401`), and an authenticated chunked body past the cap answers `413`. `describe_body_size_smuggling_cross_tests` gains two — a request carrying both `Content-Length` and `Transfer-Encoding`, in either order, with a `GET` pipelined behind it: the status is the backend's, the server must close the connection, and the `GET` must not be served. A backend whose body cap sits inside its origin check, or whose HTTP server keeps the connection after such a request (hyper before 1.11.1), fails them ([3de406e](https://github.com/fuzdev/fuz_app/commit/3de406e))
- test: two shipped cross-backend suites pin more. `describe_ws_outbound_overflow_cross_tests` gains an HTTP case (with `rpc_path`) — a `_testing_flood_notifications` call at each of the action's limits (`count`, `size`, `count` × `size`) is refused for having no connection, and one past each is refused `invalid_params` with no reason, so a backend whose flood limits differ, or which looks for the connection before it checks them, fails it. `describe_testing_backdoor_cross_tests` adds `_testing_drain_effects` to the methods it fires as anonymous, session and bearer (and on a session socket when `ws` is passed), so a backend wiring the suite mounts that action on its RPC endpoint, and on its WS endpoint when it passes `ws` ([2b562f1](https://github.com/fuzdev/fuz_app/commit/2b562f1))

## 0.135.0

### Minor Changes

- fix: an oversized body is refused with `413` on `Content-Length`, without reading the request body, and the response carries `Connection: close` — `create_app_server`'s body limit is the new `http/body_limit.ts` (`create_body_limit_middleware`), which falls back to Hono's streaming `bodyLimit` only without a usable `Content-Length`. What the connection does next depends on the runtime: Node closes at once with the body unread, where `@hono/node-server` used to hold the connection for a drain window first; Deno closes once the declared body has arrived, as before (a client that withholds the body holds the connection open); Bun keeps the connection and serves the next request on it, correctly framed, as before ([c5d4bdd](https://github.com/fuzdev/fuz_app/commit/c5d4bdd))

  - testing: on a backend with `closes_connection: false` (`oversized_reject_closes_connection`, `false` for Bun), `describe_body_size_smuggling_cross_tests` now requires exactly two whole responses — the `413`, then one equal in status and body to the pipelined `GET` sent alone — so `rpc_path` must answer a bare `GET` with a stable status and body, and a backend that closes the connection after the `413` fails until the capability is `true`

- **breaking** fix: the body limit refuses a `Content-Length` that is not a plain run of ASCII digits — `abc`, `-1`, `+5`, `1e9`, `0x1F4`, an empty value, a combined `5, 500` — with `400` `{error: 'invalid_content_length'}` (new `ERROR_INVALID_CONTENT_LENGTH`) and `Connection: close`, before auth and without reading the body. Before, such a value compared as not over the cap and Hono's `bodyLimit` passed the request on without counting its body, so the cap held only because the runtime's HTTP parser refused the request first. Node's parser refuses every such form; the requests that now answer `400` where they used to pass are a repeated `Content-Length` header on Deno (equal values) and Bun (equal or differing values), and an empty one on Bun. A digit run too long to hold exactly is over the cap (`413`) ([a783c83](https://github.com/fuzdev/fuz_app/commit/a783c83))
- **breaking** fix: a role name is at most 64 characters — `RoleName` gains the cap (new `ROLE_NAME_LENGTH_MAX`), so every consumer of the grammar holds it. A `role` longer than that on `role_grant_assign`, `role_grant_offer_create` or `self_service_role_set` is refused `invalid_params` at input validation, where an all-lowercase string of any length used to pass the grammar and reach a failure audit row; `create_role_schema` throws at assembly on a consumer role longer than 64 characters, as does a self-service eligible role. No migration and no column constraint: a longer role already stored is untouched, and fails the output schemas that declare `RoleName` ([d63aec5](https://github.com/fuzdev/fuz_app/commit/d63aec5))

  - testing: `describe_role_grant_role_grammar_cross_tests` adds an over-length all-lowercase role to its off-grammar cases, and a role exactly at the cap to its control, and asserts the two controls' failure rows are present. A twin-impl consumer's other backend caps role names at 64 too, or the suite fails

- **breaking** feat: bound what the server holds for a client that is not reading — a WebSocket connection with more waiting to be written than its byte budget closes with the new `WS_CLOSE_OUTBOUND_OVERFLOW` (4005, reason `outbound queue overflow`), and an SSE stream holding more unread than `SSE_OUTBOUND_QUEUE_BYTES` (1 MiB) ends. Before, every send was a bare `ws.send` or an unawaited stream write, so a client that stopped reading — or was sent more than it took, including by its own requests — grew the server's buffer without limit ([7a75aaf](https://github.com/fuzdev/fuz_app/commit/7a75aaf))

  - actions: `BackendWebsocketTransport` takes `outbound_queue_bytes` (default `DEFAULT_WS_OUTBOUND_QUEUE_BYTES`, 4 MiB; `register_action_ws`, `register_ws_endpoint` and `WsEndpointSpec` take the same option for the transport they create — zero or a non-positive value throws at assembly, as does passing it beside `transport`). Each waiting frame is charged its UTF-8 length plus `OUTBOUND_FRAME_OVERHEAD_BYTES` (64), and a frame is always accepted when nothing is waiting. A frame that does not fit closes the connection: it leaves the transport in the same step, nothing follows the close frame, and the response of the request whose handler overflowed it is not sent. A consumer whose server pushes more than 4 MiB at one client in a single synchronous run sets a larger budget
  - actions: every frame goes through the connection's new `WsOutboundWriter` (`actions/ws_outbound_writer.ts`) — responses, error frames, notifications, broadcasts, `send_to_account`, server-initiated requests. A frame sent to an idle connection still goes straight to the socket; a second frame sent in the same synchronous run now reaches it a microtask later, so a test that reads a fake socket's sends right after two synchronous sends awaits one tick
  - actions: a socket still holding unwritten bytes `WS_WRITE_STALL_TIMEOUT` (10 s) after they were handed to it is dropped with no close frame (the client sees 1006), and one whose close frame is still unwritten after `WS_CLOSE_WRITE_TIMEOUT` (1 s) is cut the same way, so a revoked connection whose client stopped reading no longer holds its buffered frames for the runtime's close timeout. Deno cannot cut a socket: there a stalled connection is closed with 4005 instead, and a closed socket whose client is not reading stays until the runtime or the client ends it
  - actions: a close that is not an overflow — a revocation, a connection-cap eviction, the shutdown, `close_connection` — hands the socket the waiting frames its buffer has room for (while it holds less than `WS_WRITE_HIGH_WATER_BYTES`, 64 KiB, unwritten) and discards the rest, so a closed socket whose runtime reports its buffer (Node's ws, Bun, Deno) holds less than that mark plus one frame. A reply sent to an otherwise idle connection just before a self-revoking close arrives ahead of the close frame; a reply queued behind a backed-up socket is not delivered
  - actions: new `BackendWebsocketTransport.send_to(connection_id, frame)` and `close_connection(connection_id, code, reason)`; `broadcast_filtered` / `send_to_account` count the connections that accepted the message. A failed send logs `error sending to client:` (was `error broadcasting to client:` / `error broadcasting filtered to client:`)
  - actions: `FrontendWebsocketClient` needs no change — 4005 is an ordinary reconnectable close. A consumer re-reads whatever state its client tracks on reconnect, since frames were lost
  - realtime: `SseStream.comment` is charged to the stream's budget like `send`, so a comment that does not fit ends the stream; `create_sse_response` takes an optional `{account_id}` named in the overflow warning; new `OutboundBudget` (`realtime/outbound_budget.ts`), the accounting both transports share
  - testing: new `_testing_flood_notifications` action (bundled by `create_testing_actions`) and `describe_ws_outbound_overflow_cross_tests`, and new `describe_role_grant_role_grammar_cross_tests` (an off-grammar `role` on `role_grant_assign` / `role_grant_offer_create` answers `invalid_params` and leaves no audit row carrying it). A twin-impl consumer's other backend mounts `_testing_flood_notifications` too, or the action-manifest parity gate fails. `create_fake_ws` gains `socket` (the fake runtime socket: `bufferedAmount`, `stalled`, `terminate`) and a `{stalled}` option; `create_ws_transport` accepts `origin: null` to send no `Origin`

### Patch Changes

- test: `describe_ws_outbound_overflow_cross_tests` gains a case — a burst of 3 MiB in megabyte frames (`_testing_flood_notifications {count: 3, size: 1048576}`), within the 4 MiB default budget, must arrive whole and in order with its response last and the socket still answering. A backend whose WebSocket outbound budget is under about 3.1 MiB, or whose flood action refuses that burst, fails it ([34d7d16](https://github.com/fuzdev/fuz_app/commit/34d7d16))

## 0.134.0

### Minor Changes

- **breaking** feat: pglet (`@fuzdev/pglet-wasm`, a new optional peer `>=0.1.1`) is the default in-memory database; PGlite stays available by name ([0c1b4f2](https://github.com/fuzdev/fuz_app/commit/0c1b4f2))

  - db: `create_db('memory://')` creates a pglet instance (`db_type: 'pglet-memory'`, replacing `'pglite-memory'` in `DbType`); `file://` stays PGlite. New `db/db_pglet.ts`: `create_pglet_db_driver(pglet)` and `PGLET_COERCION` (int8 as a JS number, as on every other driver). An in-memory PGlite is `create_pglite_db(new PGlite())`
  - testing: new `create_default_db_factory` (pglet-wasm unless another builder is installed) and `create_pglet_wasm_factory`; `create_test_app_server`'s no-`db` fallback and the `db_factories` defaults of `describe_rate_limiting_tests` / `describe_sse_route_tests` use the default factory. `create_pglite_factory` always builds PGlite and drops its `options` (`substitutable`); `set_substitute_db_factory` is replaced by `set_default_db_factory`, which installs the builder `create_default_db_factory` uses and returns the one it replaced, and `CreatePgliteFactoryOptions` is removed. Consumers relying on the old PGlite default install `@fuzdev/pglet-wasm` as a devDependency, or call `create_pglite_factory` / `set_default_db_factory(create_pglite_factory)`
  - testing: `reset_pglite` and `drop_auth_schema` (identical resets) merge into `reset_public_schema`
  - db: new `create_pglet_instance()` in `db/db_pglet.ts` — loads `@fuzdev/pglet-wasm` on demand and creates an in-memory instance with `PGLET_COERCION`
  - testing: `create_pg_factory` resets the `public` schema on every `create()` (was: dropped only `schema_version`), like every other factory — drop any `reset_public_schema` call from a pg `init_schema`, and point `TEST_DATABASE_URL` at a database used only for tests. Its `createdb` hint now fires only on a missing database (SQLSTATE `3D000`), not on any "does not exist" error from `init_schema`
  - testing: removed the unused `IS_CI`

## 0.133.0

### Minor Changes

- **breaking:** rename the fact-store error classes `PayloadTooLargeError` → `FactPayloadTooLargeError` and `StorageFullError` → `FactStorageFullError`, so they no longer collide with the `PayloadTooLargeError` HTTP error schema ([86644ce](https://github.com/fuzdev/fuz_app/commit/86644ce))

## 0.132.1

### Patch Changes

- fix: the testing harnesses send each route's content type on every probe (`to_route_content_type`: JSON, or `application/octet-stream` for `raw_body`), so a bodyless `POST` reaches the gate a case asserts instead of the 415; the derived 415 is now `UnsupportedContentTypeError`; the cross-backend standard bundle forwards `data_exposure_skip_routes` ([9a73e32](https://github.com/fuzdev/fuz_app/commit/9a73e32))

## 0.132.0

### Minor Changes

- **breaking** feat: refuse `POST`s a browser can send cross-origin without a preflight, which carry the session cookie from any same-site page (every other port on the host included). Every `POST` route now requires `Content-Type: application/json`, bodyless or not, and answers 415 `unsupported_content_type` before auth, matching the Rust spine; mark raw-byte `POST` routes `raw_body: true` to accept any type but none, `text/plain`, form, and multipart. `merge_error_schemas` requires the route's `method` and derives 415 for `POST`s; `FrontendHttpTransport` merges caller headers over its JSON defaults; `AuthState.logout` sends JSON; a `bootstrap.route_prefix` outside `/api/` throws at assembly. Adds the `http/simple_request.ts` predicates and the `describe_simple_request_cross_tests` suite ([2e942e0](https://github.com/fuzdev/fuz_app/commit/2e942e0))

## 0.131.0

### Minor Changes

- **breaking** feat: support SvelteKit 3 (`@sveltejs/kit` peer `^3`); consumer docs use `#lib/*` subpath imports in place of `$lib/*` ([e07c7a2](https://github.com/fuzdev/fuz_app/commit/e07c7a2))

### Patch Changes

- fix: log the audit-log stream's credential re-read failure during shutdown at info, as the WebSocket upgrade does ([053d282](https://github.com/fuzdev/fuz_app/commit/053d282))

## 0.130.0

### Minor Changes

- fix: refuse WebSocket upgrades and SSE streams that register after `AppServer.close` closes live connections ([1f79b38](https://github.com/fuzdev/fuz_app/commit/1f79b38))

  - actions: `BackendWebsocketTransport.close_all_sockets` leaves the transport closing for good (new `is_closing()`). A later `register_pending` or `add_connection` is born closed: nothing is inserted, the caller's controller is aborted, and the socket is closed with `WS_CLOSE_GOING_AWAY` + `WS_CLOSE_GOING_AWAY_REASON` at once, so `admit` refuses it. An upgrade in flight when the server shut down was admitted and outlived it
  - actions: `register_action_ws` skips the credential re-read for a born-closed upgrade, and logs a refusal during shutdown as the shutdown's. An upgrade pending at the close-all is closed with `WS_CLOSE_GOING_AWAY`, never `WS_CLOSE_SESSION_REVOKED` or `WS_CLOSE_INTERNAL_ERROR`, even when the database closes under its re-read
  - realtime: `SubscriberRegistry.close_all` leaves the registry closing for good (new `closing` getter). A later `subscribe_pending` registers nothing and `admit` refuses its handle; a later `subscribe` closes its stream at once
  - auth: the audit-log stream route skips its re-reads for a registration born closed, and answers a re-read the shutdown interrupted — even one that then fails — with the connect comment alone (a stream that ends at once, so the client reconnects), not a `500`
  - a transport or registry closed by `AppServer.close` hosts nothing more, so a transport passed through `WsEndpointSpec.transport` cannot be reused by another server
  - the twin of the Rust spine's born-closed registrations

- **breaking** fix: bound concurrent WebSocket requests per socket, refuse a duplicate live request id, and close an SSE stream whose client left before the handler returned ([ed20040](https://github.com/fuzdev/fuz_app/commit/ed20040))

  - actions: `register_action_ws` runs at most `MAX_INBOUND_DISPATCHES_PER_CONNECTION` (128) requests at once per socket; one more is answered `queue_overflow` with its id (message `WS_INBOUND_DISPATCH_OVERFLOW_MESSAGE`) and not dispatched, and the socket stays open. `@hono/node-ws` does not await `onMessage`, so nothing bounded the in-flight handlers before. Same cap, code, and message as the Rust spine
  - actions: **breaking** a WebSocket request whose id names a request still running on the same socket is answered `invalid_request` with `data: {reason: 'duplicate_request_id'}` (`ERROR_DUPLICATE_REQUEST_ID`) and not dispatched. It was dispatched, and took over the first request's cancel entry, which the first of the two to finish then deleted. The id is free again once its request has been answered. A client that reuses ids only after their replies arrive (`FrontendWebsocketClient` assigns fresh ones) is unaffected. The duplicate check runs before the ceiling, and neither refusal charges the action rate limiters — the same as the Rust spine
  - actions: a request is live, and its id taken, from the moment it is accepted — `artificial_delay` now runs after the request registers, so a `cancel` sent during the delay aborts it
  - realtime: `create_sse_response` closes its stream when the client disconnects before the handler returns its response. `@hono/node-server` never reads the body of a response whose connection is already gone, so the stream was never cancelled and stayed registered — the audit-log stream route awaits a credential re-read before it builds its stream. On Node the stream behind the response is watched — the response object (`c.env.outgoing`) over HTTP/1, its `Http2Stream` over HTTP/2 — since the adapter's request `signal` misses a disconnect that happened before its first read; elsewhere the request's `signal` is the disconnect signal
  - realtime: **breaking** `SseStream.on_close` runs a listener registered after the stream closed at once (it was dropped), so a cleanup registered through it always runs
  - auth: the audit-log stream route registers the stream's close listener before admitting it, so a client gone by admission takes no slot under the per-session cap and evicts no other stream
  - realtime: `SubscriberRegistry`'s cap eviction removes every evicted subscriber and closes each in its own `try`; a stream whose `close` throws no longer stays registered or fails the admission that evicted it. The error is logged through the new `SubscriberRegistryOptions.log` (default an `[sse]` logger, `null` silences); `create_audit_log_sse` passes its own
  - http: `queue_overflow`'s docs cover the server-side use
  - testing: new `describe_ws_inbound_dispatch_cross_tests` (`testing/cross_backend/ws_inbound_dispatch.ts`) pins both refusals over a real upgrade, holding requests in flight with `peer/ping`; gated on `capabilities.peer_request`

## 0.129.0

### Minor Changes

- **breaking** `GET /api/surface` is opt-in and admin-only; the test surface matches the live server's routes and middleware ([d120f89](https://github.com/fuzdev/fuz_app/commit/d120f89))

  - testing: **breaking** `create_stub_api_middleware` declares the same `errors` as `create_auth_middleware_specs` — none on `bearer_auth` and `daemon_token`, which soft-fail through `next()` on every failure path. The stubs declared `{401, 403, 429}` and `{401, 500, 503}`, which the surface merged into every `/api/*` route of a `create_test_app_surface_spec` surface, overwriting the more specific derived 401/403 schemas and adding a 401 and 429 to public routes the live server never returns. Regenerate committed surface snapshots
  - server: **breaking** `GET /api/surface` is opt-in and admin-only. `AppServerOptions.surface_route` is now `boolean`, default `false` — the route is no longer mounted unless you pass `surface_route: true` (drop any `surface_route: false`, now the default). When mounted it requires the global `admin` role (`actor: 'required'`, so a multi-actor admin passes `?acting=`) and declares `required_scope: 'surface:app_surface'`, so a narrowed API token is refused it (403 `token_scope_required`) whatever its method list says; a full-scope admin bearer still reaches it. Previously any authenticated account — including a narrowed token — could read the full API map. Servers backing `AdminSurface.svelte` must opt in
  - http: **breaking** `create_surface_route_spec` and `SurfaceRouteOptions` move from `http/common_routes.ts` to `server/surface_route.ts`
  - auth: `TOKEN_SURFACES` gains `app_surface`
  - testing: **breaking** `create_test_app_surface_spec` orders routes as `create_app_server` does (consumer routes, then bootstrap, RPC endpoint routes, and the surface route — bootstrap routes moved ahead of the RPC ones). New `surface_route?: boolean` option, symmetric with `AppServerOptions.surface_route` (off by default, as there) — pass `true` to both when production opts in. New `daemon_token?: boolean` option lists the `daemon_token` middleware layer `create_app_server` mounts when given a `daemon_token_state`; `default_in_process_suite_options` sets it (as `create_test_app` always mounts one) and now threads `app_options.surface_route` into its surface. Regenerate committed surface snapshots
  - testing: **breaking** remove `stub_app_deps` (unused; `create_stub_app_deps` builds a fresh one per call) and the `testing_reset_wiped_tables` alias (use `auth_integration_truncate_tables` from `testing/db.ts`)
  - actions: **breaking** `actions/register_action_ws.ts` no longer re-exports the `Action` type — import it from `actions/action_types.ts`
  - testing: `TestApp` and `TestAppForBootstrap` gain `server: AppServer`, the assembled server — read `audit_sse` (via `require_audit_sse(test_app.server)`) and the `ws_endpoints` transports from it instead of capturing them in a `create_route_specs` closure
  - testing: `_testing_reset` points `DaemonTokenState.keeper_account_id` at the seeded keeper after its transaction commits; a reset that rolled back (a throwing `reset_state`) left the cache on an account that never landed, and every later reset failed (500 `account_vanished`) until restart
  - testing: the Bun test-server adapter sets `Bun.serve`'s `websocket.maxPayloadLength` to twice the endpoint's `max_message_bytes`, so a grossly oversized message is refused before Bun buffers it toward its 16 MiB default (it closes with 1006); a message just over the limit still closes with `WS_CLOSE_MESSAGE_TOO_BIG` from the per-message check

### Patch Changes

- add `AuditEmitRoleGrantInput` and test helpers `create_stub_app_backend` and `create_loopback_app_server_options` ([cc23dfb](https://github.com/fuzdev/fuz_app/commit/cc23dfb))

  - auth: `AuditEmitRoleGrantInput<T>` names the `input` of `AuditEmitter.emit_role_grant_target`
  - testing: `create_stub_app_backend(options?)` (`testing/stubs.ts`) — a stub `AppBackend` with no database, for assembling a server in tests that never reach one; `create_stub_app_server_context` builds on it
  - testing: `create_loopback_app_server_options()` (`testing/app_server.ts`) — the loopback `create_app_server` options an in-process test server takes (`localhost` origins, the loopback proxy trusted, an empty env schema)
  - server: `create_app_server`'s rate-limiter resolution and config diagnostics are `resolve_rate_limiters` and `collect_config_diagnostics`, with `APP_SERVER_RATE_LIMITER_KEYS` naming the limiter options — exported as `@internal`; assembly is unchanged

## 0.128.0

### Minor Changes

- **breaking** fix: `create_app_server` releases what it acquired when assembly fails and on `close` ([eb647cd](https://github.com/fuzdev/fuz_app/commit/eb647cd))

  - auth: **breaking** `AuditEmitter.add_listener(listener)` returns a `() => void` remover for that registration. Removers are idempotent, and the same function registered twice is two registrations, each removed by its own remover. A `notify` in progress still runs a listener removed during its fan-out. A hand-written `AuditEmitter` must return a remover; `create_recording_audit_emitter` returns one with the same semantics, and `create_test_audit_emitter` still throws
  - actions: **breaking** `RealtimeCloser.add(closer)` returns a `() => void` remover for that addition, and `RealtimeCloser` gains `member_count(): number`. Membership stays by reference — a closer added twice is one member, reached once per close — but additions are counted: the closer stays a member until every addition is removed, so releasing a shared transport leaves it reachable for its other owners. Removers are idempotent
  - actions: `register_action_ws` (and so `register_ws_endpoint`) adds its transport to `connection_closer` as the mount's last step, so a mount that throws — an action registry that fails to compile — no longer leaves the transport a member. The addition is permanent; a hand-mounter that must release it passes `connection_closer: null` and adds the transport itself, holding the remover
  - server: `create_app_server` records a release for each thing it acquires that outlives assembly — the rate limiters it builds, the audit-log SSE listener, the WS auth guards and `extra_audit_handlers` it registers on `deps.audit`, and the audit stream registry and WS transports it adds to `deps.connection_closer`. When assembly throws at any step, the releases run last-first (one that throws is logged, the rest still run) and the original error is rethrown, so a failed assembly no longer leaves listeners, closer members, or limiter timers behind
  - server: `AppServer.close` runs the same releases after closing live connections and before closing the database, in place of disposing the built limiters. The backend's emitter and closer end as they were before assembly, so a failed assembly can be retried on the same backend, and a backend whose `close` you own (a test harness) can host another server
  - server: `create_app_server` adds the audit stream registry and each WS transport to `deps.connection_closer` itself, passing `connection_closer: null` to `create_audit_log_sse` and `register_ws_endpoint` — a WS mount that throws after creating its transport no longer leaves it on the closer
  - server: duplicate `ws_endpoints` paths and a `ws_endpoints` path colliding with a GET `RouteSpec` throw before any endpoint mounts and before `create_upgrade_websocket` is called

- **breaking** feat: `_testing_drain_effects` awaits in-flight audit writes, a real barrier for WS mutations ([651fa36](https://github.com/fuzdev/fuz_app/commit/651fa36))

  - auth: **breaking** `AuditEmitter` gains a required `drain_inflight(): Promise<void>` — waits until no fire-and-forget `emit` write is in flight, writes started while it waits included. `create_audit_emitter` takes `track_inflight?: boolean` (default `false`); only a tracking emitter waits, an untracked one resolves at once. Test binaries only — production never tracks. Twin of the Rust `fuz_auth` `AuditEmitter::new_with_inflight_tracking` / `drain_inflight`. A hand-written `AuditEmitter` must add it
  - testing: **breaking** `create_testing_drain_effects_action(audit: AuditEmitter)` takes the backend's emitter and awaits its `drain_inflight`; it returned `{ok: true}` without awaiting anything, a barrier only for HTTP mutations on a binary running `await_pending_effects: true`. A WS mutation is answered before its effects flush, so its audit write could still be in flight after the reply. `create_testing_actions` passes `deps.audit`; a test binary builds that emitter with `track_inflight: true`, or the drain waits for nothing
  - testing: `create_test_audit_emitter` and `create_recording_audit_emitter` implement `drain_inflight` as an immediate resolve — they write nothing
  - testing: `describe_cross_process_ws_tests` adds a case, gated on `capabilities.ws_account_actions` and `rpc_path`, that mints an API token over WS and reads its `token_create` audit row back after `_testing_drain_effects`
  - docs: the WS per-message effect flush runs after the reply and is not ordered against other frames on the socket — the actions docs said a message's effects completed before the next message dispatched

- **breaking** fix: `create_app_server` refuses a `transform_middleware` that moves or drops the trusted-proxy or auth middleware ([aac116c](https://github.com/fuzdev/fuz_app/commit/aac116c))

  - server: **breaking** assembly throws when the list `transform_middleware` returns doesn't keep the trusted-proxy spec and every auth middleware spec mounted exactly once at its original path (`'*'` for the proxy, `AUTH_MIDDLEWARE_PATH` for auth) in its original order — a transform that moves, drops, duplicates, reorders, wraps, or replaces one of those layers was accepted, while the endpoint auth-scope check kept assuming the auth stack was there, and a dropped proxy left `get_client_ip` answering `'unknown'` for every caller, so every IP-keyed rate limiter collapsed into one shared bucket. Layers added before the proxy, between it and the auth stack, between the auth specs, or after them are unaffected, as is a `{...spec}` copy. Each spec is matched by its `handler`, not its `name`. The check pins where those layers sit, not what added layers do — a layer you add runs with full context access. There is no opt-out: replacing the auth stack or the proxy with a custom one is refused
  - server: **breaking** `transform_middleware` receives shallow copies of the proxy and auth specs in a fresh array, never the originals the check compares against — so an in-place mutation (`spec.handler = wrapped`, `specs.splice(…)`) is refused like the same change made in a returned list, and a received spec is no longer `===` the factory's
  - auth: new `assert_middleware_stack_mounted(stack_specs, middleware_specs)` in `auth/middleware.ts`, the check both assemblies run
  - testing: **breaking** `create_test_app_surface_spec` runs the same check on its `transform_middleware` result, hands the transform copies the same way, and now mirrors the real middleware list — a stub `trusted_proxy` spec at `'*'` ahead of the stub auth stack — so a surface lists `trusted_proxy` first in `middleware` and in every route's `applicable_middleware`: regenerate committed surface snapshots and prepend `'trusted_proxy'` to `expected_api_middleware`. `create_stub_api_middleware` gives each stub spec its own pass-through handler instead of the shared `stub_mw` so the layers are distinguishable by identity

## 0.127.0

### Minor Changes

- feat: announce `rate_limiters: 'disabled_for_testing'` on stderr ([3ab8e78](https://github.com/fuzdev/fuz_app/commit/3ab8e78))

  - server: the first limiter `create_app_server` leaves `null` under `rate_limiters: 'disabled_for_testing'` prints `RATE_LIMITERS_DISABLED_BANNER` with `console.error`, once per module instance (once per spawned binary), so a silenced logger still shows it — the same line the Rust spine's `RateLimiterMode` prints. The surface warning stays
  - rate_limiter: add `RATE_LIMITERS_DISABLED_BANNER` and `announce_rate_limiters_disabled`

- **breaking** refactor: type surface generation on resolved WS endpoint specs ([3ab8e78](https://github.com/fuzdev/fuz_app/commit/3ab8e78))

  - http: **breaking** `generate_app_surface` and `create_app_surface_spec` take `ws_endpoints: ReadonlyArray<ResolvedWsEndpointSpec>`, and `AppSurfaceSpec.ws_endpoints` is `Array<ResolvedWsEndpointSpec>` — a spec without `allowed_origins` is now a compile error instead of a runtime throw. Resolve the server's list into each spec first with `resolve_ws_endpoints` (`actions/ws_endpoint_spec.ts`), as `create_app_server` does
  - testing: `create_test_app_surface_spec` still accepts unresolved `ws_endpoints`; without its `allowed_origins` option, a spec that declares none throws there, naming the fix

- **breaking** chore: remove the unused `ws_round_trip.ts` helpers and move the spine env-var names to `spine_surface_constants.ts` ([11efffa](https://github.com/fuzdev/fuz_app/commit/11efffa))

  - testing: **breaking** `keeper_identity` and `build_broadcast_api` are removed from `testing/ws_round_trip.ts`. For the identity, pass `{credential_type: 'daemon_token', roles: [ROLE_KEEPER]}` to `WsTestHarness.connect`; for the broadcast API, register the harness's `transport` on an `ActionDispatcher` and pass it to `create_broadcast_api` (`actions/broadcast_api.ts`)
  - testing: **breaking** `LOGIN_RATE_LIMIT_ENABLED_ENV`, `ACTION_RATE_LIMIT_ENABLED_ENV`, and `ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV` move from `testing/cross_backend/default_backend_configs.ts`, and `TS_SPINE_DIR_ENV` from `testing/cross_backend/ts_spine_backend_config.ts`, to `testing/cross_backend/spine_surface_constants.ts`; the values are unchanged

## 0.126.0

### Minor Changes

- **breaking** feat: `AppServer.close` owns shutdown, and a `rate_limiters` mode turns every omitted limiter off for tests ([dde7d4d](https://github.com/fuzdev/fuz_app/commit/dde7d4d))

  - `AppServer.close` closes every live connection and disposes the rate limiters `create_app_server` built. In order: it stops the `auth_cleanup` schedule, closes every connection on `deps.connection_closer` (each WebSocket with the new `WS_CLOSE_GOING_AWAY`, 1001 (reason `WS_CLOSE_GOING_AWAY_REASON`) — a client reconnects rather than treating its session as revoked — and each audit stream, transports supplied through `WsEndpointSpec.transport` or added by hand included; a close that throws is logged and the shutdown goes on), disposes the limiters it built for omitted options (never one passed in, which its caller owns), then closes the database. It used to stop the schedule and close the database only, leaving sockets, heartbeats, streams, and limiter timers running
  - `AppServer.close` is idempotent: a second call settles with the first one's outcome (a failed close is not retried), and concurrent calls share one shutdown
  - **breaking** `ConnectionCloser` gains a required `close_all_sockets(): number` — close every connection, the shutdown close; never a revocation, and no `ConnectionCloseTarget` variant. `BackendWebsocketTransport.close_all_sockets` closes pending and admitted connections with `WS_CLOSE_GOING_AWAY`, removing and aborting each as a revocation does; `create_sse_connection_closer` maps it to the new `SubscriberRegistry.close_all`; `RealtimeCloser` fans it out with the same per-member error isolation as its other closes; `noop_connection_closer` returns `0`. A hand-written `ConnectionCloser` must add it
  - `RateLimiterMode` (`rate_limiter.ts`, `'enforced' | 'disabled_for_testing'`, the twin of the Rust `fuz_auth::RateLimiterMode`) and `AppServerOptions.rate_limiters?: RateLimiterMode`, default `'enforced'`. It decides only what an omitted `*_rate_limiter` option becomes — a default instance, or `null` under `'disabled_for_testing'`; an explicit instance or `null` always wins, so a rate-limit test enables just the limiter it pins. Never `'disabled_for_testing'` in production
  - every disabled rate limiter is a surface warning (category `security`, was `config` for the three IP auth limiters, logged by `log_startup_summary`): one per explicit `null` under `'enforced'` — the account and action limiters now too, not just the three IP auth limiters, whose message changes to `<surface> IP rate limiter explicitly disabled (null)` — and one for the mode under `'disabled_for_testing'`
  - the account action limiter's TSDoc said it keyed on the actor; it keys on the account. `AppServerContext`'s limiter TSDoc said `null` meant "not configured"; an omitted limiter is a default instance unless the mode disables it
  - testing: **breaking** `create_test_app` and `create_test_app_for_bootstrap` set `rate_limiters: 'disabled_for_testing'` instead of nulling the five auth limiters, so the action limiters are off too — they ran live defaults despite the "disables rate limiters" TSDoc. A test that relied on them passes its own through `app_options`. `cleanup()` is the server's idempotent `close`, so it also closes live connections and disposes the built limiters
  - testing: **breaking** `RecordedClose` is a union — `{method: 'session' | 'token' | 'account', id: string} | {method: 'all', id: null}` — and `create_recording_closer` records `close_all_sockets` as `{method: 'all', id: null}`; `assert_close_call` accepts both

- **breaking** feat: the TS spine test binary serves its full action set on WebSocket, and the WS action rate-limit suite drives the account axis at the WS dispatcher ([b63a06c](https://github.com/fuzdev/fuz_app/commit/b63a06c))

  - testing: **breaking** `full_spine_rpc_endpoints` is replaced by `build_full_spine_mount(deps, options)` (`testing/cross_backend/full_spine_mount.ts`), returning `FullSpineMount` (`{rpc_actions, ws_actions}`) built from one action list: the RPC list is `build_full_spine_rpc_actions`'s, and the WS list is `protocol_actions` plus every RPC action not already among them. Mount `rpc_actions` on an `rpc_endpoints` entry at `SPINE_RPC_PATH` and `ws_actions` on the `ws_endpoints` entry
  - testing: fuz*app's own spine binary mounts that WS list on `/api/ws` (it mounted the protocol and account actions), so its WS method set matches the Rust `testing_spine_stub`, which serves one registry on RPC and WS — cell verbs, admin, role-grant-offer, actor resolvers, and the daemon-token-gated `\_testing*\*` actions included
  - testing: `describe_ws_action_rate_limit_cross_tests` adds two `cell_create` cases over a real socket — refused with `rate_limited` on the WS call past the cap, and one account budget across HTTP RPC and WS — pinning the account axis of both spines' WS dispatchers

- **breaking** feat: the test-server core mounts WebSockets through `ws_endpoints` on every runtime, and the spine backend configs take an action rate-limit switch ([283f701](https://github.com/fuzdev/fuz_app/commit/283f701))

  - testing: **breaking** `start_testing_server`'s `build_app` takes a `BuildTestingAppContext` (`{prepare_websocket}`) and returns `{app, close}` — `BuiltTestingApp.mount_websocket` is gone. A build mounts its WebSocket endpoints through `create_app_server`'s `ws_endpoints`, passing `context.prepare_websocket({max_message_bytes?})` as `create_upgrade_websocket`; the core attaches it to the server after `serve` (Node's `injectWebSocket`). Migrate a hand mount by moving its `register_ws_endpoint` arguments into a `WsEndpointSpec` (a shared transport goes in `transport`, which `create_app_server` adds to the backend's closer and guards on the audit chain) and dropping the manual `create_ws_auth_guard` listener
  - testing: **breaking** `TestingServerAdapter.prepare_websocket` is `(options?: PrepareWebsocketOptions) => PreparedWebsocket`, no longer `(app) => …`, and `PreparedWebsocket` carries `create_upgrade_websocket: (app: Hono) => UpgradeWebSocket` in place of `upgrade_websocket`. The Node adapter sets its `ws` server's `maxPayload` to `max_message_bytes` (default `DEFAULT_WS_MAX_MESSAGE_BYTES`; `@hono/node-ws` takes no option for it, and `ws` defaults to 100 MiB), so an oversized message is refused at the frame layer with the same `WS_CLOSE_MESSAGE_TOO_BIG`. A build raising an endpoint's `max_message_bytes` must pass the same value to `prepare_websocket`, or Node refuses the larger messages. A hand-written adapter must follow the new shapes
  - testing: on SIGINT/SIGTERM the core starts the listener's `shutdown`, runs `close`, then awaits the drain — it awaited the drain first, which open WebSockets held until `close` ended them
  - testing: `ACTION_RATE_LIMIT_ENABLED_ENV` (`FUZ_ACTION_RATE_LIMIT_ENABLED`) and `ACTION_RATE_LIMIT_MAX_ATTEMPTS_ENV` (`FUZ_ACTION_RATE_LIMIT_MAX_ATTEMPTS`) beside `LOGIN_RATE_LIMIT_ENABLED_ENV`, with `action_rate_limit_env` (taking `ActionRateLimitEnvOptions`); `enable_action_rate_limit?` and `action_rate_limit_max_attempts?` on the `ts_spine_*_backend_config` and `rust_spine_stub_backend_config` options set them. Both spine binaries then build one IP and one account action limiter, shared by their RPC and WS endpoints, and refuse to boot on a cap without the flag
  - testing: `describe_ws_action_rate_limit_cross_tests` (`testing/cross_backend/ws_action_rate_limit.ts`, options `WsActionRateLimitCrossTestOptions`) — action rate limiting over a real WebSocket on backends started with that switch: an account-limited action refused past the cap, one account budget across HTTP RPC and WS, the per-IP axis keyed by the forwarded client IP on both transports, and the account axis charged at the RPC dispatcher (`cell_create`, sharing its bucket with `account_token_create`)
  - testing: `create_ws_transport` takes `headers?` for extra upgrade headers, such as `X-Forwarded-For`

- **breaking** feat: `ws_endpoints` auto-mounts on Node too, through a `create_upgrade_websocket` factory, and the low-level action dispatchers take their rate limiters explicitly ([1a87a28](https://github.com/fuzdev/fuz_app/commit/1a87a28))

  `create_app_server` builds the Hono app, and Node's `@hono/node-ws` can only make its `upgradeWebSocket` from that app (`createNodeWebSocket({app})`), so a Node server could not use `ws_endpoints` and mounted its WebSocket endpoint by hand — and a hand mount got none of what the auto-mount supplies: the action rate limiters (the low-level functions defaulted them to off), the surface entry, the order ahead of `post_route_middleware` and static serving, the path-collision guards, the audit guard.

  - **breaking** `AppServerOptions.upgradeWebSocket?: UpgradeWebSocket` is replaced by `create_upgrade_websocket?: (app: Hono) => UpgradeWebSocket`. `create_app_server` calls it once, with the app it builds (the same instance as `AppServer.app`), before mounting — and only when `ws_endpoints` resolves non-empty. Deno and Bun pass `create_upgrade_websocket: () => upgradeWebSocket`; Node passes `(app) => (node_ws = createNodeWebSocket({app})).upgradeWebSocket` and calls `node_ws.injectWebSocket(server)` after `serve()` — the hand-mount recipe is gone from docs/usage.md
  - **breaking** `create_rpc_endpoint`, `register_action_ws`, and `register_ws_endpoint` require `action_ip_rate_limiter` and `action_account_rate_limiter` (`RateLimiter | null`, no default). They defaulted to `null`, so a direct mount ran its `rate_limit` actions unthrottled by omission; pass the instances the other transport uses, or `null` to turn a check off. `create_app_server` already passes its own to every endpoint it mounts
  - **breaking** an `rpc_endpoints` or `ws_endpoints` path outside the auth middleware's scope throws at assembly — there no session or bearer is parsed, so every call or upgrade would be unauthenticated. The scope is the new `AUTH_MIDDLEWARE_PATH` (`'/api/*'`, `auth/middleware.ts`), the default `create_auth_middleware_specs` mounts on, matched the way Hono matches it (`/api` itself is inside). The check is the exported `assert_endpoint_in_auth_scope` (same module), and `create_test_app_surface_spec` runs it too, so a surface snapshot can't record an endpoint the real server refuses to mount
  - `WsEndpointSpec.allowed_origins` is optional and defaults to `AppServerOptions.allowed_origins`; set it only to narrow one endpoint. `resolve_ws_endpoints` (`actions/ws_endpoint_spec.ts`, returning the exported `ResolvedWsEndpointSpec`) fills the default in, and the mount and the surface both read the result. `register_ws_endpoint` called directly still requires it
  - **breaking** surface generation throws on a WS endpoint spec with no `allowed_origins` — the surface records the exact patterns the upgrade checks. `create_test_app_surface_spec` gains an `allowed_origins` option to resolve origin-less specs the way `create_app_server` does
  - testing: **breaking** `create_stub_upgrade`'s middleware records an upgrade request instead of passing every request to `next()`: a request with `Upgrade: websocket` is answered `200` and recorded in the new `upgrades` list (`StubUpgradeRecord` — the real `Context` and the endpoint's events factory), so a test can send the upgrade through an assembled app's whole middleware chain (`app.request('/api/ws', …)`: origin, session or bearer, client IP) and build the socket from the `Context` it produced. A request without the header still goes to `next()`, as with the real adapters

## 0.125.0

### Minor Changes

- **breaking** chore: the Bun and Deno testing server adapters import from `@hono/bun` and `@hono/deno`, now optional peer deps ([059dfc0](https://github.com/fuzdev/fuz_app/commit/059dfc0))

  - **breaking** `testing/cross_backend/testing_server_bun.ts` and
    `testing/cross_backend/testing_server_deno.ts` import from `@hono/bun` and
    `@hono/deno` instead of the deprecated `hono/bun` and `hono/deno` - install
    the one you use (both need `hono` >=4.13.9)

## 0.124.0

### Minor Changes

- **breaking** feat: `ColumnLayout`'s aside column is no longer a landmark, and `AppShell`'s content floor is the small viewport ([029cb01](https://github.com/fuzdev/fuz_app/commit/029cb01))

  - **breaking** the aside column is a plain `<div>`, not a complementary
    `<aside>`, as with `AppShell`'s sidebar - render the landmark inside the
    `aside` snippet, a `<nav aria-label>` for navigation links (a snippet that
    already renders one needs only the `toggle_label` rename)
  - **breaking** `aside_label` is renamed to `toggle_label` (default `'menu'`),
    since it now only names the stacked toggle
  - `AppShell`'s `.app-shell-content` floor is `min-height: 100svh`, not
    `100vh`, so on mobile it never scrolls the page with the toolbar shown and
    doesn't relayout as the toolbar moves

## 0.123.0

### Minor Changes

- **breaking** feat: `ColumnLayout` stacks below fuz_css's `sm` width, its aside hidden behind a toggle ([c8b9fa2](https://github.com/fuzdev/fuz_app/commit/c8b9fa2))

  Below 640px of its own width at the default font size - a container query,
  so a nested layout decides for itself - `ColumnLayout` stacks its columns
  and hides the aside by default behind a toggle button. Opened, the aside
  sits in flow above the content and pushes it down, scrolled into view under
  the toggle; navigation closes it. With a bounded height, the stacked layout
  scrolls as one column and the toggle sticks to its top; under a parent that
  grows with its content, the page scrolls and the toggle scrolls away with
  it. Wider than that, it renders as before.

  - the new `aside_label` prop (default `'menu'`) is the toggle's text and
    the `<aside>`'s `aria-label`
  - **breaking** the root is now an `inline-size` query container, so a
    layout placed where it would shrink to fit its content collapses to zero
    width - give it a width from its context
  - **breaking** the columns sit in a new inner element, so `.column-fixed`
    and `.column-fluid` are no longer children of `.column-layout`
  - **breaking** `ColumnLayout` now imports `$app/navigation`, so it needs the
    SvelteKit runtime, as `AppShell` does
  - `--column_toggle_bg` sets the stacked toggle bar's background (default
    `--shade_00`)

## 0.122.0

### Minor Changes

- **breaking** deps: bump @fuzdev/fuz_css@0.65.0 and add it as an optional peer dependency (`>=0.65.0`) ([50b7f93](https://github.com/fuzdev/fuz_app/commit/50b7f93))

  The `ui/` components use the 0.65 class names - `palette_X` chips and buttons,
  `sized_sm`, and `background-color:var(--bg_100)` on confirm buttons - so
  consumers styling them with fuz_css need 0.65 or later.

## 0.121.0

### Minor Changes

- **breaking** deps: bump @fuzdev/fuz_util@0.70.0 ([c4287f3](https://github.com/fuzdev/fuz_app/commit/c4287f3))

## 0.120.0

### Minor Changes

- **breaking** deps: bump @fuzdev/fuz_util@0.69.0 ([034ce69](https://github.com/fuzdev/fuz_app/commit/034ce69))
- **breaking** refactor: `PgFactStore.put_ref` and the external fetcher seam are removed ([f0ed71a](https://github.com/fuzdev/fuz_app/commit/f0ed71a))

  `put_ref(url, size, options)` registered a fact whose bytes lived at a URL managed outside the store, and reads of external rows went through an injectable `FactExternalFetcher` whose default was `globalThis.fetch`. The disk CAS does the job `put_ref` had — `put` and `put_stream` write bytes over `embedded_threshold` under `disk_root` and record a `file:<shard>/<rest>` URL — so the store writes no `external_url` but its own, and reads external bytes from nowhere but its own disk CAS. The Rust spine's `fuz_fact` twin drops the same surface.

  - **breaking** `PgFactStore.put_ref` is gone, with the `FactStore` interface member it implemented: this release needs the `@fuzdev/fuz_util` release whose `FactStore` has no `put_ref`. A caller holding bytes at an external URL reads them itself and hands them to the store — `put(bytes)` for a buffered body, `put_stream(stream, max_bytes)` for one too large to buffer — with `disk_root` and `fs` configured so content over `embedded_threshold` lands in the disk CAS. The store keeps a copy of the bytes; it no longer points at someone else's
  - **breaking** `FactExternalFetcher`, the `fetcher` option on `PgFactStore` (`PgFactStoreDeps`), `create_default_fetcher`, and `create_file_fact_fetcher` (with its module `server/file_fact_fetcher.ts` and `FileFactFetcherOptions`) are removed. Drop the `fetcher` option and configure `disk_root` + `fs`; the store reads its disk CAS itself
  - **breaking** `create_disk_fact_fetcher` (`db/fact_disk_storage.ts`) is replaced by `read_fact_bytes_from_disk(deps, facts_dir, url)`, the plain read `get` calls — the same `file:<shard>/<rest>` parse in front of the same path join. `FactDiskStorageDeps` no longer asks for `read_file_stream`
  - **breaking** `PgFactStore.get` never makes a network request. A row whose `external_url` is not a `file:<shard>/<rest>` URL, and any external row on a store with no `disk_root` + `fs`, reads as `null` with a warning that names the hash — both went to `globalThis.fetch` before on a store with no disk CAS and no injected `fetcher`. The serve routes already answered `404` for a non-`file:` URL, so `get` and serving now agree. A disk-backed read is unchanged: bytes are verified against the hash, and a failed read or a mismatch warns and returns `null`
  - rows an earlier `put_ref` wrote stay. One whose URL is a `file:<shard>/<rest>` URL into the store's `disk_root` reads as before; any other reads as `null` — `delete` the row before re-`put`ting the bytes, since the insert is `ON CONFLICT DO NOTHING`
  - the error an oversize `put` throws when no disk CAS is configured names the fix: `fact bytes exceed embedded threshold (… > …) and no disk CAS is configured; set disk_root and fs to store them on disk`
  - the `fact` schema and its migration are unchanged: `external_url` stays free text, and `query_put_fact` still inserts what it is given

## 0.119.0

### Minor Changes

- **breaking** feat: a scheduled auth cleanup whose session sweep closes the connections it sweeps ([1dfd561](https://github.com/fuzdev/fuz_app/commit/1dfd561))

  `run_auth_cleanup` deleted expired session rows without closing the WebSockets and audit streams they had opened, and nothing scheduled it. A connection never re-reads its session, and once the row is gone `account_session_revoke` has nothing left to close for — so a swept session's connections ran until they disconnected. The sweep now closes what it sweeps, and a scheduler runs it: with the cleanup scheduled, a connection outlives its session's expiry by at most one cleanup interval. Twin of the Rust spine's `fuz_auth::auth_cleanup` (`cleanup_expired_sessions`, `spawn_auth_cleanup`). docs/security.md §Connection Admission, "What remains".

  - `cleanup_expired_sessions(deps)` (`auth/cleanup.ts`) deletes the expired sessions in a transaction of its own and closes each one's connections by session id after the commit — never the account's other sessions. A transaction that fails once the delete has answered still closes (the sessions are expired either way) and throws after the closes; the next pass deletes the rows it left. A closer that throws for one session is logged and the rest still close. No audit row is written for a swept session. `run_auth_cleanup` runs it, then the offer sweep; `AuthCleanupResult` is unchanged
  - **breaking** `AuthCleanupDeps` requires `connection_closer: ConnectionCloser`. `AppDeps` satisfies it, so `run_auth_cleanup(backend.deps)` needs no change; a hand-built deps object passes the closer its transports were added to, or `noop_connection_closer` where no process holds connections on that database
  - **breaking** `query_session_cleanup_expired` returns the deleted sessions' ids (`Array<string>`, their token hashes) instead of a count — `.length` is the count. Run it in a transaction and close for the ids after the commit, or call `cleanup_expired_sessions`
  - `start_periodic(name, interval_ms, pass, log)` (new module `periodic.ts`) returns `{stop}` (`PeriodicTask`): the loop a scheduled sweep runs on, twin of the Rust spine's `fuz_sys::periodic::spawn_periodic`. A pass at once, then one per interval, start to start. Passes never overlap, and a pass that overruns its interval delays the next one instead of bursting. A failed pass is logged at `warn` with the task's name and its error, and the next interval retries. The timer is unref'd. An interval that is not a positive finite number, or exceeds `PERIODIC_INTERVAL_MS_MAX` (the largest delay a timer honors), throws at the call. `stop()` ends the schedule at once, resolves when a pass in progress has finished, and never rejects — the Rust task drops that pass instead. The wait has no bound of its own. Use it for a consumer's own sweeps in place of a bare `setInterval`
  - `start_auth_cleanup(deps, {interval_ms?})` runs `run_auth_cleanup` on that loop every `DEFAULT_AUTH_CLEANUP_INTERVAL_MS` (10 minutes, the Rust spine's `DEFAULT_AUTH_CLEANUP_INTERVAL`) unless given another interval; a pass that swept something logs its counts at `info`
  - `create_app_server` takes `auth_cleanup?: boolean | {interval_ms?: number}`, **off by default**: it starts the schedule over `backend.deps` as the last step of assembly, and `AppServer.close` stops it — waiting for a pass in progress — before closing the database. Production servers should turn it on; the Rust spine's servers all schedule the twin. An in-process test harness leaves it off, since a background pass deletes rows and writes audit rows mid-test; a cross-process test binary may schedule it when nothing its suites seed is already expired
  - what remains: an expired API token's connection is still not closed — its row is not swept, and `account_token_revoke` still closes it; a server that does not schedule the cleanup closes nothing on expiry; closes are per-process
  - testing: `create_test_app` and `create_test_app_for_bootstrap` leave `auth_cleanup` off, and their `cleanup()` is now the assembled server's `close`, so a suite that opts in through `app_options` has the schedule stopped

- **breaking** feat: `AuthState` answers role gates from global grants; the scope-blind `roles` is gone ([d823796](https://github.com/fuzdev/fuz_app/commit/d823796))

  - `AuthState` gains a global-role view: `global_roles` (a reactive `ReadonlySet<string>` — the roles of active grants whose `scope_id` is `null`), `has_global_role(role)`, and `is_admin` (a global `admin` grant). This is the rule the server's role gates apply (`has_scoped_role(ctx, role, null)`): a grant scoped to one resource confers its role there only, and a scoped `admin` grant confers nothing. Gate role-dependent UI on these — `auth.is_admin` for admin UI, `auth.has_global_role(role)` for an app role
  - **breaking** `AuthState.roles` is removed. It listed the role of every active grant with the scope dropped, so `roles.includes('admin')` was true for an account whose only `admin` grant was scoped to one resource — admin UI for an account the server refuses. Replace a role gate with `is_admin` / `has_global_role(role)`; for the role names at every scope, map `active_role_grants`
  - **breaking** for a subclass of `AuthState` that defines its own `is_admin`, `global_roles`, or `has_global_role`: under `noImplicitOverride` it no longer typechecks. Delete the member when it asks the same question (a hand-rolled `role === ROLE_ADMIN && scope_id === null` does), otherwise mark it `override`; a subclass getter over the base's `is_admin` or `global_roles` has to become a field
  - `has_global_role(role_grants, role, now?)` (`auth/account_schema.ts`) is the same check as a pure function over any list of grants — an active grant of `role` with `scope_id === null`, where active is `is_role_grant_active`. Use it in place of a hand-rolled global-grant predicate
  - fix: `AdminAccounts`' `+ role` button, which offers the role globally, is no longer hidden by a grant or pending offer of that role scoped to one resource — only by a global grant or a pending global offer. The test is the new `can_offer_global_role(entry, role)` (`ui/admin_accounts_state.svelte.ts`)

- **breaking** fix: every revocation closes its live connections, after its transaction commits ([74bf080](https://github.com/fuzdev/fuz_app/commit/74bf080))

  A WebSocket and an SSE stream are authorized once, at open, so a revocation reaches an open connection only when something closes it. Closes used to run inside the revoking request's transaction, before the commit, and only where a `connection_closer` had been passed; the audit listeners closed when the audit row landed, unordered against the commit; an account delete or purge closed no audit stream; and a session or token evicted by its cap closed nothing. A connection opening during a revocation could be admitted on the dead credential, and some revocations left connections open for their lifetime. Every revocation now closes what it revoked, on every transport, once its transaction has committed — the order the Rust spine keeps (`SocketRevoker`, `queue_socket_close`, `RealtimeRevoker`). docs/security.md §Closing on Revocation.

  - `queue_connection_close(ctx, closer, target)` (`actions/connection_closer.ts`) queues a close on the request's post-commit queue: it runs after the handler's transaction commits and is dropped when the handler throws. `ConnectionCloseTarget` is `{kind: 'session', session_token_hash}` / `{kind: 'token', api_token_id}` / `{kind: 'account', account_id}`; `close_connections(closer, target)` closes at once. Every revocation handler goes through it: `account_session_revoke`, `account_session_revoke_all`, `account_token_revoke`, `admin_session_revoke_all`, `admin_token_revoke_all`, `account_delete`, `account_purge`, `POST /logout`, `POST /password`
  - **breaking** a revocation's close now runs after its commit and never for a revocation that rolled back. A failed audit write still closes — the close does not ride on it
  - the caps close what they evict: `POST /login` closes the connections of each session its cap evicted, and `account_token_create` those of each evicted token. **Breaking** `query_session_enforce_limit` and `query_api_token_enforce_limit` return the evicted ids (`Array<string>`) instead of a count, and `create_session_and_set_cookie` returns the evicted sessions' token hashes instead of `void`
  - **breaking** `connection_closer` is a required capability, not an optional per-factory option. `AppDeps.connection_closer` is a `RealtimeCloser` — one `ConnectionCloser` over every transport added to it (`create_realtime_closer()`, `add(closer)`) — created by `create_app_backend` (or passed as its new `connection_closer` option). `create_app_server` adds each WebSocket transport it mounts and its audit stream registry, so a server assembled from `ctx.deps` needs no wiring. `AccountRouteOptions.connection_closer`, `AccountActionOptions.connection_closer`, and `AdminActionOptions.connection_closer` are removed: `create_account_route_specs` reads it off `RouteFactoryDeps`, and `create_account_actions` / `create_admin_actions` / `create_standard_rpc_actions` take the new `RevokingActionFactoryDeps` (`ActionFactoryDeps` plus `connection_closer`). A hand-built deps object must supply it; `noop_connection_closer` satisfies the action factories for a backend with no live connections
  - **breaking** `register_action_ws` / `register_ws_endpoint` and `create_audit_log_sse` take a required `connection_closer: RealtimeCloser | null` and add their transport to it. `null` is the explicit opt-out. `create_sse_connection_closer(registry)` adapts any `SubscriberRegistry` to `ConnectionCloser`
  - **breaking** `ConnectionCloser.close_sockets_for_account` takes the branded `Uuid`, so a `BackendWebsocketTransport` is assignable to it
  - **breaking** the audit emitter announces a **success** row to its listeners only after the request's transaction commits, and never when the handler throws; a **failure** row is still announced as soon as it is written. The write itself is unchanged — eager, pool-routed. `AuditEmitterContext` gains `post_commit_effects` (`RouteContext` and `ActionContext` already carry it), as does `DbRouteDeps`'s `audit.emit` context. `emit_pool` writes then notifies, as before
  - the revocation listeners dispatch on one table. `audit_event_revocation_scopes` (`auth/audit_log_schema.ts`) declares what a successful row of each builtin event invalidates — `RevocationScope`: `none` / `session` / `token` / `account` / `role` — and `to_revocation_scope(event_type)` reads it; an event type fuz_app does not define is `none`. **Breaking** `create_ws_auth_guard` now also closes on `logout`, `account_delete`, and `account_purge`, and takes any `ConnectionCloser`; `create_sse_auth_guard` now also closes on `account_delete`, `account_purge`, and — by token id — `token_revoke`. `create_ws_logout_closer`, `ws_disconnect_event_types`, and `disconnect_event_types` are removed; drop the logout closer from a hand-wired listener chain
  - the audit stream registers a bearer's stream under its API token id as well as its account id, so a consumer that widens the route's session-only credential gate still has a revoked token's stream closed
  - a route or action handler that revokes now needs `post_commit_effects` on its context. `create_app_server` and the WebSocket dispatcher provide it; a bare harness that mounts the account routes must set both queues, as `create_test_app_from_specs` does
  - a WebSocket that revokes the credential its own socket runs on reads the reply to that request before the `WS_CLOSE_SESSION_REVOKED` close
  - a close never waits for the audit write: the post-commit queue runs before the request's in-flight pool writes are awaited, on the WebSocket dispatcher and in `await_pending_effects` mode alike
  - a connection that throws while closing no longer spares the rest: `RealtimeCloser`, `BackendWebsocketTransport`'s `close_sockets_for_*`, and `SubscriberRegistry.close_by_identity` attempt every match, then throw the first error
  - an RPC action whose result cannot be serialized answers a JSON-RPC `internal_error` instead of a bare 500, so the post-commit effects of its committed transaction — a revocation's closes among them — still run; the WebSocket dispatcher answers `internal_error` for such a result too, instead of rejecting with no reply
  - what remains: a role revocation closes an audit stream through the audit listener alone, so a failed audit write leaves a stream already open on that role open; expiry is not a revocation — an expired session's connections are closed by the auth cleanup's session sweep where it is scheduled (the companion change in this release), and an expired API token's are not; a commit whose acknowledgement is lost drops its queued closes; closes are per-process — docs/security.md §Connection Admission
  - testing: **breaking** `create_recording_closer` takes no argument and `RecordedClose` drops `at`; `create_emit_ordering_audit_factory` and `AuditEmitMarker` are removed — the close-before-emit order they instrumented no longer exists
  - testing: `describe_cross_process_ws_tests` gains two cases — an account delete closes the deleted account's socket (gated on `capabilities.account_lifecycle`), and a socket that revokes its own sessions is closed, after its reply. **Breaking** the second is gated on the new `BackendCapabilities.ws_account_actions` (the WS endpoint mounts the account actions) and reads the new `ws_self_revocation_reply` — `true` for the TS family, `false` for the Rust family, whose socket loop drops the response once the connection is closed — so a hand-written capabilities literal must declare both. `describe_cross_process_sse_tests` gains the account-delete case for the audit stream, and `describe_session_cap_cross_tests` takes an optional `ws` to assert that a session the cap evicts has its socket closed

- **breaking** feat: `format_db_status` renders the Rust `fuz_db` report layout ([a70569b](https://github.com/fuzdev/fuz_app/commit/a70569b))

  - `format_db_status` now prints the same body as the Rust twin's `format_db_status`, byte for byte for a connected status: lowercase `tables:` / `migrations:`, table rows directly under the count, one aligned line per namespace with its state (`up-to-date`, `PENDING <n>`, or `DIVERGED`), `applied/declared`, and `latest:` (the last applied name, `(none)` when nothing is applied), then a `diverged:` or `pending:` detail line
  - the `migrations:` header always prints, even with no namespaces; the `Connection: OK` line is gone; a failed connection renders `  connection: FAILED (<error>)`
  - divergence detail quotes names in backticks (`` database has `cell_v0`, code has `full_cell_schema` ``), matching the Rust `Divergence` `Display`
  - the output ends in a newline — a script printing it with `console.log` should `trimEnd()` it first
  - fix: a binary-older namespace (more applied than the code declares) reports `applied/declared` (`3/2`), not `3/3`
  - add `display_db_url`, the twin of the Rust CLI's URL display, for a status script's `url:` line: it renders `postgres://[user@]host:port[/dbname]` from the URL as node-postgres reads it (a `user`, `host`, or `port` query parameter overriding the URL's), percent-encodes the user and database name, never prints the password, query, or fragment, and prints `(not a URL; hidden)` when there is no plain host, the user looks misparsed, or the URL holds a malformed escape

- **breaking** feat: per-account WebSocket connection cap, and a client that stays closed when superseded ([8c1abf6](https://github.com/fuzdev/fuz_app/commit/8c1abf6))

  - `BackendWebsocketTransport` caps concurrent connections per account at `DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT` (50) by default, counting every credential type. The policy is evict-oldest: a connection past the cap is always admitted and the account's oldest closes with the new `WS_CLOSE_CONNECTION_LIMIT` (4004, reason `connection limit`) — the same cap, policy, code, and reason as the Rust spine's `fuz_realtime` `ConnectionRegistry`. **Breaking** for an account that holds more than 50 sockets on one transport (a service account fanning out, say): its oldest now close. Raise the cap or pass `null` to disable it
  - the cap is the new `max_connections_per_account` option (`number | null`): on `new BackendWebsocketTransport({max_connections_per_account})`, or on `WsEndpointSpec` / `register_ws_endpoint` / `register_action_ws` for the transport the mount creates. Passing it alongside a supplied `transport` throws, as does a value that isn't a positive integer or `null`
  - an eviction logs `ws: connection cap closed oldest` at info with `{account_id, closed, max}` — the Rust spine's line — through the transport's new `log` option — a `[ws]` logger when unset, `null` to silence — which also takes the transport's send and close failures in place of `console.error`; `register_action_ws` passes its own logger to the transport it creates
  - `FrontendWebsocketClient` treats a `WS_CLOSE_CONNECTION_LIMIT` close as closed until the user acts: status `closed`, no auto-reconnect (a reconnect would close a newer socket in turn, so clients past the cap would close each other in a loop), pending and queued requests rejected with `service_unavailable`. It is not `revoked` — the new reactive `superseded` getter is `true` until the next `connect()`, which reopens. It used to reconnect on this code, which looped against a Rust backend above the cap. `socket_status_to_async_status` is unchanged: a superseded close reads `initial`, like any other close the client isn't retrying. An app that connects on its own when its status reads `initial` must also check `superseded`, or it rebuilds the loop
  - **breaking** `BackendWebsocketTransport.remove_connection` takes the `connection_id` that `register_pending` / `add_connection` returned, not the `WSContext`, matching the Rust registry's `remove_connection(id)`. This fixes a leak: `hono/bun` hands each socket event its own `WSContext`, so a close never matched the registered connection and every socket a Bun server had ever accepted stayed in the transport (still broadcast to, and now counted toward the cap)
  - **breaking** `on_socket_close` runs after the connection is removed from the transport, not before, so a slow hook can't hold a dead entry that broadcasts still target and the cap still counts. The hook's `connection_id` and `identity` are the open-time values, as before; a hook that read the closing connection back out of the transport (`get_connection_count`, `send_to_account` reaching the closing socket) no longer finds it
  - testing: `describe_ws_connection_cap_cross_tests` (`testing/cross_backend/ws_connection_cap.ts`) pins the cap over a real upgrade — one socket past it closes exactly the oldest with the code and reason above, and a closed connection frees its slot. `max_connections_per_account` names a backend's own cap; `null` skips
  - testing: **breaking** `WsClient` gains `close_reason` (the text sent with `close_code`, `null` while open), implemented by `create_ws_transport` and `create_ws_test_harness`; a custom `WsClient` must add it

- **breaking** fix: re-check the credential when a WebSocket or audit SSE stream opens, and stop dispatching on a socket the server closed ([1bce347](https://github.com/fuzdev/fuz_app/commit/1bce347))

  A WebSocket or SSE stream is authorized once, at open, and only a revocation's close ends it — but a close reaches only connections that are registered. The credential was read before the upgrade and the connection registered after it, so a session revoke, logout, password change, token revoke, or account delete landing in between closed nothing: the connection opened on the dead credential and kept it, and on a WebSocket it could evict a live socket of the same account past the connection cap. Both transports now register the connection **pending**, re-read the credential, and only then admit it — the same admission the Rust spine's `fuz_realtime` runs.

  - `BackendWebsocketTransport` registers in two phases, under the Rust registry's names: `register_pending(ws, token_hash, account_id, api_token_id?, abort_controller?)` then `admit(connection_id)`. A pending connection is closed by every `close_sockets_for_*` and is otherwise inert — no broadcast, `broadcast_filtered`, `send_to_account`, or `request_connection` reaches it, no count includes it, and the cap neither counts it nor evicts for it. `admit` returns `false` when a revocation closed the registration meanwhile, and evicts nothing; the cap's eviction happens at admission. `add_connection` stays as the one-step form for a connection with nothing revocable behind it. `is_registered(connection_id)` answers whether a connection is registered and admitted, and `get_pending_connection_count()` counts the registrations awaiting admission; `get_connection_count()` counts admitted connections only
  - **breaking** `register_action_ws` admits in `onOpen`: pending, then `revalidate_resolved_auth` against the endpoint's `db`, then `admit`. A socket whose credential was revoked mid-upgrade closes with `WS_CLOSE_SESSION_REVOKED` (4001, reason `Session revoked` — the frame a revoked socket gets); one whose re-check failed closes with the new `WS_CLOSE_INTERNAL_ERROR` (1011, reason `internal error`) rather than being admitted unchecked. A refused socket evicts nothing and runs neither lifecycle hook. Every WebSocket open now costs the re-read's queries, and `db` must be the pool-level `Db`. The credential comes from `get_resolved_auth(c)` — the keys the auth middleware set, `AUTH_SESSION_TOKEN_HASH_KEY` included — instead of re-hashing `c.get('auth_session_id')`, so a custom session context key works; a hand-built upgrade context must set that key (the fuz_app harnesses do), and an upgrade with no resolved credential throws before the socket exists
  - **breaking** frames a client sends before admission are queued, not dispatched, and run in arrival order once the socket is admitted and `on_socket_open` has completed; a refusal drops them. The queue holds at most `MAX_PRE_ADMISSION_FRAMES` (256) frames and `PRE_ADMISSION_QUEUE_BYTES_FACTOR` (4) times `max_message_bytes` in bytes; the frame past either closes the socket with the new `WS_CLOSE_POLICY_VIOLATION` (1008; reason `WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON`, exported with the two queue bounds from `actions/register_action_ws.ts`), so a client whose durable queue is raised above 256 meets that close on a full reopen flush. Replies to server-initiated requests queue too: an `on_socket_open` hook that awaits `transport.request_connection` on its own connection gets no reply until it returns. `on_socket_open` fires only after admission, and `on_socket_close` only for a socket that was admitted
  - **breaking** a server-initiated message sent between the handshake and admission is not delivered, and nothing is queued for it. A client that needs to know its connection is live sends a request and waits for the answer
  - **breaking** a socket the server closed dispatches nothing more. `@hono/node-ws` keeps delivering frames after `ws.close(…)` until the close handshake lands, so a revoked or evicted socket that withheld its close frame kept running handlers for up to the `ws` close timeout; `onMessage` now drops every frame on a socket the server has ended. Every server-side close — revocation, cap eviction, heartbeat timeout, oversized message, failed `on_socket_open` — removes the connection from the transport and aborts the socket's signal at close time, so `ctx.signal` and `SocketOpenContext.signal` fire then instead of when the close lands, and a heartbeat-timed-out socket stops being a broadcast target at once. A connection removed with a bare `remove_connection` is ended on its next frame with `WS_CLOSE_INTERNAL_ERROR` (reason `connection unregistered`)
  - `revalidate_resolved_auth(deps, resolved)` in the new `auth/resolved_auth.ts` is the re-read, twin of the Rust function: the session row or API-token row still exists, is unexpired, and belongs to the same account, and the account is not soft-deleted (a daemon token re-reads its account only). It reuses the resolve path's queries, writes nothing, and never touches a token's `last_used_at`. `ResolvedAuth` is the credential as one value and `get_resolved_auth(c)` gathers it from the Hono context. `query_api_token_live_account` is the by-id token read, sharing its liveness predicate with `query_validate_api_token`
  - `SubscriberRegistry` registers in two phases too: `subscribe_pending(options)` then `admit(pending, stream)`, with `pending_count` beside `count` (which counts admitted streams). `close_by_identity` reaches a pending registration; `broadcast` and the per-scope cap skip it. `subscribe` stays as the one-step form
  - **breaking** the audit-log SSE route admits its stream in two phases and re-reads the credential and the acting actor's role grants in between: a credential revoked while the request ran answers `401`, a role revoked `403`, and a registration closed while pending answers `200` with a body that is the connect comment alone. `AuditLogRouteOptions.stream` is now `{registry, log}` instead of `{subscribe, log}`, and `AuditLogSse.subscribe` is removed — passing a whole `AuditLogSse` (`ctx.audit_sse`, `create_audit_log_sse`) still works
  - new exports in `actions/transports.ts`: `WS_CLOSE_INTERNAL_ERROR`, `WS_CLOSE_POLICY_VIOLATION`, `WS_CLOSE_SESSION_REVOKED_REASON`
  - testing: `create_admitted_ws_transport` (`testing/transports/ws_transport.ts`) opens a real-upgrade client and round-trips `heartbeat`, so the connection is admitted when it resolves; `describe_role_grant_offer_notification_ws_tests` and `describe_ws_connection_cap_cross_tests` open through it, since a push reaches only an admitted connection
  - testing: `connect_raw_ws` (`testing/transports/ws_raw_client.ts`) is a raw-socket WebSocket client that never answers a close frame and can write frames in the same TCP write as the upgrade request. `describe_cross_process_ws_tests` gains two cases — requests sent the moment the socket opens are all answered, and frames sent with the handshake are answered once the connection is admitted. **breaking** the second is gated on the new `BackendCapabilities.ws_handshake_pipelining` (`true` on the Node, Deno, and Rust presets; `false` on Bun, which answers such an upgrade `400`), so a hand-written capabilities literal must declare it
  - testing: **breaking** `create_stub_audit_sse` no longer returns `subscribe`
  - admission needs each revocation to close connections only after its own commit: a close fired earlier could miss a connection that registers a moment later while the re-read still sees the credential alive. Every revocation does close after its commit — the companion change in this release, docs/security.md §Closing on Revocation — so no interleaving admits a revoked credential, as on the Rust spine

### Patch Changes

- test: `describe_cross_process_sse_tests` covers the per-session audit stream cap ([6d5cabd](https://github.com/fuzdev/fuz_app/commit/6d5cabd))

  A new case opens one audit-log stream past the cap on one session and
  asserts only the oldest closes — the evict-oldest policy of
  `AUDIT_LOG_SSE_MAX_PER_SCOPE`, which the Rust spine's `fuz_realtime`
  `SseRegistry` now applies too. The suite takes a `max_per_scope` option for a
  backend with a different cap (default `AUDIT_LOG_SSE_MAX_PER_SCOPE`); `null`, for
  a backend with the cap disabled, skips the case.

## 0.118.0

### Minor Changes

- **breaking** chore: drop the pre-0.42 `schema_version` tracker-shape probe ([6cf9976](https://github.com/fuzdev/fuz_app/commit/6cf9976))

  - `run_migrations` and `baseline` no longer check for the pre-0.42 `schema_version` shape (a `version` column), and the `'old-tracker-shape'` member of `MigrationErrorKind` is gone
  - `DbStatus` drops `old_tracker_shape`; `query_db_status` and `format_db_status` no longer probe for or report the old shape
  - a database still carrying the pre-0.42 tracker must be dropped and re-bootstrapped — against it, `run_migrations`, `baseline`, and `query_db_status` now fail on the missing `name` / `sequence` columns instead of naming the shape

- fix: audit each role_grant offer expiry exactly once ([12c59b7](https://github.com/fuzdev/fuz_app/commit/12c59b7))

  **New migration: `role_grant_offer_expire_audited_at`.** An expired pending offer
  has no terminal state — expiry is computed from `expires_at`, never written — so
  `cleanup_expired_role_grant_offers` re-audited every expired offer on every run,
  and concurrent runs double-audited. The migration adds a nullable
  `role_grant_offer.expire_audited_at` stamp plus the partial index
  `role_grant_offer_expire_sweep` serving the sweep. No backfill: offers that expired
  before the upgrade are audited once more on the first run after it, then never
  again. The migration name, sequence, and resulting schema match the Rust twin, as the
  migration-tracker and schema-snapshot parity gates require.

  `query_role_grant_offer_sweep_expired` is now a claim — an `UPDATE … RETURNING`
  that stamps `expire_audited_at` on the expired, not-yet-audited pending offers —
  and must share a transaction with the caller's audit inserts.
  `cleanup_expired_role_grant_offers` runs the claim and one
  `role_grant_offer_expire` insert per claimed row in one `db.transaction`, then
  fans each event out through `audit.notify` after the commit (the
  `query_accept_offer` shape) instead of `audit.emit_pool`. Concurrent sweeps claim
  disjoint rows. A failed audit insert now rolls back the stamps and **throws** (the
  next run retries) where `emit_pool` used to log and swallow it, so a scheduler
  calling the offer sweep directly sees the error, as `run_auth_cleanup` callers
  already did — and because `cleanup_expired_role_grant_offers` now opens its own
  `db.transaction`, a caller passing a transaction-bound `db` throws
  (`no_nested_transaction`).

  The create upsert's re-offer clears the stamp, so a refreshed offer's own expiry
  is audited too. The stamp is not a lifecycle state (outside the
  `role_grant_offer_single_terminal` CHECK and the pending predicate) and stays off
  the wire: `RoleGrantOffer` gains `expire_audited_at`, `ROLE_GRANT_OFFER_COLUMNS`
  appends it, and `to_role_grant_offer_json` drops it. No wire change.

### Patch Changes

- fix: open a secure file with `O_NOCTTY` so a terminal at its path can't become the controlling terminal ([2882589](https://github.com/fuzdev/fuz_app/commit/2882589))
- fix: refuse a FIFO, device node, or directory at a secure-file path (`load_secure_file_node` opens with `O_NONBLOCK` and checks for a regular file; the Deno runtime checks before and after its open) ([81b8773](https://github.com/fuzdev/fuz_app/commit/81b8773))

## 0.117.1

### Patch Changes

- feat: title case headings and legends in the admin and account UI, and a `Signup` legend over the open-signup toggle in `AdminInvites` ([fc469c9](https://github.com/fuzdev/fuz_app/commit/fc469c9))

## 0.117.0

### Minor Changes

- **breaking** feat: `AppShell`'s open narrow overlay is a focused modal dialog, and toggles outside the shell can target the sidebar ([8c43b7a](https://github.com/fuzdev/fuz_app/commit/8c43b7a))

  - while open, the sidebar has `role="dialog"`, `aria-modal="true"`, `tabindex="-1"`, and `aria-label` from the new `sidebar_label` prop (default `'sidebar'`); the wide sidebar gets none of them
  - `aria-modal` lets assistive tech hide everything outside the sidebar, the built-in toggle included — a sidebar whose screen-reader users need a close control beyond Escape and navigation renders its own
  - opening moves focus into the sidebar — to its first control that takes focus, else the sidebar itself — where before it fell to the body as the content went `inert`
  - a scrim click now returns focus like Escape
  - new `SidebarState` option `sidebar_id` sets the sidebar's id, so a toggle outside `AppShell` can carry `aria-controls` and be the focus-return fallback when the opener never took focus (Safari doesn't focus a clicked button); `aria-controls` is now read as an id list

## 0.116.0

### Minor Changes

- **breaking** feat: `AppShell` narrow mode — below a media query the sidebar starts closed, overlays the content, and dismisses on scrim click, Escape, navigation, and widening, with no hydration flash ([b0c6b5b](https://github.com/fuzdev/fuz_app/commit/b0c6b5b))

  - `SidebarState` takes `narrow_query` (default `SIDEBAR_NARROW_QUERY_DEFAULT`, `'(max-width: 800px)'`; `null` disables narrow mode); the query must include parentheses because it feeds both CSS `media` and `MediaQuery`, and a paren-less one throws in DEV
  - visibility is two fields: `show_sidebar_wide` (default `true`) and `show_sidebar_narrow` (default `false`); `show_sidebar` is now the effective visibility for the current mode and its setter (and `toggle_sidebar`) writes that mode's field; new `narrow` getter and `close_narrow()`; `activate()` sets `show_sidebar_wide` and its disposer clears `enabled` and both fields
  - `AppShell` now requires the SvelteKit runtime: it calls `afterNavigate` (from `$app/navigation`) to close the overlay
  - `AppShell`'s rules now sit in cascade layers nested under one `fuz_app` layer: `@layer fuz_app.app_shell_base` in its scoped style holds the base and state rules, and the narrow overrides are a `<style media={narrow_query}>` in its head inside `@layer fuz_app.app_shell_narrow`, ordered after the base layer (the head style needs `style-src-elem 'unsafe-inline'`, which the fuz_ui CSP default allows); a consumer that layers its own CSS orders against `fuz_app` (`@layer fuz_app, overrides;`, loaded before the shell); it makes the content `inert` while the overlay is open
  - in narrow mode the sidebar's width is capped at `85vw`; the narrow rules are unscoped, so shells mounted at the same time must share a `narrow_query`
  - Escape closes the overlay through a window listener registered only while it's open, so earlier listeners (a contextmenu's) can swallow it first; it doesn't `preventDefault`, so the browser's close requests stay intact, and it does nothing while a modal (`:modal`) is open; only when focus was inside the sidebar or had fallen to the body (opening from the content makes it inert) does it return focus — to the opener, or else to the first element with `aria-controls` set to the sidebar id that takes focus
  - `keyboard_shortcut` now acts only while the sidebar is enabled and no modal (`:modal`) is open, and at narrow widths it opens and closes the overlay rather than the persistent sidebar, closing with the same focus return as Escape
  - the root and its parts carry public class hooks: `.app-shell`, `.app-shell-content`, `.app-shell-sidebar`, `.app-shell-scrim`, `.app-shell-toggle`, `.app-shell-toggle-glyph`, and state classes `.wide-open` / `.narrow-open` (the internal `.content` / `.sidebar` classes are gone); any unlayered rule overrides the shell's layered ones regardless of specificity or sheet order — including fuz_css's reset, which zeroes `padding`, `margin`, and `border` on every element, so the shell never layers those; a consumer `class` now merges onto the root
  - `--sidebar_width` is always the configured width (it was `0px` when hidden), so it's no longer the effective content offset — the new `--sidebar_offset`, set on `.app-shell-content`, is (`--sidebar_width` while the wide sidebar is open, else `0px`), and the content's descendants can read it; the offset is the content's `padding-left`, from the one unlayered shell rule at (0,0,1), so override it by setting `--sidebar_offset` or with a `padding-left` rule on `.app-shell-content` — a consumer `padding` shorthand there overrides it too; the inline `padding-left` / `width` styles are gone; a hidden sidebar is `visibility: hidden` and no longer tabbable, and a modal dialog opened inside it stays visible
  - DOM order changed: the toggle now renders before the sidebar inside the root, after the content and the new scrim; the sidebar is last
  - new CSS variables `--sidebar_z_index` (default `200`, in wide mode too, so content layers below 200 that used to reach over the sidebar now go under it; the scrim shares it and the toggle sits one above) and `--sidebar_scrim_bg` (default `--darken_40`); the sidebar sets `overscroll-behavior: contain`
  - the toggle renders only while the sidebar is enabled; the built-in one sets `aria-expanded` / `aria-controls`, has the static accessible name `sidebar` (the `title` stays dynamic) plus `aria-keyshortcuts` when a shortcut is set, and its arrow is mirrored by CSS (a custom toggle can reuse `.app-shell-toggle-glyph` inside its `.app-shell-toggle`)
  - the `toggle_button` snippet receives `sidebar_id`; custom toggles should set `class="app-shell-toggle"` and be positioned, e.g. `position: fixed` (to stack above the sidebar and scrim) and `aria-controls={sidebar_id}` (for Escape's focus fallback); its `show_sidebar` is viewport-dependent, so visible content keyed on it changes on hydration at narrow widths
  - fix: without a `sidebar_state` prop, `AppShell` now shares one `SidebarState` with `sidebar_state_context` consumers instead of creating one per context read

## 0.115.0

### Minor Changes

- **breaking** fix: close the scoped-admin escalation — builtin roles are global-only, and every builtin gate reads the global grant ([7b400e7](https://github.com/fuzdev/fuz_app/commit/7b400e7))

  A scoped `admin` role*grant (`scope_id` set) could pass scope-blind `has_role(*, 'admin')`checks and, through a consumer`authorize`callback answering by holding the role, offer itself a global`admin`. Builtin roles (`admin`/`keeper`) now confer authority only as global grants, and no grant path mints a scoped one.

  - every builtin-admin check reads the **global** grant (`has_scoped_role(_, ROLE_ADMIN, null)`): the cell admin bypass (`can_view_cell` / `can_edit_cell` / `can_manage_cell`, `cell.path` writes, `cell_list`'s admin branch), cross-account `account_delete`, and the bare-hash fact route's re-check; a scoped `admin` row now bypasses nothing
  - `role_grant_assign` takes an optional `scope_kind`, paired with `scope_id` (both or neither, else `-32602`), and writes the pair onto the grant row (a lone `scope_id` previously hit the `role_grant_scope_kind_paired` CHECK as a 500); its `role_grant_create` audit metadata carries `scope_kind`. It re-checks the global admin grant in-handler behind the dispatcher gate
  - `role_grant_offer_create` enforces the same `scope_kind` / `scope_id` pairing
  - new reason `ERROR_ROLE_GRANT_BUILTIN_SCOPED` (`role_grant_builtin_scoped`): `role_grant_assign` and `role_grant_offer_create` refuse a scoped `admin` with `-32602` (a scoped `keeper` keeps its 403 not-grantable answer); `role_grant_offer_accept` refuses a scoped `admin` offer with `-32600`
  - `role_grant_offer_create` refuses a builtin role unless the caller holds a global `admin` (`403 role_grant_offer_not_authorized`, audited), **before** the consumer `authorize` callback — a callback now only sees app roles or a global admin's unscoped builtin offer
  - `role_grant_offer_accept` refuses a `keeper` offer (`403 role_grant_offer_role_not_grantable`), a scoped `admin` offer, and a builtin offer whose grantor no longer holds an active global `admin` on an active actor of an active account (`403 role_grant_offer_not_authorized`, re-checked under `FOR SHARE`). The offer stays pending and the refusal is audited as a failed `role_grant_offer_accept` with `{offer_id, role, scope_id, reason}` — that event's metadata schema makes `role_grant_id` optional and adds `reason`. `query_accept_offer` throws `RoleGrantOfferBuiltinRefusedError` (`refusal: BuiltinOfferRefusal`) for direct callers
  - `create_self_service_role_actions` throws at construction when the eligible set names a builtin role or an invalid role name (`validate_self_service_eligible_roles`)
  - `cell_clone` runs the mounted `authorize_create` for every cell it writes, as a parentless create; a denial is `403 cell_create_forbidden`, and a refused deep clone writes nothing
  - new `is_builtin_role` in `auth/role_schema.ts` and `is_grant_scope_paired` in `auth/role_grant_offer_action_specs.ts`
  - `RoleGrantOfferForm` takes a `scope_kind` prop paired with `scope_id` (`RoleGrantOfferScope` — both or neither, enforced by the prop types) and sends the pair; it previously sent `scope_id` alone. `RoleGrantOffersState.submit_create` and `RoleGrantOffersRpc.create` take the same pair (`RoleGrantOfferCreateParams`), and `submit_create` fails with `GRANT_SCOPE_PAIRED_MESSAGE` (the grant inputs' refine message, now exported), without an RPC, on an unpaired scope from an untyped caller. The form renders `role_grant_builtin_scoped`
  - testing: `test_cell_gated_create_authorize` reads the global grant for its admin bypass and `min_role`; the participation conformance table and `describe_role_grant_participation_cross_tests` / `describe_cell_gated_create_cross_tests` add the global-only and clone cases; `create_test_context` returns a `RequestActorContext`

  To upgrade:

  - offer and assign scoped roles as app roles, never `admin` / `keeper`
  - drop any builtin role from a self-service `eligible_roles`
  - send `scope_kind` alongside every `scope_id` on `role_grant_assign` and `role_grant_offer_create`, and pass `scope_kind` to `RoleGrantOfferForm` wherever it gets a `scope_id`
  - replace consumer admin gates written as `has_role(auth, ROLE_ADMIN)` with `has_scoped_role(auth, ROLE_ADMIN, null)` (both from `auth/request_context.ts`) — `has_role` is scope-blind, so a scoped `admin` row passes it; the same goes for any app role your gate means globally
  - revoke any scoped `admin` / `keeper` grant rows already in the database, since they no longer confer anything

### Patch Changes

- fix: keep focus in the auth and role grant offer forms while submitting ([81e8323](https://github.com/fuzdev/fuz_app/commit/81e8323))

  - `LoginForm`, `SignupForm`, `BootstrapForm`, and `RoleGrantOfferForm` mark fields `readonly` and the button `aria-disabled` while submitting, not `disabled`; fields no longer dim, and tests asserting `disabled` should check `readonly` / `aria-disabled`
  - `FormState` takes optional field names, `new FormState<'username' | 'password'>()`; the default `string` needs no change

- feat: point the Rust spine stub at another Postgres server ([7b400e7](https://github.com/fuzdev/fuz_app/commit/7b400e7))

  - `rust_spine_stub_backend_config` reads `FUZ_TESTING_RUST_SPINE_STUB_DATABASE_URL` (`RUST_SPINE_STUB_DATABASE_URL_ENV`) when `database_url` is omitted, e.g. for a scratch cluster on a spare port; set libpq's `PGHOST` / `PGPORT` to match so the runner's `createdb` reaches the same server

## 0.114.0

### Minor Changes

- **breaking** fix: validate RPC responses client-side and align params handling across receive paths ([3d639be](https://github.com/fuzdev/fuz_app/commit/3d639be))

  - `ActionEvent` validates a response's `result` against `spec.output` in every mode, dropping undeclared keys so older clients survive added fields (`safe_parse_dropping_unknown_keys` in `http/schema_helpers.ts`, also applied to `peer/ping` replies, matching serde on the Rust spine); any other mismatch moves to `receive_error` with `data.reason: ERROR_RESPONSE_OUTPUT_INVALID`
  - `compile_action_registry` rejects `z.void()` output on `request_response` specs — use `z.null()`
  - removed `to_jsonrpc_result`; results pass through as-is (`undefined` → `null`)
  - removed the unused `RequestTracker` (`actions/request_tracker.svelte.ts`)
  - `FrontendWebsocketClient.request` omits an `undefined` `params` instead of sending `{}`
  - a `z.void()` input accepts absent, `null`, and `{}` params (`to_void_params` / `to_input_params`), on the server and in `ActionDispatcher`
  - `FrontendHttpTransport` returns the server's JSON-RPC error body on non-OK HTTP instead of synthesizing one from the status, and a 2xx that isn't JSON-RPC becomes an `internal_error` naming the status and content type
  - `ActionDispatcher` diagnostics fall back to `console_action_log` when `environment.log` is unset; pass `log: null` to silence (`create_frontend_rpc_client` takes `log` too)
  - the heartbeat fires on idle in either direction and its receive timeout is clamped to at least 2× the interval (`resolve_heartbeat_receive_timeout`)
  - WebSocket messages are capped at `DEFAULT_WS_MAX_MESSAGE_BYTES` (1 MiB), matching the Rust spine: `register_action_ws` / `WsEndpointSpec` take `max_message_bytes` and close with `WS_CLOSE_MESSAGE_TOO_BIG` (1009) on a larger inbound message; `FrontendWebsocketTransport` refuses to send one by default (`{max_message_bytes}` to match a raised server cap, `null` to skip)
  - `FormState.form` submits on Enter in the last input, moves Enter to the next input past any button between, and ignores IME composition
  - `heartbeat_action_spec.input` is `z.void()` (was `z.strictObject({}).default({})`), matching the Rust spine; the client's heartbeat omits `params`
  - testing: `WsClient.close_code`; `describe_cross_process_ws_tests` adds heartbeat-params and oversized-message cases (`max_message_bytes` option for a raised server cap) and `describe_peer_ping_ws_tests` an extra-reply-key case

## 0.113.0

### Minor Changes

- fix: gate the audit SSE stream to the session channel, and bucket every credential gate as one ([50b1edb](https://github.com/fuzdev/fuz_app/commit/50b1edb))

  **`GET /audit/stream` declares `credential_types: ['session']`.** A bearer or
  daemon token gets `403 {error: 'credential_type_required',
required_credential_types: ['session']}` instead of a stream — including a
  narrowed token, which previously heard `token_scope_required`. Flip any test
  asserting either. A cookie-authenticated stream client (the browser case,
  and what `ui/audit_log_state.svelte.ts` does) is unaffected.

  To run a bearer-authenticated stream client, do three things together: widen
  the gate, key your SSE subscribers by api-token id, and add `token_revoke`
  to `disconnect_event_types`. The route keeps
  `required_scope: 'surface:audit_stream'`, which governs the widened channel.

  **Test harness**

  - `describe_adversarial_auth`'s `keeper routes reject session credential →
403` block is now `credential-gated routes reject a disallowed credential
→ 403`, over every route declaring `auth.credential_types`, with a
    `(<credential type>)` suffix per case. Update `skip_routes` entries and
    reporter filters that matched the old name.
  - The role blocks (`wrong role → 403`, `authenticated without role → 403`)
    now include role routes gated to the session channel. Both changes mean
    new cases on a surface with a non-keeper credential gate.
  - `assert_role_routes_declare_403` covers every credential gate, not role +
    keeper. A role-less session-gated route missing a 403 schema now fails —
    derive it (any `auth.credential_types` derives one) or declare it on
    `RouteSpec.errors`.
  - `select_auth_app` picks the credential channel before the role. A gate
    admitting neither `'session'` nor the keeper role now throws naming both
    instead of returning a session app the route refuses.

  **Surface consumers**

  - `surface_auth_summary` returns a `credential: Map<string, number>` and
    `routes_by_auth_type` emits `credential:<type>` keys. Role-less
    channel-gated routes — `POST /logout`, `POST /password`, the `account_*`
    credential-lifecycle actions — previously landed in `other`; read them
    there now. Exhaustive `switch`es over `RouteAuthCategory` need the arm.

  **Added**

  - `filter_credential_gated_routes` (`http/surface_query.ts`) — every route
    with a non-empty `auth.credential_types`; superset of
    `filter_keeper_routes`.
  - `AuthTestApps.by_credential_type` — one keeper-role app per builtin
    credential type. `apps.keeper` is that map's `daemon_token` entry, the
    same `Hono` instance as before.

- **breaking** chore: the peer dep `@fuzdev/blake3_wasm` is renamed to `@fuzdev/blake3-wasm` (`>=0.2.0`) — swap the dependency and any `optimizeDeps.exclude` entry ([34d8367](https://github.com/fuzdev/fuz_app/commit/34d8367))

## 0.112.0

### Minor Changes

- feat: spine parity sweep — second-precision wire timestamps, 429 before 400, WS envelope validation, `rate_limit` in the action manifest, `capabilities` off the non-gating cross suites; plus a substitute-driver seam for PGlite suites ([7cdebfa](https://github.com/fuzdev/fuz_app/commit/7cdebfa))

  **Breaking on the wire**

  - **Every timestamp is second-precision UTC.** `2026-09-03T12:34:56.789Z`
    is now `2026-09-03T12:34:56Z` — 20 characters, the shape the Rust spine
    already emits. Every `*_at` field on every `*Json` shape (account, session,
    API token incl. `account_token_create`'s `expires_at`, role grant, offer,
    invite, app settings, audit log incl. the SSE broadcast, cell and its
    grant / field / item rows) and the orphan-fact sweep sample. Parsing,
    sorting, and display keep working; byte-for-byte comparisons against a
    stored millisecond value do not — re-fetch it. An in-memory "has this
    expired?" check over a wire stamp must use
    `is_iso8601_seconds_live(stamp, now_ms)` (`timestamp.ts`): a truncated
    stamp stands for `[stamp, stamp + 1s)`, so `Date.parse(stamp) <= now`
    fires up to a second early.
  - **429 before 400.** `perform_action` runs
    `401 → authz → 403 → 429 → 400 → handler` on every transport. A malformed
    call to a `rate_limit`-carrying action is charged, and once throttled
    answers `rate_limited` instead of `invalid_params`. Flip any test asserting
    400-before-429. `peer/ping` now declares `rate_limit: 'ip'`.
  - **The WebSocket path validates its JSON-RPC envelope** with the same
    `JsonrpcRequest.safeParse` as HTTP POST. A frame without `jsonrpc: '2.0'`
    (a version-less `cancel` included), a non-object frame, `params: null`, an
    array `params`, or an `id` that is not a string/number answers
    `invalid_request` (-32600) — previously dropped silently or surfaced as
    `invalid_params` (-32602). A non-string `method` reads as absent:
    `{id, method: 123, result}` is a peer response, `{method: 123}` is
    `invalid_request` with `id: null`. Clients that send the version are
    unaffected.

  **Breaking in the test harness**

  - **`CrossSuiteOptions` no longer carries `capabilities`.** Suites that gate
    on flags take `CapabilityGatedCrossSuiteOptions` /
    `RpcPathCapabilityGatedCrossSuiteOptions`. Delete the `capabilities:`
    property from calls to `describe_origin_cross_tests`,
    `describe_actor_lookup_cross_tests`, `describe_actor_search_cross_tests`,
    `describe_app_settings_cross_tests`, `describe_body_size_cross_tests`,
    `describe_testing_backdoor_cross_tests`, `describe_round_trip_validation`,
    `describe_rpc_round_trip_tests`, `describe_data_exposure_tests`,
    `describe_standard_admin_integration_tests`, and
    `describe_audit_completeness_tests` — it is now an excess-property error.
    `describe_standard_tests` / `describe_standard_cross_process_tests` still
    take it.
  - **`ActionManifestEntry.rate_limit`** (`RateLimitKey | null`, always
    present) with a `rate_limit_differs` diff. The entry is a strict object,
    so a second impl that does not emit the column fails at manifest capture,
    not as a diff — land that side's producer first.
  - **`resolve_test_path` is removed.** Use
    `resolve_valid_path(path, params_schema)`.
  - The shared suites now pin the timestamp shape byte-for-byte on both
    backends (`assert_iso8601_seconds` / `assert_iso8601_seconds_nullable`,
    `testing/cross_backend/wire_shapes.ts`), so a consumer's second impl must
    emit it too.

  **Your own query modules**

  - Build the table's override once with
    `iso8601_timestamp_expr(TABLE_COLUMNS, ['created_at', …])` and pass
    `expr(alias)` as the new third argument to `columns_sql` /
    `qualify_columns`. Then **qualify every `ORDER BY` on an overridden
    column** (`ORDER BY t.created_at`, never bare): the override is aliased
    back to its name, and a bare `ORDER BY` sorts the formatted text.
  - Decide expiry in SQL where you can (`expires_at > NOW() AS still_valid`,
    as `query_accept_offer` now does) rather than over the truncated stamp.
  - `CellRow` / `CellGrantRow` / `CellFieldRow` / `CellItemRow` timestamps are
    `string`; drop any `toISOString()` / `typeof … === 'string'` shims.
    `FactRow` / `FactMetaRow` keep `Date` (the `FactStore` contract).
  - Stamps minted in TS: `to_iso8601_seconds(date)`; the regex is
    `ISO8601_SECONDS`.

  **Added**

  - `set_substitute_db_factory(builder | null)` (`testing/db.ts`) installs a
    `DbFactoryBuilder` that every later `create_pglite_factory` call returns
    instead of a PGlite factory, so a suite written against PGlite runs on
    another driver unedited; `create_pglite_factory(init_schema,
{substitutable: false})` pins a call site. Install it from a vitest
    `setupFiles` entry: the slot is read when a factory is built, so factories
    built earlier (including `create_test_app_server`'s fallback) keep their
    driver, and `db_type` still reports `pglite`. `reset_pglite` resets
    whatever driver it is given.
  - `resolve_valid_path` synthesizes format-constrained path params
    (`blake3:…` hashes, `tok_…` ids) instead of `test_<name>`, and
    `describe_adversarial_auth` reads the route's params schema, so such routes
    reach their 401 / 403 gate. `describe_standard_attack_surface_tests` gains
    `skip_routes` (`'METHOD /path'`).
  - `make_cross_backend_project` emits `testTimeout` / `hookTimeout` (30 s;
    `test_timeout` / `hook_timeout` to override).
  - The fact routes' declared 400 makes `issues` optional (it is `dev_only`),
    so a production body passes `describe_round_trip_validation`.
  - `to_jsonrpc_envelope_id(frame)` (`http/jsonrpc_helpers.ts`): the id an
    `invalid_request` reply echoes — `null` for a non-object frame.

## 0.111.0

### Minor Changes

- feat: drop `auth_session.last_seen_at` — column and wire field (breaking) ([b08c38d](https://github.com/fuzdev/fuz_app/commit/b08c38d))

  Step 2 of the `last_seen_at` retirement (step 1 shipped with the absolute
  session lifetime: listings re-sorted by `created_at`, UI columns relabeled).
  The session lifetime is a hard cap set at mint, so nothing ever updated the
  column post-mint on either spine — it always equalled `created_at`, a
  decorative false signal.

  - New appended `fuz_auth` migration `drop_session_last_seen_at` drops the
    column (twin-landed on the Rust spine at the same chain position, so
    migration-identity parity holds). It applies automatically at next boot.
  - `AuthSession` / `AuthSessionJson` (and therefore `AdminSessionJson`) lose
    `last_seen_at`; `account_session_list` and `admin_session_list` responses
    no longer carry the field.
  - Consumers with committed fixtures regenerate them: the `/ready`
    `expected_schema.json` via its drift test (`UPDATE_SCHEMA_READY=1`, then
    `gro format`) and attack-surface snapshots via `gro gen` — both pin the
    old shape and fail loud until regenerated.

  Consumers rendering the field should read `created_at` (the UIs already
  do). If session-activity visibility is ever wanted, the shape is a
  coalescing update predicate decided on its own merits, not a renewal
  side-effect — see `docs/security.md` §Session Security.

- feat: named-column projections for every auth and cell table read ([b08c38d](https://github.com/fuzdev/fuz_app/commit/b08c38d))

  `account`, `actor`, `auth_session`, `invite`, `audit_log`, `api_token`,
  `role_grant`, `role_grant_offer`, `app_settings`, `cell`, `cell_grant`,
  `cell_field`, `cell_item`, and `fact` reads (and their `INSERT … RETURNING` rows) used
  star projections, so a dropped or leftover
  column reached the strict-validated `invite_create` / `invite_list` /
  `audit_log_list` / role-grant-history responses and the audit SSE broadcast
  silently — or, for the login lookups, misread `deleted_at` as `undefined`
  and turned every login into a 401. Every one of those reads now projects
  through an exported `as const` column array — `ACCOUNT_COLUMNS`,
  `ACTOR_COLUMNS`, `AUTH_SESSION_COLUMNS`, `INVITE_COLUMNS`, `AUDIT_LOG_COLUMNS`,
  `API_TOKEN_COLUMNS`, `ROLE_GRANT_COLUMNS`, `ROLE_GRANT_OFFER_COLUMNS` (in
  `auth/role_grant_offer_ddl.ts`), `APP_SETTINGS_COLUMNS`, `CELL_COLUMNS`,
  `CELL_GRANT_COLUMNS`, `CELL_FIELD_COLUMNS`, `CELL_ITEM_COLUMNS`, `FACT_COLUMNS`
  — each `satisfies ReadonlyArray<keyof Row>` and drift-guarded against the live
  column set, with the token listing derived as
  `API_TOKEN_COLUMNS` minus `token_hash`, the `app_settings` row reads omitting
  the constant singleton `id`, and the cell row's derived `grant_count` still
  appended as an expression. The cell consts mirror the Rust `fuz_cell`
  `*_COLUMNS` order. No wire change.

  New public surface:

  - `db/sql_columns.ts` — `columns_sql` / `qualify_columns` / `omit_columns`,
    the helpers every `*_COLUMNS` const's projections are rendered through at
    the read site (single-table, alias-qualified JOIN, client-safe subset), so
    consumers with their own projection consts can reuse them.
    `qualify_columns` rejects a non-identifier alias.
  - `assert_columns_match_live(db, table, columns)` in `testing/db.ts` — the
    one-call drift guard for such a const against the live schema.
  - `cell_row_projection(alias)` in `db/cell_queries.ts` — the full `CellRow`
    projection (`CELL_COLUMNS` + `grant_count`) for consumer-written cell reads.
  - `query_public_columns(db, {table})` in `db/schema_ready.ts` — optional
    one-relation filter (what `assert_columns_match_live` now issues).
  - `ROLE_GRANT_OFFER_WITH_GRANTOR_SELECT` in `auth/role_grant_offer_ddl.ts` —
    the shared outer `SELECT` every offer-superseding cascade returns.
  - `query_role_grant_by_id` in `auth/role_grant_queries.ts` — unscoped by-id
    lookup; `query_accept_offer` now writes its `role_grant` row through
    `query_create_role_grant` and reads the race-loser row through this, instead
    of duplicating the role_grant SQL in the offer module.

## 0.110.1

### Patch Changes

- fix: bound the failure-audit reads in `describe_standard_admin_integration_tests` ([20144d3](https://github.com/fuzdev/fuz_app/commit/20144d3))

  The two `*_revoke_all` 404 cases read `audit_log_list` immediately after the
  refusal, with no barrier. Failure audits are **pool-routed** on both spines —
  the write is deliberately detached from the request transaction so the forensic
  row survives the rollback that discards the attempted mutation — so that read
  races the write. The TS spine wins by construction (`create_test_app` sets
  `await_pending_effects: true`, so the emit is awaited before the response
  returns), which is why the drop only ever showed up against the Rust spine, and
  only under load: it took a busy cross-process run for the detached task to land
  after the read.

  Both cases now re-read until the failure row appears or a 2s deadline passes.
  The cross-backend conformance suites use the deterministic
  `_testing_drain_effects` barrier instead; that action is test-binary only, and
  this suite also runs against consumers' production RPC surfaces, so it polls.

  Verified defect-catching: under CPU oversubscription that reproduced the drop
  on every other run before the change, four consecutive full cross-process runs
  pass after it.

## 0.110.0

### Minor Changes

- feat: absolute session lifetime — the 30-day cap is hard (breaking) ([8ce4286](https://github.com/fuzdev/fuz_app/commit/8ce4286))

  Sessions no longer renew. The sliding window (DB `query_session_touch` +
  both cookie-refresh branches in `process_session_cookie`) let a leaked
  cookie live forever at one request per ~29 days, and the renewal never ran
  on the Rust spine — production was already hard-capped. TS converges down:

  - `query_session_touch` / `session_touch_fire_and_forget` /
    `AUTH_SESSION_EXTEND_THRESHOLD_MS` are deleted; validation is a pure read.
  - `process_session_cookie` collapses to `'none' | 'clear'` — no `refresh`
    action, no `new_signed_value`. `SESSION_REFRESH_THRESHOLD_S` /
    `SessionOptions.refresh_threshold_seconds` /
    `ParsedSession.should_refresh_signature` / `.should_refresh_expiration`
    are gone. A cookie signed by a retired keyring key keeps verifying as-is;
    retired keys are safe to drop after `SESSION_AGE_MAX` (30 days), which
    makes `docs/security.md`'s rotation-window guidance exact.
  - `create_request_context_middleware(deps, session_context_key?)` drops its
    unused `log` parameter.
  - `last_seen_at` is decorative (always equals `created_at`) — the admin
    session list re-sorts by `created_at DESC`, the session UI drops the
    "last seen" column, and the column + wire field are slated for removal on
    their own twin migration. The Rust spine deletes its dead
    `query_session_touch` and re-sorts identically in the same change.

  The only recovery from an aged-out session is a fresh login. This reverses
  `docs/identity.md`'s original sliding-window direction — see
  `docs/security.md` §Session Security.

- feat: require a `lifetime` on `account_token_create` (breaking) ([8ce4286](https://github.com/fuzdev/fuz_app/commit/8ce4286))

  `TokenCreateInput` gains a required `lifetime` field mirroring `scope` —
  `{kind: 'eternal'}` for a never-expiring token, `{kind: 'ttl', days: N}` for a
  bounded one (1 ≤ days ≤ `TOKEN_TTL_DAYS_MAX`, from the new
  `auth/token_lifetime.ts`). There is deliberately no default: an omitted
  lifetime is a 400, never an eternal token, so `expires_at IS NULL` always
  means "deliberately eternal". The mint threads the expiry into the
  already-enforced `api_token.expires_at` column (no migration —
  `query_validate_api_token` has gated on it all along; the state was
  enforced-but-unsettable). `TokenCreateOutput` gains `expires_at`
  (ISO 8601 or `null`) so the minter learns the bound without a follow-up
  list call.

  Callers update mint sites from `{name, scope}` to
  `{name, scope, lifetime: {kind: 'eternal'}}` (or a ttl). The Rust spine lands
  the same change in lockstep — the new
  `testing/cross_backend/token_lifetime.ts` suite pins the round-trip on both
  backends (the action-manifest parity gate is blind to param schemas, so
  without it a spine could silently drop the field and keep minting eternal
  tokens).

  A framework-level ceiling (`max_token_ttl_days`) is deferred until the `fuzf`
  CLI grows an expiry story (an expiry-aware token read and a 401 hint).

- feat: harden secret-file handling (breaking) ([8ce4286](https://github.com/fuzdev/fuz_app/commit/8ce4286))

  Three related changes, all wire-invisible:

  - **The bootstrap-token read is hardened** — the P1 twin of the Rust spine's
    `fuz_sys::secure_file::load_secure_file`. `AppDeps` /
    `CreateAppBackendOptions` replace `stat` + `read_text_file` (both existed
    only for bootstrap) with one `read_secure_file` capability, implemented on
    every runtime (`FsSecureReadDeps`): symlinks are refused (`O_NOFOLLOW` on
    Node), any group/other-accessible mode is refused (must be `0600`/`0400`,
    checked on the open descriptor), and a 4 KiB cap bounds the read. The
    boot-time availability probe (`check_bootstrap_status`) now reads through
    the same capability, so it can never report a window the request-time read
    refuses. Operator-visible: a hand-placed `0644` token now reports
    bootstrap unavailable with a logged reason (deployed hosts are already
    `0600`).
  - **The daemon-token producer moved to `testing/daemon_token_rotation.ts`**
    (behind `assert_dev_env`). No production assembly mints daemon tokens —
    the credential's only remaining role is the cross-process harness's keeper
    channel — so `write_daemon_token` / `start_daemon_token_rotation` leave
    `auth/daemon_token_middleware.ts`, which keeps only the credential
    consumer. The optional `chmod` dep is gone: the token file is written
    atomically at mode `0600`.
  - **`write_file_atomic` uses a unique exclusive temp** —
    `.{name}.tmp.{pid}.{counter}` with `O_EXCL` and an optional `{mode}`,
    so a crash-leftover temp can never be reopened `O_TRUNC` with a stale
    permissive mode and published by the rename. `FsWriteDeps.write_text_file`
    gains `{mode?, exclusive?}` options and `mkdir` gains `mode`.
    `dev/setup.ts` drops the `set_permissions?` callbacks — the `.env` and
    bootstrap-token writes now create at `0600` (state dir `0700`) directly,
    so consumers delete their `Deno.chmod` wrappers.

## 0.109.0

### Minor Changes

- feat: allowlist the db-admin browser and bound its reads ([e08af77](https://github.com/fuzdev/fuz_app/commit/e08af77))

  `create_db_route_specs` now requires `browsable_tables` — an explicit allowlist
  gating the table list, detail, and row-`DELETE`. An unlisted table 404s exactly
  like one that doesn't exist, and the credential floor (`NON_BROWSABLE_TABLES`:
  `account`, `auth_session`, `api_token`, `bootstrap_lock`) is subtracted even
  when named.

  Reads are bounded: browse and delete run under `SET LOCAL statement_timeout`
  (`DB_ADMIN_STATEMENT_TIMEOUT_MS`), bytea / bytea[] values return as
  `<N bytes>` placeholders, and `offset`/`limit` accept strict integer spellings
  only (`[+-]?digits`, twinning the Rust spine — `1e2`, `5.0`, and whitespace
  now 400).

  The row-`DELETE` compares `"<pk>"::text = $1` (a mistyped id is a 404, not a
  PG cast error) and defers its `db_admin_row_delete` audit emit via
  `emit_after_commit`, so the trail can't claim a delete that failed at COMMIT.

  Also: the two GET routes now declare `transaction: true` (visible in
  `generate_app_surface`), the UI page-size cap is single-sourced from
  `DB_TABLE_ROWS_LIMIT_MAX` (`TABLE_LIMIT_MAX` is gone), and
  `EmitAfterCommitContext` dropped its unused `log` field, so `RouteContext`
  satisfies it directly.

  **Breaking**: `DbRouteOptions.browsable_tables` is required — name the tables
  your deployment browses (there is deliberately no "all" option).

- feat: audit db-admin row deletes (`db_admin_row_delete`) ([47ccb4c](https://github.com/fuzdev/fuz_app/commit/47ccb4c))

  Every successful `DELETE /tables/:name/rows/:id` through the db-admin browser
  emits a `db_admin_row_delete` audit event — account-grain attribution, metadata
  `{table, pk_column, id}`; refusals emit nothing. New builtin in
  `AUDIT_EVENT_TYPES`, twinned by the Rust spine's `AuditEventType::DbAdminRowDelete`.

  **Breaking**: `create_db_route_specs(options)` is now
  `create_db_route_specs(deps, options)` — `deps` is the new `DbRouteDeps`, a
  structural `audit` slice of `AppDeps`; pass `ctx.deps`. Wrappers that re-auth
  the specs must thread the deps through.

- fix: add the `audit_log.metadata` GIN the per-cell audit timeline assumes ([21f59b3](https://github.com/fuzdev/fuz_app/commit/21f59b3))

  **New migration: `audit_log_metadata_gin_index`.** `query_audit_log_list_by_cell`
  reconstructs a cell's timeline by OR-ing `metadata @> '{...}'::jsonb` containment
  clauses against `audit_log`, but `full_auth_schema` ships only btree indexes — so
  every timeline read has been a sequential scan of the whole log, degrading with
  audit volume. The query's own docs claimed the clauses hit "the existing GIN on
  `audit_log.metadata`"; no migration ever created one. They now name
  `idx_audit_log_metadata`.

  `jsonb_path_ops` rather than the default `jsonb_ops` — it serves exactly the `@>`
  operator these queries use, from a smaller index. The migration name matches the
  Rust twin byte for byte, as the migration-tracker parity gate requires. No API or
  wire change.

  Docs correction that came out of it: `docs/migrations.md` and
  `docs/architecture.md` claimed append-only "is NOT the rule today" and told
  authors to edit released entries in place. That is true of the pre-stable
  `fuz_cell` / `fuz_cell_history` / `fuz_facts` namespaces and **false** of
  `fuz_auth`, which is frozen — an operator who followed it against a deployed
  auth database would land a silent no-op. Both now state the rule per namespace.

- feat: exclude the audit trail and singleton bookkeeping from db-admin row-delete ([f0e0d90](https://github.com/fuzdev/fuz_app/commit/f0e0d90))

  `http/db_routes.ts` gains `NON_DELETABLE_TABLES` — `audit_log`,
  `bootstrap_lock`, `app_settings`, `schema_version` — refused with 400
  `table_not_deletable` before the key-shape check. A generic storage endpoint has
  no business deleting a row whose meaning lives in the domain layer: deleting an
  `audit_log` row tampers with the trail _and_ with revocation (the SSE and WS auth
  guards close live streams by listening to audit events); deleting
  `bootstrap_lock` leaves `check_bootstrap_status` advertising a window that
  `bootstrap_account.ts` then always refuses; deleting `app_settings` makes every
  settings read throw. `schema_version` is composite-keyed so it was already
  refused — naming it makes that intentional rather than incidental.

  `DbRouteOptions.non_deletable_tables` adds consumer tables; it is unioned with
  the builtin set and never replaces it.

  `GET /tables/:name` gains `deletable: boolean` — what the `DELETE` will actually
  accept — so clients hide the affordance instead of discovering the refusal.
  `TableState` gains `deletable` plus a derived `can_delete`; gate delete UI on
  `can_delete` rather than `primary_key`. Absent `deletable` in a response reads as
  `false`, so the affordance fails closed.

  Rust twin (`fuz_db_admin`) needs the same exclusion set, error code, and
  `deletable` field to stay wire-identical.

### Patch Changes

- fix: refuse db-admin row-`DELETE` on composite or absent primary keys ([f0e0d90](https://github.com/fuzdev/fuz_app/commit/f0e0d90))

  `http/db_routes.ts` looked up primary keys with `LIMIT 1`, so a composite key
  surfaced as one arbitrary member column and `DELETE /tables/:name/rows/:id`
  filtered on that column alone — deleting one `cell_field` row wiped every field
  of that name on every cell while reporting `{success: true}`. Five `public`
  tables have composite keys (`cell_field`, `cell_item`, `fact_ref`, `memo`,
  `schema_version`).

  The delete now proceeds only when the key is exactly one column — composite or
  absent refuses with 400 `table_no_primary_key` and deletes nothing — and
  `GET /tables/:name` reports `primary_key: null` in the same two cases, so
  `TableState` withholds the delete affordance. Keeper-only surface; converges
  with the Rust spine's `fuz_db_admin`.

  Also: `cell_list({shared_with: 'me'})` now runs in the cross-backend
  `cell_relations` suite via `describe_cell_relations_cross_tests`.

- fix: an unreadable token file now closes the bootstrap window ([79281eb](https://github.com/fuzdev/fuz_app/commit/79281eb))

  `POST /api/account/bootstrap` returned `404 token_file_missing` and left
  `bootstrap_status.available` set, so every later request took the same leg and
  wrote another `bootstrap` failure audit row — one INSERT per request from any
  unauthenticated caller, for the life of the process. `check_bootstrap_status`
  already reads an unreadable file as unavailable at startup, so the boot check
  and the request path disagreed about the same condition. Reachable by deleting
  the token or narrowing its permissions after boot.

  They now agree: the first such failure flips `available` to `false`, later
  requests take the write-free `403 already_bootstrapped` short-circuit, and
  `GET /api/account/status` stops advertising a window that can't be walked
  through.

  **Behavior change on the error path.** A deployment whose token file becomes
  unreadable mid-window now needs the file restored **and** the server restarted
  before bootstrap reopens. Bootstrap could not have succeeded in that state
  either way; the refusal is just sticky now.

  Converges with the Rust spine's `bootstrap_handler`.

- fix: map PG 18's `23001` restrict_violation to the db-admin delete's 409 ([bef0672](https://github.com/fuzdev/fuz_app/commit/bef0672))

  PostgreSQL 18 raises SQLSTATE `23001` (`restrict_violation`) instead of
  `23503` for `ON DELETE RESTRICT` foreign keys, so deleting a
  RESTRICT-referenced row through `DELETE /tables/:name/rows/:id` returned a
  500 on PG 18 backends instead of the 409 `foreign_key_violation` it returns
  on PG ≤17 (and PGlite). Both codes now map to the same 409. Also adds
  `pg_error_code` to `db/pg_error.ts` — the SQLSTATE extractor the route (and
  `is_pg_unique_violation`) now share. Converges with the Rust spine's
  `fuz_db_admin` (its `PgErrorKind` gained `RestrictViolation`, plus
  `InvalidTextRepresentation`/`NumericValueOutOfRange` for the typed-compare
  404s).

- fix: compare db-admin delete ids typed instead of via `::text` ([bef0672](https://github.com/fuzdev/fuz_app/commit/bef0672))

  `DELETE /tables/:name/rows/:id` filtered with `WHERE "<pk>"::text = $1`, which
  seq-scans (the cast defeats the PK index — under the browser's
  `statement_timeout` a large table's delete could time out) and compares
  renderings rather than values (a valid uppercase-uuid spelling matched
  nothing; citext lost case-insensitivity). The filter is now typed —
  `WHERE "<pk>" = $1` with the id sent as an untyped text-format parameter, so
  PG coerces it with the PK type's input function: index-scan deletes and
  canonical per-type semantics. An id that cannot be a value of the PK type
  (22P02/22003), or that carries a NUL byte the server encoding rejects
  (22021 — previously a 500), maps to the same masked 404 `row_not_found` as
  a typed miss.
  The accepted cost: non-canonical spellings of the same value now match
  (`'007'` deletes bigint row `7`).

  The `db_admin_row_delete` audit metadata now records `id` as the deleted
  row's canonical `::text` rendering (read back via `RETURNING`), not the
  URL-supplied spelling. Converges with the Rust spine's `fuz_db_admin`.

## 0.108.0

### Minor Changes

- fix: stop a successful auth from refunding the per-IP rate limit budget, and give each auth surface its own IP bucket ([1c49825](https://github.com/fuzdev/fuz_app/commit/1c49825))

  **Behavior change on every auth route.** A successful login, password change,
  signup, or bootstrap no longer calls `reset` on a per-IP limiter. The
  account-grain reset stays where one exists — login, password change, and signup.
  Bootstrap has no account-grain bucket (it predates any account), so a successful
  bootstrap now clears nothing at all.

  The per-IP bucket is the distributed-spray backstop, and refunding it on success
  made that budget unbounded: an attacker holding any one credential could
  interleave their own logins with guesses against arbitrary victim usernames and
  spray indefinitely from a single address. The per-account limiter still bounds
  any single target, but the IP-level aggregate — the thing that bounds guessing
  _across_ targets — was neutralized by one login. Under `open_signup` the cheapest
  version needs no credential at all: creating a throwaway account zeroed the
  budget, and the per-account limiter never applies to the attacker's own signups.

  Clearing the account-grain bucket is safe for the reason the IP one isn't: that
  key _is_ the account being attacked, so clearing it requires that account's
  credential and can only widen the budget against an account the caller already
  holds.

  Rejected alternative worth naming: decrementing instead of zeroing. It reads as
  the moderate option and is not one — at the cap the attacker cycles
  success-then-guess forever, doubling the cost per guess while leaving the budget
  unbounded. The cross-backend and in-process tests both bound total requests
  specifically so that implementation fails them.

  **Breaking: `ip_rate_limiter` is gone, replaced by three per-surface fields.**
  On `AppServerOptions` and `AppServerContext`:
  `login_ip_rate_limiter` (login + password change), `signup_ip_rate_limiter`,
  `bootstrap_ip_rate_limiter`. The route-factory options follow —
  `AccountRouteOptions.login_ip_rate_limiter`,
  `SignupRouteOptions.signup_ip_rate_limiter`,
  `BootstrapRouteOptions.bootstrap_ip_rate_limiter` — and
  `AuthSessionRouteOptions` no longer carries a limiter field at all (each factory
  names its own). Each defaults to its own 5/15min limiter when omitted; `null`
  still disables. **A consumer that passed `ip_rate_limiter: null` to disable
  rate limiting must now pass all three**, or signup and bootstrap silently get
  live default limiters. Startup config diagnostics now name the disabled surface.

  The split is what makes the monotone bucket affordable. Once a success no longer
  refunds it, one shared instance means a failure on any surface spends the budget
  that bounds guessing on every other one: a fumbled bootstrap token leaves the
  operator's _login_ budget nearly exhausted on a deployment where their new
  account is the only one that exists, and an open-signup bot denies login to
  every user behind its egress. Login and password change still share one instance
  — password change is password-bearing on the same account grain, and the Rust
  spine shares `login_ip_rate_limiter` across both.

  The 5-attempt cap was deliberately **not** widened. Widening buys NAT'd-egress
  headroom by loosening the one bound that caps credential guessing from a single
  address; splitting the shared bucket buys the same headroom without touching
  that bound. Consumers wanting the old single-budget posture pass the same
  `RateLimiter` instance to all three fields.

  **Costs to accept**, now bounded per-surface but not eliminated: on a NAT'd
  egress the IP budget is unforgiving within its window, and accidental exhaustion
  is likelier than under the refund. Sustaining a _deliberate_ lockout also got
  cheaper — under the refund an attacker holding an egress at the cap lost the
  whole bucket the moment any user logged in successfully; now losing that race
  costs them nothing. The refund was never a defense against this (a full bucket
  refuses the very success that would clear it), but it did make the attack
  fragile. There is no operator "clear this IP" action; within a window the
  remedies are waiting it out or restarting. All documented in `docs/security.md`
  §Rate Limiting.

  Converges with the Rust spine, which had the identical refund defect and already
  kept `signup_ip_rate_limiter` separate from `login_ip_rate_limiter`. Pinned on
  both impls over real HTTP by a new `login_security` cross-backend case
  (interleaved successes must still 429 within a bounded request budget) and
  in-process by `rate_limiter.handlers.test.ts` (login + signup),
  `password_change.test.ts`, and `rate_limiter.bootstrap.db.test.ts`.

- remove the bearer-auth rate limiter, and index `api_token.token_hash` ([609ee35](https://github.com/fuzdev/fuz_app/commit/609ee35)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))

  **Breaking: `bearer_ip_rate_limiter` is gone.** Removed from
  `AppServerOptions`, `AuthMiddlewareOptions`, and
  `create_bearer_auth_middleware`'s signature (now `(deps, log)`), along with its
  `config_diagnostics` warning. Consumers passing it — including
  `rate_limiters_disabled`-style bundles that set it to `null` — drop the field.
  The bearer middleware now has no hard-fail at all: it returns no status of its
  own, so every outcome soft-fails to "no credential" for the dispatcher to
  answer, and its `MiddlewareSpec` declares no errors (routes no longer inherit a
  429 from it).

  An API token is 32 bytes of CSPRNG output resolved by a blake3 hash lookup, so
  guessing one is bounded by entropy — ~184 bits even discounting the
  publicly-visible token-id prefix. The limiter made an unreachable number
  slightly larger, and it was not free: the check/record had to precede the async
  token lookup to close its own TOCTOU window, so a burst of concurrent requests
  carrying a **valid** token recorded against itself and the last one 429'd — an
  availability bug for exactly the automation bearer auth exists to serve. It also
  short-circuited ahead of the RPC dispatcher, so a throttled RPC call answered
  with a REST-shaped error instead of a JSON-RPC envelope. Rate limiting stays on
  the password-bearing surfaces (login, bootstrap, password change, signup) and on
  bounding attacker-controlled writes. The Rust spine never had a bearer limiter;
  this converges to it.

  **Breaking: `describe_rate_limiting_tests` creates 2 groups, not 3**, and its
  `rpc_endpoints` option is now optional — only the removed bearer group needed an
  RPC path, so the suite no longer hard-fails at setup when it is absent.

  **New migration: `api_token_hash_unique_index`.** `full_auth_schema` indexed
  `api_token(account_id)` and nothing else, so `query_validate_api_token`'s
  `WHERE token_hash = $1` — the lookup on the hot path of every
  bearer-authenticated request — has been a sequential scan since the table
  shipped. `UNIQUE` rather than a plain index: both spines resolve a token with an
  at-most-one read, so two rows sharing a hash would let the implementations
  silently disagree about which credential answered. The migration name matches
  the Rust twin byte for byte.

### Patch Changes

- Give the credential-cap evictions a stable tie-breaker, and pin the session cap ([f716eff](https://github.com/fuzdev/fuz_app/commit/f716eff))
  across both spines.

  `query_session_enforce_limit` and `query_api_token_enforce_limit` now order by
  `created_at DESC, id DESC`. `created_at` defaults to `NOW()` — the _transaction_
  timestamp — so rows born in one transaction tie, and an untied `OFFSET` could
  keep a different set on two evaluations of the same rows. The `id` leg makes the
  survivors deterministic; it does not make the row just inserted a guaranteed
  survivor, and it does not close the concurrent-creator race (both TSDoc comments
  say so explicitly).

  Adds `describe_session_cap_cross_tests`
  (`testing/cross_backend/session_cap.ts`) — a cross-backend suite asserting that
  logging in past `DEFAULT_MAX_SESSIONS` evicts the oldest session while the
  newest cookie still resolves. The Rust spine had no session cap at all until
  now, so the control was shipped on one implementation and absent on the other
  with nothing crossing the wire to notice; this is the pin that fails on either.

## 0.107.0

### Minor Changes

- feat: run authority gates before input validation, and gate token-scoped capabilities declaratively ([f5ad8ff](https://github.com/fuzdev/fuz_app/commit/f5ad8ff))

  **Breaking on the wire.** Both dispatchers now run **401 → authorization phase →
  403 → 400 → handler**, and `apply_route_specs` moved body validation behind the
  post-authorization guards to match. A caller the credential / scope / role gates
  refuse gets that denial instead of an `invalid_params` 400, which confirmed the
  method exists and described how to call it to a channel that may never reach it.
  Converges with the Rust spine. Consumers asserting 400-before-403 flip those
  expectations.

  Params and query still validate first, so the authorization phase reads the
  `acting` selector raw (`parse_acting`, new export); a malformed one reads as
  omitted and input validation rejects it a step later.

  **Breaking: `AuthGuards.pre_validation` is now `pre_authorization`.** Both
  phases run ahead of body validation now, so the names say which side of the
  authorization phase a guard sits on. Consumers implementing a custom
  `AuthGuardResolver` rename the returned field.

  **Breaking: the REST credential-type gate moved to `pre_authorization`.**
  `require_credential_types` never reads the resolved `RequestContext`, so it runs
  ahead of actor resolution now, leaving `require_role` as the only
  post-authorization guard — REST route specs run **presence → channel → scope →
  role**, the order actions already used. Observable: a wrong-channel caller on a
  multi-actor account gets `credential_type_required` (403) instead of
  `actor_required` (400), no longer disclosing that the account has multiple
  actors.

  **New `auth.required_scope` on `RouteAuth`** names the capability a **narrowed**
  api token's scope must admit, as the same `<section>:<id>` string the denial
  reports back — `surface:<name>` (a non-RPC surface, refused to every narrowed
  token) or `rpc:<method>` (one method, refused unless the token lists it).
  Declaring it mounts `require_token_scope` (new export) as a `pre_authorization`
  guard. The bare-hash fact read and the audit SSE stream declare it instead of
  checking in-handler, so a narrowed token hears about its scope rather than about
  a role it also lacks; `register_ws_endpoint` mounts the same guard ahead of its
  role guard.

  Registration throws on a malformed capability, on the field appearing on an
  `ActionSpec` (the dispatcher derives it from the method there), and on a public
  route declaring it.

  **The identifier half is open** — name your own surface (`surface:file_store`)
  with no registration, declaratively or via `token_scope_surface_denial` for a
  surface that isn't a route spec. A surface name labels which surface refused and
  decides nothing, and the sibling `rpc:` arm of the same field has always carried
  arbitrary consumer method names.

  **`create_action_route_spec` now gates the routes it derives.** A bridged route
  never reaches `perform_action`, so the per-method scope check could not fire on
  it — a bearer-reachable bridged route was a surface a narrowed token walked
  straight through. The bridge derives `auth.required_scope: 'rpc:<method>'`, so a
  token minted for the method reaches the route and one that wasn't gets the 403 it
  would over RPC. Skipped for public actions; an explicit `required_scope` on
  `options.auth` wins — pass a `surface:<name>` when bridging a stream or download,
  where the whole-surface rule applies instead.

  **New `TokenScopeRequiredError`**, derived at 403 from `auth.required_scope` and
  unioned with the role / credential-type shapes. Without it the surface-gated
  routes derived `PermissionError` alone, so the denial a narrowed token actually
  receives went undocumented in the generated attack surface.

  Regenerate your attack-surface snapshot if you mount the audit stream, the
  bare-fact route, or any bridged action. If you mount your own bearer-reachable
  surface, or rewrite a spine route's `auth` to admit a credential the shipped gate
  refused, declare `required_scope` on those routes and audit them yourself — the
  spine's census covers only the spine's own surfaces. See `docs/security.md`
  §Token scoping.

## 0.106.1

### Patch Changes

- fix: brand `session_id` on the `AccountSessionsRpc` adapter, and require `fuz_util >=0.68.0` ([25a0233](https://github.com/fuzdev/fuz_app/commit/25a0233))

  `SessionId` became a branded type in 0.105.0, but `AccountSessionsRpc.revoke`
  kept declaring `{session_id: string}`. fuz_app's own code compiled because
  `AccountSessionsState.submit_revoke` widened the id back to `string` on the way
  through — so the gap was invisible in-repo and only surfaced in consumers,
  where adapting a typed RPC client to the interface fails to assign a plain
  `string` to the branded parameter. `AccountSessionsRpc.revoke` and
  `AccountSessionsState.submit_revoke` now take `SessionId`; `AuthSessionJson.id`
  already is one, so consumers wiring the adapter from their generated client
  compile without a cast.

  The `@fuzdev/fuz_util` peer range moves from `>=0.65.2` to `>=0.68.0`. The
  published bundle imports `@fuzdev/fuz_util/hash_schemas.ts`, which does not
  exist below 0.68 — a consumer satisfying the old range installed cleanly and
  then failed at import with `Cannot find package`. The range now states what the
  code actually needs.

## 0.106.0

### Minor Changes

- fix: enforce token scope on the audit SSE stream ([54c3544](https://github.com/fuzdev/fuz_app/commit/54c3544))

  Rule 3 of token scoping — _a narrowed token reaches no non-RPC surface_ — was
  enforced at the bare-hash fact read and the WS upgrade but not at the audit-log
  SSE stream, one of the four surfaces it names. That route is role-gated only and
  a bearer satisfies a role gate, so a token scoped to a couple of RPC methods
  could open the admin audit feed. `GET /audit/stream` now refuses it with the
  same flat `token_scope_required` body as its siblings.

  The three checks are now one guard, `token_scope_surface_denial(c, surface)`,
  exported from `auth/request_context.ts`. A new `token_scope_surface_census` test
  makes the set of credential-consuming surfaces an assertion — each classified as
  resolving the scope, consulting it, or exempt with a reason — so an unreviewed
  surface fails the suite instead of shipping ungated.

  Testing surface:

  - `ConformancePrincipal` gains `scoped_token`, a bearer minted with a narrowed
    scope, plus four conformance cases pinning `token_scope_required` and its
    `required_scope` on both spines.
  - **Fixed**: the cross-process harness's `mint_account` called
    `account_token_create` without the now-required `scope`, failing every
    cross-process test that mints a secondary account. Consumers running
    cross-backend suites against the Rust spine need this fix.

- remove validate_nginx and fact_write, document the real bearer posture ([6576390](https://github.com/fuzdev/fuz_app/commit/6576390)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- feat: scope api tokens with default-deny at mint ([45e059c](https://github.com/fuzdev/fuz_app/commit/45e059c))

  `api_token` gains a `scope JSONB NOT NULL` column via the appended
  `api_token_scope` migration. A token is either `full` or narrowed to named RPC
  methods, and a narrowed token is RPC-only — it reaches no non-RPC surface (the
  db-admin browser, the bare-hash fact read, the audit SSE stream, the WS
  upgrade). Enforced between the credential gate and the role gate.

  Breaking:

  - `account_token_create` requires `scope` (`{kind:'full'}` or
    `{kind:'methods',methods:[…]}`). There is no permissive default — that was the
    defect the 2026-02 `scope` column had.
  - `query_create_api_token` takes `scope` before `expires_at`.
  - `ClientApiTokenJson` gains `scope`, a display label.
  - New `ERROR_TOKEN_SCOPE_REQUIRED` denial reason, carrying `required_scope` in
    the `<section>:<id>` capability format (`rpc:<method>` / `surface:<name>`).

  Existing tokens are backfilled as `full` with `grandfathered: true` — they keep
  working, and the marker keeps the debt countable rather than invisible.

## 0.105.0

### Minor Changes

- add branded `SessionId` ([fa6d489](https://github.com/fuzdev/fuz_app/commit/fa6d489)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- audit emission and dep injection patterns ([5c2565e](https://github.com/fuzdev/fuz_app/commit/5c2565e)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))

## 0.104.0

### Minor Changes

- feat: cell tree refs and moderation ([146dca9](https://github.com/fuzdev/fuz_app/commit/146dca9))

## 0.103.0

### Minor Changes

- feat: add `cell.kind` ([75b3639](https://github.com/fuzdev/fuz_app/commit/75b3639))

## 0.102.0

### Minor Changes

- feat: role grants with cross-backend tests ([7a1d74b](https://github.com/fuzdev/fuz_app/commit/7a1d74b))

## 0.101.1

### Patch Changes

- feat: support divergence detection in db status helpers ([a7468df](https://github.com/fuzdev/fuz_app/commit/a7468df))

## 0.101.0

### Minor Changes

- consolidate env handling ([e82a96e](https://github.com/fuzdev/fuz_app/commit/e82a96e)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- chore: rework APIs to avoid forced cross-backend deps ([8a1dbee](https://github.com/fuzdev/fuz_app/commit/8a1dbee))

## 0.100.0

### Minor Changes

- feat: gate X-Accel fact serving behind a validated XAccelConfig boot check ([308c740](https://github.com/fuzdev/fuz_app/commit/308c740))

## 0.99.0

### Minor Changes

- feat: rework migrations ([262b34f](https://github.com/fuzdev/fuz_app/commit/262b34f))

## 0.98.1

### Patch Changes

- fix: action codegen output ([6444365](https://github.com/fuzdev/fuz_app/commit/6444365))

## 0.98.0

### Minor Changes

- test: improve cross-backend auth tests ([f651b8f](https://github.com/fuzdev/fuz_app/commit/f651b8f))
- feat: rework `ActionDispatcher` and add peer requests ([3f6acc0](https://github.com/fuzdev/fuz_app/commit/3f6acc0))

### Patch Changes

- fix: some queries now select only active actors and ignore tombstones ([1e7e3fc](https://github.com/fuzdev/fuz_app/commit/1e7e3fc))

## 0.97.0

### Minor Changes

- fix: daemon-token middleware soft-fails on browser-context/invalid/no-keeper ([d1f0ad7](https://github.com/fuzdev/fuz_app/commit/d1f0ad7))

## 0.96.0

### Minor Changes

- fix(spine parity): filter soft-deleted actors, nosniff/CSP on fact serving, sort cell refs ([9905822](https://github.com/fuzdev/fuz_app/commit/9905822))

### Patch Changes

- fix: parse BIGINT as number ([2d46838](https://github.com/fuzdev/fuz_app/commit/2d46838))

## 0.95.0

### Minor Changes

- test: add peer/ping cross-backend suite + ws on_request responder seam ([84ea91a](https://github.com/fuzdev/fuz_app/commit/84ea91a))

## 0.94.0

### Minor Changes

- test: pin response-header no-fingerprint in the conformance gate ([30f1156](https://github.com/fuzdev/fuz_app/commit/30f1156))

### Patch Changes

- test: harden login timing tests ([fdd4c16](https://github.com/fuzdev/fuz_app/commit/fdd4c16))
- test: pin twin-impl auth probing masks and add equivalent_group byte-identity gate ([c9875ba](https://github.com/fuzdev/fuz_app/commit/c9875ba))

## 0.93.0

### Minor Changes

- feat: add cross-process login rate-limit + XFF parity gate ([040900b](https://github.com/fuzdev/fuz_app/commit/040900b))
  - **Breaking:** rename `create_schema_parity_global_setup` → `create_dual_spawn_global_setup` (and `SchemaParityGlobalSetupOptions` → `DualSpawnGlobalSetupOptions`, module `testing/cross_backend/create_dual_spawn_global_setup.js`) — it's the generic two-backend dual-spawn maker, not parity-specific. Update imports.
  - Add `describe_login_security_cross_tests` (`testing/cross_backend/login_security.js`): cross-process login `429` + `Retry-After` and `X-Forwarded-For` bucket-keying parity, on a dedicated `cross_backend_security` dual-spawn project.
  - `create_spine_route_specs` now honors `ctx.ip_rate_limiter` / `ctx.login_account_rate_limiter` instead of forcing them null; the spine test binary gates the login limiters on `FUZ_LOGIN_RATE_LIMIT_ENABLED`.

## 0.92.0

### Minor Changes

- fix: redact internal detail from production error responses ([776234d](https://github.com/fuzdev/fuz_app/commit/776234d))
  - omit Zod validation `issues` (RPC `error.data`, REST `issues`)
  - mask raw `internal_error` exception messages

### Patch Changes

- use `to_error_message` from `@fuzdev/fuz_util` instead of inline `instanceof Error` checks ([a20add7](https://github.com/fuzdev/fuz_app/commit/a20add7)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))

## 0.91.0

### Minor Changes

- feat: cross-impl RPC action-manifest parity gate ([be20d58](https://github.com/fuzdev/fuz_app/commit/be20d58))

  - `_testing_action_manifest` — daemon-token RPC backdoor that dumps a backend's live registry as a normalized `ActionManifest` (`{method, side_effects, account, actor, roles, credential_types}`); appended at `build_full_spine_rpc_actions` so it enumerates every mounted method
  - `build_action_manifest` / `diff_action_manifests` / `assert_action_manifests_equal` (+ `capture_action_manifest`) — the action-surface twin of schema parity; gates that the TS spine and Rust `testing_spine_stub` mount the same method set + per-method auth shape, exact (no allowlist)
  - split `BackendShapeNotes` (non-gating wiring facts: `bearer_auth` / `trusted_proxy` / `login_rate_limit`) out of `BackendCapabilities` so the capability type carries only flags a suite gates on
  - rename the `cross_backend_schema_parity` project → `cross_backend_parity` (`npm run test:cross:parity`) — one dual-spawn now serves both the schema- and manifest-parity gates

- feat: add `create_all_cell_actions` cell bundle + cross-backend method-coverage reconciliation ([8d133aa](https://github.com/fuzdev/fuz_app/commit/8d133aa))
  - `create_all_cell_actions(deps, {roles})` — handler-side cell aggregator (CRUD + grant + field + item + audit), the twin of `all_cell_action_specs`; collapses the duplicated 5-factory mount
  - `build_full_spine_rpc_actions` / `full_spine_rpc_endpoints` — single-sourced full spine RPC mount
  - `assert_rpc_method_coverage` (+ `MethodCoverageEntry` / `MethodCoverageTier` / `RpcMethodCoverageInput`) — reconciles a backend's live RPC method set against a tagged coverage manifest

## 0.90.0

### Minor Changes

- test: improve cross-backend tests and tighten some inputs ([6b3cd54](https://github.com/fuzdev/fuz_app/commit/6b3cd54))
  - `Email`: structural `local@domain.tld` regex (replaces `z.email()`), 254-**byte** bound (RFC 5321 octets), rejects `White_Space ∪ {U+FEFF}`, accepts `a@b.c` + consecutive dots
  - signup `email` now `nullish` (`null` = absent)
  - `SMTP_USER` → `sensitivity: 'secret'` (masked in startup summary); `PORT` → integer `1..=65535`

## 0.89.0

### Minor Changes

- feat: bundle `GET /status` into account routes; gate cross-backend body-size + account-status divergences ([0f03149](https://github.com/fuzdev/fuz_app/commit/0f03149))
  - `create_account_route_specs` now serves `/status` (relative path, prefixed to `/api/account/status`); pass `bootstrap_status` and drop any separate `create_account_status_route_spec` mount
  - new `BackendCapabilities`: `account_status` (fail-loud status-route gate, replaces a silent 404-skip) and `oversized_reject_closes_connection` (Bun drains + keepalives vs Node/Deno/Rust close)
  - body-size smuggling probe forks on close-vs-drain, asserting no-desync on every backend

## 0.88.0

### Minor Changes

- rework to avoid hono dep for Rust cross-backend consumers ([86a1fb5](https://github.com/fuzdev/fuz_app/commit/86a1fb5)) ([testing](https://github.com/fuzdev/fuz_app/commit/testing))

## 0.87.0

### Minor Changes

- fix: strengthen cross-backend body-size coverage and tidy the imperative cross-suite options ([88fd7d7](https://github.com/fuzdev/fuz_app/commit/88fd7d7))
  - Add `describe_body_size_cross_tests` (413 boundary pair) and `describe_body_size_smuggling_cross_tests` (raw-socket request-smuggling probe) testing helpers
  - Conformance-table runner now asserts RPC `error.data.reason` whenever a row declares one (was skipped when absent), matching REST
  - Replace the cell-scoped `CellCrossTestOptions` with neutral `CrossSuiteOptions` / `RpcPathCrossSuiteOptions` in `testing/cross_backend/setup.ts`; imperative cross suites alias the neutral base
  - Expand `docs/security.md` body-size section (connection-close on 413, global-only cap guidance)

## 0.86.0

### Minor Changes

- fix: discard post-commit effects on handler rollback ([e94b806](https://github.com/fuzdev/fuz_app/commit/e94b806))
  - `emit_after_commit` thunks now fire **iff** the handler's transaction commits — a rolled-back handler discards them instead of leaking notifications for state that never committed
  - enforced at both dispatch sites (RPC/WS + REST) via the new `dispatch_with_post_commit_rollback` export from `http/pending_effects.js`
  - the eager `pending_effects` queue (audit attempt-writes) is unchanged — still survives rollback by design

## 0.85.1

### Patch Changes

- harden the `_testing_*` test backdoor and cover it as a security surface ([ad38bd3](https://github.com/fuzdev/fuz_app/commit/ad38bd3)) ([security](https://github.com/fuzdev/fuz_app/commit/security))
  - `_testing_mint_session` now requires a negative `expires_in_seconds` — the backdoor can only mint an already-expired session row, never a valid session for an arbitrary account
  - add `assert_no_testing_methods` surface invariant (run by `assert_rpc_ws_surface_invariants`): a `_testing_*` action can no longer leak onto a declared `AppSurface`
  - add `describe_testing_backdoor_cross_tests` — cross-process negative-credential parity (session/bearer/anonymous → 401/403) pinning the daemon-token gate on the backdoor actions, including the `_testing_schema_snapshot` schema-dump read
  - enforce the production-exclusion guard: a new coverage test asserts every runtime-reachable `testing/` module carries the load-time `assert_dev_env` import (previously a documented-but-unchecked property); added the missing guard to `mock_fs` + `ws_round_trip`
  - document the test-backdoor security properties in `docs/security.md` (daemon-token-gated, off-surface, DEV-excluded)

## 0.85.0

### Minor Changes

- feat: harden test-DB reset to `DROP SCHEMA` ([cd8b84e](https://github.com/fuzdev/fuz_app/commit/cd8b84e))
  - `drop_auth_schema(db)` now resets the whole `public` schema (`DROP SCHEMA public CASCADE; CREATE SCHEMA public`) instead of dropping an enumerated auth-table list — drift-proof, and it clears consumer-owned tables too, so a consumer's `init_schema` no longer needs its own pre-drop loop
  - remove `auth_drop_tables` (the enumerated list `drop_auth_schema` used) — for a full reset call `drop_auth_schema`; for between-test row cleanup use `auth_truncate_tables`

## 0.84.0

### Minor Changes

- feat: add schema `/ready` endpoint ([83118aa](https://github.com/fuzdev/fuz_app/commit/83118aa))

## 0.83.0

### Minor Changes

- chore: fix peer deps ([46bc933](https://github.com/fuzdev/fuz_app/commit/46bc933))
- chore: upgrade peer deps ([cca66e6](https://github.com/fuzdev/fuz_app/commit/cca66e6))

### Patch Changes

- fix: fail loud on account-table schema drift instead of silently failing auth ([b7d27a2](https://github.com/fuzdev/fuz_app/commit/b7d27a2))

## 0.82.0

### Minor Changes

- feat: fact storage ([fa6b65d](https://github.com/fuzdev/fuz_app/commit/fa6b65d))

## 0.81.0

### Minor Changes

- feat: enum types ([df6b5fe](https://github.com/fuzdev/fuz_app/commit/df6b5fe))

## 0.80.0

### Minor Changes

- feat: drive multi-actor accounts cross-process on any spine ([531bc7b](https://github.com/fuzdev/fuz_app/commit/531bc7b))

## 0.79.0

### Minor Changes

- feat: testing for facts ([14ba9c6](https://github.com/fuzdev/fuz_app/commit/14ba9c6))

## 0.78.1

### Patch Changes

- feat: improve conformance tests ([5b2e59e](https://github.com/fuzdev/fuz_app/commit/5b2e59e))

## 0.78.0

### Minor Changes

- feat: add `server/app_server_context.ts` ([1e14769](https://github.com/fuzdev/fuz_app/commit/1e14769))

## 0.77.0

### Minor Changes

- feat: support `NotificationSender` in spine ([42cd49b](https://github.com/fuzdev/fuz_app/commit/42cd49b))

## 0.76.0

### Minor Changes

- feat: more rust parity ([0039b48](https://github.com/fuzdev/fuz_app/commit/0039b48))

## 0.75.0

### Minor Changes

- feat: improve cross-backend tests ([fc03999](https://github.com/fuzdev/fuz_app/commit/fc03999))

## 0.74.0

### Minor Changes

- feat: streaming uploads ([71aff10](https://github.com/fuzdev/fuz_app/commit/71aff10))

## 0.73.0

### Minor Changes

- test: improve `testing/rpc_round_trip.ts` ([980f861](https://github.com/fuzdev/fuz_app/commit/980f861))

## 0.72.1

### Patch Changes

- fix: make peer deps optional for `@node-rs/argon2` and `hono` ([214889e](https://github.com/fuzdev/fuz_app/commit/214889e))

## 0.72.0

### Minor Changes

- feat: account-wide close-on-revoke, session-scoped close-on-revoke ([2db8813](https://github.com/fuzdev/fuz_app/commit/2db8813))

## 0.71.1

### Patch Changes

- feat: sse support for `testing/cross_backend/spine_stub_backend_config.ts` ([bd02188](https://github.com/fuzdev/fuz_app/commit/bd02188))

## 0.71.0

### Minor Changes

- feat: add cross-impl schema-parity diffing ([9948b3d](https://github.com/fuzdev/fuz_app/commit/9948b3d))
- singularize table names ([4286ff5](https://github.com/fuzdev/fuz_app/commit/4286ff5)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- feat: schema parity testing ([ad0b5c4](https://github.com/fuzdev/fuz_app/commit/ad0b5c4))

## 0.70.0

### Minor Changes

- feat: more cross-backend test helpers ([53dc6c8](https://github.com/fuzdev/fuz_app/commit/53dc6c8))

## 0.69.0

### Minor Changes

- simplify rpc usage on the frontend ([3dbfbd9](https://github.com/fuzdev/fuz_app/commit/3dbfbd9)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- feat: improve cross-backend tests ([edf69da](https://github.com/fuzdev/fuz_app/commit/edf69da))

## 0.68.0

### Minor Changes

- feat: account and actor delete, purge, and undelete ([96c8313](https://github.com/fuzdev/fuz_app/commit/96c8313))
- feat: cells and facts ([96c8313](https://github.com/fuzdev/fuz_app/commit/96c8313))

## 0.67.1

### Patch Changes

- fix: bun cross-backend server hanging ([fa6185d](https://github.com/fuzdev/fuz_app/commit/fa6185d))

## 0.67.0

### Minor Changes

- feat(testing): fresh-keeper-per-test cross-process model ([7fd038e](https://github.com/fuzdev/fuz_app/commit/7fd038e))
- feat: cross-backend tests ([7fd038e](https://github.com/fuzdev/fuz_app/commit/7fd038e))

## 0.66.0

### Minor Changes

- rename `WsClient` from `MockWsClient` ([c1b353b](https://github.com/fuzdev/fuz_app/commit/c1b353b)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- feat: cross-backend test infra ([c1b353b](https://github.com/fuzdev/fuz_app/commit/c1b353b))
- feat: add `TestingRateLimiter` and `bootstrap_backend` ([0eb5d29](https://github.com/fuzdev/fuz_app/commit/0eb5d29))

## 0.65.0

### Minor Changes

- chore: rename env vars to have `FUZ_` and `PUBLIC_FUZ_` prefixes ([d5cd535](https://github.com/fuzdev/fuz_app/commit/d5cd535))
- migrate testing-suite audit reads and offer-accept fixtures from raw SQL to RPC ([6d3ec76](https://github.com/fuzdev/fuz_app/commit/6d3ec76)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))
- feat: cross-backend tests ([aec8b2c](https://github.com/fuzdev/fuz_app/commit/aec8b2c))
- feat: add `src/lib/testing/schema_introspect.ts` and `src/lib/testing/schema_parity.ts` for cross-backend tests ([6828f5a](https://github.com/fuzdev/fuz_app/commit/6828f5a))
- feat: `BootstrapOutput` now returns account and actor ([d3229e2](https://github.com/fuzdev/fuz_app/commit/d3229e2))
- fix: change `audit_log` table `seq` to BIGSERIAL from SERIAL ([6828f5a](https://github.com/fuzdev/fuz_app/commit/6828f5a))

## 0.64.0

### Minor Changes

- feat: improve attack surface for rpc and ws ([469cdf7](https://github.com/fuzdev/fuz_app/commit/469cdf7))
- feat: backend hardening ([d56f59e](https://github.com/fuzdev/fuz_app/commit/d56f59e))

  - IPv6 canonicalization via `http/ip_canonical.ts` + `normalize_ip`; `Username` canonicalization at the schema layer
  - `ConnectionCloser` option on account/admin actions + routes — eager WS close on revoke before audit emit
  - `create_app_backend` closes the db on any post-`create_db` throw (no more pool leaks on init failure)
  - `CreateAppBackendOptions.on_audit_event` + `audit_log_config` replaced by required `audit_factory: ({db, log}) => AuditEmitter`. Fold both into the factory body, or pass `default_audit_factory` when neither is needed, and use the new `emit_decorator` option for test instrumentation
  - `TestAppServerOptions` mirrors the production shape — pass `audit_factory` instead of the old sugar fields. `CreateTestAppOptions.rpc_endpoints` moves to the top level (no longer accepted under `app_options`); `create_recording_audit_emitter` now also captures `emit_role_grant_target` calls

- feat: wire all rpc actions ([c74993a](https://github.com/fuzdev/fuz_app/commit/c74993a))

### Patch Changes

- fix: add `allowed_origins` to surface ([9e68688](https://github.com/fuzdev/fuz_app/commit/9e68688))

## 0.63.0

### Minor Changes

- feat: improve `auth.credential_type` for session actions ([4f0f3fe](https://github.com/fuzdev/fuz_app/commit/4f0f3fe))

## 0.62.0

### Minor Changes

- feat: improve `app_server.ts` option passthrough ([b8e44ae](https://github.com/fuzdev/fuz_app/commit/b8e44ae))

## 0.61.0

### Minor Changes

- feat: add `KeyedAsyncSlot` ([ef6d085](https://github.com/fuzdev/fuz_app/commit/ef6d085))
- feat: add `AsyncSlot` and remove `Loadable` ([51d0e3f](https://github.com/fuzdev/fuz_app/commit/51d0e3f))
- feat: refactor `ConfirmButton` ([3fc98bd](https://github.com/fuzdev/fuz_app/commit/3fc98bd))

## 0.60.0

### Minor Changes

- chore: rename declarations to be lowercase in more cases ([c45fd03](https://github.com/fuzdev/fuz_app/commit/c45fd03))
- feat: add `actor_lookup` + `actor_search` actions ([e64d28e](https://github.com/fuzdev/fuz_app/commit/e64d28e))

### Patch Changes

- feat: add `auth/all_action_spec_registries.ts` with canonical list of every fuz_auth action-spec registry ([7d27e67](https://github.com/fuzdev/fuz_app/commit/7d27e67))

## 0.59.0

### Minor Changes

- feat: declare `rate_limit: 'account'` on some action specs ([23df920](https://github.com/fuzdev/fuz_app/commit/23df920))

## 0.58.0

### Minor Changes

- refactor!: split `auth/*_schema.ts` modules — Zod stays in `_schema.ts`, DDL lives in `_ddl.ts` ([e880d7e](https://github.com/fuzdev/fuz_app/commit/e880d7e))

## 0.57.2

### Patch Changes

- admin audit + role-grant viewers key on `actor_id`; username resolver chains `actor → account` ([1eb1d77](https://github.com/fuzdev/fuz_app/commit/1eb1d77)) ([refactor](https://github.com/fuzdev/fuz_app/commit/refactor))

## 0.57.1

### Patch Changes

- fix: default empty action schemas to `{}` ([e14c1db](https://github.com/fuzdev/fuz_app/commit/e14c1db))

## 0.57.0

### Minor Changes

- fix: tighten `ValidationError` with enum `error`, optional `issues` ([c6247b2](https://github.com/fuzdev/fuz_app/commit/c6247b2))
- feat: teach surface error-schema audits + invariants to walk `anyOf` / `oneOf` union branches ([c6247b2](https://github.com/fuzdev/fuz_app/commit/c6247b2))

## 0.56.0

### Minor Changes

- feat: harden `resolve_client_ip` + `is_trusted_ip` against malformed XFF via `validate_ip_strict` ([f6f2400](https://github.com/fuzdev/fuz_app/commit/f6f2400))
- refactor!: rename `auth/route_guards.ts` → `auth/auth_guard_resolver.ts` ([#4](https://github.com/fuzdev/fuz_app/pull/4))
- chore: improve `auth_attack_surface.test.ts` ([3f41b79](https://github.com/fuzdev/fuz_app/commit/3f41b79))
- chore: remove `query_audit_log_list_for_account`; inline at test sites ([c0398ce](https://github.com/fuzdev/fuz_app/commit/c0398ce))
- fix: `GET /tables/:name` query schema coerces + clamps `offset`/`limit`; 400 on garbage input ([#4](https://github.com/fuzdev/fuz_app/pull/4))
- fix: tighten role/keeper gates ([dcf635b](https://github.com/fuzdev/fuz_app/commit/dcf635b))
- chore: rename `query_invite_claim` → `query_invite_claim_unscoped` ([f6f2400](https://github.com/fuzdev/fuz_app/commit/f6f2400))
- feat: rework auth for action specs — flat `RouteAuth`, unified `ActionContext`, `permit` → `role_grant` rename ([#4](https://github.com/fuzdev/fuz_app/pull/4))
- feat: emit `outcome=failure` audit rows on every signup denial path ([e4c3bb9](https://github.com/fuzdev/fuz_app/commit/e4c3bb9))
- chore: tighten password updates ([9540369](https://github.com/fuzdev/fuz_app/commit/9540369))
- fix(auth): re-sign session cookies on impending expiration ([247e785](https://github.com/fuzdev/fuz_app/commit/247e785))

### Patch Changes

- chore: split `session_cookie.test.ts` into three sibling test files by aspect ([247e785](https://github.com/fuzdev/fuz_app/commit/247e785))

## 0.55.0

### Minor Changes

- feat: actor-targetable offers + dispatcher-resolved acting actor ([#3](https://github.com/fuzdev/fuz_app/pull/3))

## 0.54.0

### Minor Changes

- feat: add `has_scoped_role` + `has_any_scoped_role` to `auth/request_context` ([b1d2390](https://github.com/fuzdev/fuz_app/commit/b1d2390))

### Patch Changes

- feat: widen `has_role` to accept `RequestContext | null` ([7075812](https://github.com/fuzdev/fuz_app/commit/7075812))
- feat: support literals in `generate_valid_value` ([3769e23](https://github.com/fuzdev/fuz_app/commit/3769e23))

## 0.53.0

### Minor Changes

- feat: add `rate_limit?` to `ActionSpec`; wire shared per-action limiters through HTTP RPC and WS ([6362a73](https://github.com/fuzdev/fuz_app/commit/6362a73))
- feat: rename audit log SSE route `/audit-log/stream` → `/audit/stream` ([efe64e1](https://github.com/fuzdev/fuz_app/commit/efe64e1))

### Patch Changes

- fix: handle unions in `generate_valid_value` ([b0e0436](https://github.com/fuzdev/fuz_app/commit/b0e0436))

## 0.52.0

### Minor Changes

- feat: add `error_reasons` to action specs ([d7e5b1f](https://github.com/fuzdev/fuz_app/commit/d7e5b1f))

### Patch Changes

- feat: document `AUDIT_METADATA_SCHEMAS` fields with `.meta({description})` ([d7e5b1f](https://github.com/fuzdev/fuz_app/commit/d7e5b1f))

## 0.51.0

### Minor Changes

- feat: add `imports` to `generate_actions_api_method_signature` ([8209cdb](https://github.com/fuzdev/fuz_app/commit/8209cdb))

## 0.50.0

### Minor Changes

- feat: add `actions/protocol.ts` with action and spec bundles ([07105ae](https://github.com/fuzdev/fuz_app/commit/07105ae))
- feat: rename codegen composable-action exports to protocol-action ([652c986](https://github.com/fuzdev/fuz_app/commit/652c986))

## 0.49.0

### Minor Changes

- feat: improve action handler design ([9038150](https://github.com/fuzdev/fuz_app/commit/9038150))
- feat: improve action codegen symmetry ([2abf8e9](https://github.com/fuzdev/fuz_app/commit/2abf8e9))

## 0.48.0

### Minor Changes

- feat: add qualify option to action gen helpers ([8934f0e](https://github.com/fuzdev/fuz_app/commit/8934f0e))

## 0.47.0

### Minor Changes

- feat: improve action gen helpers ([f23fb72](https://github.com/fuzdev/fuz_app/commit/f23fb72))

## 0.46.0

### Minor Changes

- fix: action event error handling ([ac8086d](https://github.com/fuzdev/fuz_app/commit/ac8086d))

### Patch Changes

- fix: require input arg for `admin_account_list` ([ac8086d](https://github.com/fuzdev/fuz_app/commit/ac8086d))
- fix: generic args for `ThrowingApi` ([ac8086d](https://github.com/fuzdev/fuz_app/commit/ac8086d))

## 0.45.0

### Minor Changes

- feat: make action clients generic ([aeb5c42](https://github.com/fuzdev/fuz_app/commit/aeb5c42))
- feat: reshape the typed RPC client surface ([8d7568f](https://github.com/fuzdev/fuz_app/commit/8d7568f))

## 0.44.0

### Minor Changes

- feat: add `create_throwing_api` and `ThrowingApi<TApi>` ([f26220c](https://github.com/fuzdev/fuz_app/commit/f26220c))
- feat: add `create_frontend_rpc_client` and `all_standard_action_specs` ([b206bf4](https://github.com/fuzdev/fuz_app/commit/b206bf4))
- feat: unify self-service role toggle as `self_service_role_set({role, enabled})` ([c9a1369](https://github.com/fuzdev/fuz_app/commit/c9a1369))

## 0.43.0

### Minor Changes

- parameterless RPC action specs use `z.void()` instead of `z.null()` ([4a5baf8](https://github.com/fuzdev/fuz_app/commit/4a5baf8))

## 0.42.0

### Minor Changes

- feat: identity-tracked migration runner + `baseline()` primitive ([c32be8c](https://github.com/fuzdev/fuz_app/commit/c32be8c))

## 0.41.1

### Patch Changes

- unfreeze JSON-RPC error code/status maps so consumers can extend by mutation ([07c5c21](https://github.com/fuzdev/fuz_app/commit/07c5c21))

## 0.41.0

### Minor Changes

- keep `*_action_specs.ts` modules client-safe ([1ef5bd7](https://github.com/fuzdev/fuz_app/commit/1ef5bd7))
- upgrade fuz_util and delete `uuid.ts` ([707d4ba](https://github.com/fuzdev/fuz_app/commit/707d4ba))
- feat: add `query_permit_revoke_for_scope` and `permit_offer_supersede` `'scope_destroyed'` reason ([1447fed](https://github.com/fuzdev/fuz_app/commit/1447fed))
- feat: thread `audit_log_config` through `create_test_app_server` and `create_test_app` ([fd93584](https://github.com/fuzdev/fuz_app/commit/fd93584))

## 0.40.0

### Minor Changes

- bundle `audit_log_fire_and_forget` args into a deps object ([3ced031](https://github.com/fuzdev/fuz_app/commit/3ced031))
- feat: self-service role toggle and `authorize_admin_or_holder` ([2a372d9](https://github.com/fuzdev/fuz_app/commit/2a372d9))
- widen `AuditLogEvent.event_type` to `AuditEventTypeName` ([8a5f303](https://github.com/fuzdev/fuz_app/commit/8a5f303))

## 0.39.0

### Minor Changes

- feat: add opt-in extensibility hooks (migration namespaces, scope formatting, audit event types) ([61b5d9c](https://github.com/fuzdev/fuz_app/commit/61b5d9c))

## 0.38.1

### Patch Changes

- feat: export `AuditEventHandler` type alias from `actions/transports_ws_auth_guard.ts` ([c3117f5](https://github.com/fuzdev/fuz_app/commit/c3117f5))

## 0.38.0

### Minor Changes

- feat: auth, actions, and testing improvements — audit metadata validation, `query_session_revoke_by_hash_unscoped` rename, `create_ws_logout_closer`, top-level `rpc_endpoints` on `create_test_app` ([c54bce5](https://github.com/fuzdev/fuz_app/commit/c54bce5))

## 0.37.0

### Minor Changes

- tighten `ErrorSchemaTightness` defaults ([b1c2ab0](https://github.com/fuzdev/fuz_app/commit/b1c2ab0))
- tighten every fuz_app-shipped route's generic error schemas in place ([b1c2ab0](https://github.com/fuzdev/fuz_app/commit/b1c2ab0))

## 0.36.0

### Minor Changes

- fix: `ActionsApi` notification typing — accept mixed shapes in `create_throwing_rpc_call` ([0cfbb0c](https://github.com/fuzdev/fuz_app/commit/0cfbb0c))

## 0.35.0

### Minor Changes

- fix: four upstream paper-cuts surfaced by v0.34 admin-RPC consumer migration ([6edb3ec](https://github.com/fuzdev/fuz_app/commit/6edb3ec))

## 0.34.0

### Minor Changes

- fix: three bugs blocking consumer migration to v0.33 admin RPC surface — null `params` coerces to `{}`, `generate_valid_value` hex patterns, drop redundant admin response-schema test ([5a414f6](https://github.com/fuzdev/fuz_app/commit/5a414f6))

### Patch Changes

- refactor(testing): migrate standard integration suites onto `rpc_call_for_spec` ([649c08b](https://github.com/fuzdev/fuz_app/commit/649c08b))

## 0.33.0

### Minor Changes

- feat: widen `rpc_endpoints` on every DB-backed test helper to accept `(ctx) => Array<RpcEndpointSpec>` ([47ac7c9](https://github.com/fuzdev/fuz_app/commit/47ac7c9))

## 0.32.0

### Minor Changes

- feat: `rpc_endpoints` is now the single source of truth for RPC surface + dispatch ([16dcb55](https://github.com/fuzdev/fuz_app/commit/16dcb55))

## 0.31.0

### Minor Changes

- feat: admin grant_permit routes emit offers instead of direct grants ([93b770e](https://github.com/fuzdev/fuz_app/commit/93b770e))
- feat: admin offer retract via RPC, grantor display, self-target audit symmetry ([44751a9](https://github.com/fuzdev/fuz_app/commit/44751a9))
- feat: use `Uuid` over string ([d90b35e](https://github.com/fuzdev/fuz_app/commit/d90b35e))
- feat: `permit_offer` RPC actions ([752a6a6](https://github.com/fuzdev/fuz_app/commit/752a6a6))
- feat: permit offer UI components, `PermitOffersState`, and `permit_offer_history` RPC action ([ed7d584](https://github.com/fuzdev/fuz_app/commit/ed7d584))
- feat: `permit_offer` + `permit_revoke` WS notifications; shared `emit_after_commit` helper ([84528f4](https://github.com/fuzdev/fuz_app/commit/84528f4))
- feat: add `permit_offer` table, scoped permits, and `query_accept_offer` ([f6ead8e](https://github.com/fuzdev/fuz_app/commit/f6ead8e))
- feat: migrate admin permit grant/revoke to RPC; add `permit_revoke` action, `run_auth_cleanup`, `rpc_call` test helper ([2d45744](https://github.com/fuzdev/fuz_app/commit/2d45744))
- feat: migrate more to actions and rpc ([#2](https://github.com/fuzdev/fuz_app/pull/2))

## 0.30.0

### Minor Changes

- feat: add `BackendWebsocketTransport.send_to_account` ([a96db5a](https://github.com/fuzdev/fuz_app/commit/a96db5a))

## 0.29.0

### Minor Changes

- fix(actions): tighten `FrontendWebsocketClient.request()` error contract to `ThrownJsonrpcError` with specific codes ([d0912df](https://github.com/fuzdev/fuz_app/commit/d0912df))
- feat(actions): add `queue` option to `TransportSendOptions`, `ActionPeerSendOptions`, `RpcClientCallOptions` ([8134ac9](https://github.com/fuzdev/fuz_app/commit/8134ac9))

## 0.28.0

### Minor Changes

- feat(actions): add `register_ws_endpoint`; add `set_heartbeat`, `cancel_reconnect`, `socket_status_to_async_status` on `FrontendWebsocketClient` ([512c65b](https://github.com/fuzdev/fuz_app/commit/512c65b))

## 0.27.0

### Minor Changes

- feat(runtime): extend `CommandDeps.run_command` options; add `readdir` + `read_text_from_offset` to `FsReadDeps` ([346ec28](https://github.com/fuzdev/fuz_app/commit/346ec28))

## 0.26.0

### Minor Changes

- feat: add `seed_dev_account` helper for dev test account seeding ([5627350](https://github.com/fuzdev/fuz_app/commit/5627350))

### Patch Changes

- chore: quiet ws open/close logs and demote thrown jsonrpc handler errors to debug ([0673b88](https://github.com/fuzdev/fuz_app/commit/0673b88))

## 0.25.0

### Minor Changes

- fix: wrap each namespace's pending migrations in a single transaction ([d055e3b](https://github.com/fuzdev/fuz_app/commit/d055e3b))
- feat: add `BackendWebsocketTransport.get_connection_count()` ([fcab209](https://github.com/fuzdev/fuz_app/commit/fcab209))
- feat: typed RPC methods accept per-call `{signal, transport_name}`; `FrontendWebsocketTransport` consolidates on `FrontendWebsocketClient` ([d055e3b](https://github.com/fuzdev/fuz_app/commit/d055e3b))
- feat: add cancel action and connection_id context field ([6cdc886](https://github.com/fuzdev/fuz_app/commit/6cdc886))

## 0.24.0

### Minor Changes

- feat: shared WS baseline — composable `Action`, `heartbeat_action`, client `request()` + queue + heartbeat, server receive-silence timer ([4ec38a2](https://github.com/fuzdev/fuz_app/commit/4ec38a2))

## 0.23.0

### Minor Changes

- feat(testing/ws_round_trip): add `MockWsClient.request`, async `connect()`, `*Frame` wire types, notification/response predicates, `build_broadcast_api` ([97c6d45](https://github.com/fuzdev/fuz_app/commit/97c6d45))

## 0.22.0

### Minor Changes

- feat: add websocket hooks ([f860601](https://github.com/fuzdev/fuz_app/commit/f860601))

## 0.21.0

### Minor Changes

- feat: add `testing/ws_round_trip.ts` ([8da1f6f](https://github.com/fuzdev/fuz_app/commit/8da1f6f))

## 0.20.0

### Minor Changes

- feat(actions): add `FrontendWebsocketClient.last_send_error` ([2f53049](https://github.com/fuzdev/fuz_app/commit/2f53049))

## 0.19.0

### Minor Changes

- feat(actions): add `FrontendWebsocketClient.set_reconnect()` ([df6e7e4](https://github.com/fuzdev/fuz_app/commit/df6e7e4))
- feat: improve env helpers ([9fc9f58](https://github.com/fuzdev/fuz_app/commit/9fc9f58))

## 0.18.0

### Minor Changes

- accept `{role}` per-action auth on `register_action_ws` ([206aa44](https://github.com/fuzdev/fuz_app/commit/206aa44))

## 0.17.1

### Patch Changes

- add `FrontendWebsocketClient`; add `transport_for_method` to `create_rpc_client` ([005405c](https://github.com/fuzdev/fuz_app/commit/005405c))

## 0.17.0

### Minor Changes

- add `create_broadcast_api` for backend-initiated JSON-RPC notifications; add `BackendWebsocketTransport.broadcast_filtered` ([9ed8a15](https://github.com/fuzdev/fuz_app/commit/9ed8a15))

## 0.16.0

### Minor Changes

- add `register_action_ws` — shared WebSocket JSON-RPC dispatch with per-action auth ([aa1a4f3](https://github.com/fuzdev/fuz_app/commit/aa1a4f3))

### Patch Changes

- allow `null` `required_role` in `create_sse_auth_guard` ([8a8830f](https://github.com/fuzdev/fuz_app/commit/8a8830f))

## 0.15.0

### Minor Changes

- feat(actions): per-token WS socket tracking + `create_ws_auth_guard` ([f4a481e](https://github.com/fuzdev/fuz_app/commit/f4a481e))

## 0.14.0

### Minor Changes

- feat: add request-scoped streaming primitives — `ActionContext.notify`, `ActionContext.signal`, `ActionSpec.streams` ([b6176e2](https://github.com/fuzdev/fuz_app/commit/b6176e2))

## 0.13.1

### Patch Changes

- fix: admin permit revoke 403 error schema includes `insufficient_permissions` alongside `role_not_web_grantable` ([c4f5624](https://github.com/fuzdev/fuz_app/commit/c4f5624))

## 0.13.0

### Minor Changes

- feat(testing): track error codes in `ErrorCoverageCollector` ([07f6036](https://github.com/fuzdev/fuz_app/commit/07f6036))
- feat: admin revoke enforces `web_grantable`; grant/revoke emit failure audit events; per-account login rate-limit keyed by `account.id`; SSE session_revoke closes only the revoked session ([28fba04](https://github.com/fuzdev/fuz_app/commit/28fba04))
- refactor(testing): split `describe_round_trip_validation` into per-route `test.each` cases ([d0d7eeb](https://github.com/fuzdev/fuz_app/commit/d0d7eeb))
- feat(testing): add `describe_sse_route_tests` harness ([c1fa5a6](https://github.com/fuzdev/fuz_app/commit/c1fa5a6))

## 0.12.0

### Minor Changes

- remove deprecated `SseEventSpec` for `EventSpec` ([1e6bb77](https://github.com/fuzdev/fuz_app/commit/1e6bb77))

### Patch Changes

- fix: action event double parse ([06ea6c7](https://github.com/fuzdev/fuz_app/commit/06ea6c7))

## 0.11.0

### Minor Changes

- feat: extract SAES runtime from zzz to fuz_app ([8690310](https://github.com/fuzdev/fuz_app/commit/8690310))

## 0.10.1

### Patch Changes

- fix: parse jsonrpc request ids as numbers ([5b16a54](https://github.com/fuzdev/fuz_app/commit/5b16a54))
- feat: loosen jsonrpc `_meta` ([82f2d23](https://github.com/fuzdev/fuz_app/commit/82f2d23))

## 0.10.0

### Minor Changes

- feat: improve jsonrpc ([6df2171](https://github.com/fuzdev/fuz_app/commit/6df2171))

## 0.9.0

### Minor Changes

- chore: improve styling patterns ([b28624c](https://github.com/fuzdev/fuz_app/commit/b28624c))
- chore: remove `environment` from `ActionEvent` ([09b3030](https://github.com/fuzdev/fuz_app/commit/09b3030))

## 0.8.0

### Minor Changes

- feat: add `request_id` to `ActionContext` ([866cac0](https://github.com/fuzdev/fuz_app/commit/866cac0))
- feat: daemon token auth in test infrastructure ([e6cc8ff](https://github.com/fuzdev/fuz_app/commit/e6cc8ff))

### Patch Changes

- fix: keeper RPC actions require `daemon_token` credential type ([e6cc8ff](https://github.com/fuzdev/fuz_app/commit/e6cc8ff))
- fix: change account form redirects to root ([b4f881d](https://github.com/fuzdev/fuz_app/commit/b4f881d))
- fix: change bearer auth middleware to soft-fail for invalid/expired/empty tokens ([6250ec5](https://github.com/fuzdev/fuz_app/commit/6250ec5))
- fix: duck type `ThrownJsonrpcError` detection ([7720408](https://github.com/fuzdev/fuz_app/commit/7720408))

## 0.7.1

### Patch Changes

- fix: improve schema handling ([06c8f21](https://github.com/fuzdev/fuz_app/commit/06c8f21))

## 0.7.0

### Minor Changes

- feat: add rpc testing helpers ([79854d9](https://github.com/fuzdev/fuz_app/commit/79854d9))

## 0.6.0

### Minor Changes

- feat: add jsonrpc and action rpc ([f055dd8](https://github.com/fuzdev/fuz_app/commit/f055dd8))
- feat: add basic rpc support ([ed3110c](https://github.com/fuzdev/fuz_app/commit/ed3110c))

### Patch Changes

- fix: handle `create_input_validation` for GET routes ([0b06d02](https://github.com/fuzdev/fuz_app/commit/0b06d02))

## 0.5.0

### Minor Changes

- change `ActionSideEffects` to be a boolean and non-nullable ([89be15f](https://github.com/fuzdev/fuz_app/commit/89be15f))

### Patch Changes

- fix: make some schemas more strict ([241e1f1](https://github.com/fuzdev/fuz_app/commit/241e1f1))

## 0.4.0

### Minor Changes

- use `$state.raw` over `$state` ([723440a](https://github.com/fuzdev/fuz_app/commit/723440a))

## 0.3.3

### Patch Changes

- add `fetch` to `RuntimeDeps` ([7d47622](https://github.com/fuzdev/fuz_app/commit/7d47622))
- add `check_daemon_health` ([7d47622](https://github.com/fuzdev/fuz_app/commit/7d47622))

## 0.3.2

### Patch Changes

- fix: add `is_spa_route` filter for static middleware with default ([e8a35f3](https://github.com/fuzdev/fuz_app/commit/e8a35f3))

## 0.3.1

### Patch Changes

- fix: don't add trailing slashes in `prefix_route_specs` ([97c215f](https://github.com/fuzdev/fuz_app/commit/97c215f))

## 0.3.0

### Minor Changes

- feat: rework the fs API ([d1104df](https://github.com/fuzdev/fuz_app/commit/d1104df))

### Patch Changes

- chore: add max upload size limit ([d1104df](https://github.com/fuzdev/fuz_app/commit/d1104df))
- tighten `validate_keyring` fallback ([a50a043](https://github.com/fuzdev/fuz_app/commit/a50a043))

## 0.2.1

### Patch Changes

- fix: remove useless legends from `SignupForm` and `BootstrapForm` ([0b1c7d6](https://github.com/fuzdev/fuz_app/commit/0b1c7d6))

## 0.2.0

### Minor Changes

- feat: replace `enter_advance` with `FormState` ([f8b46b7](https://github.com/fuzdev/fuz_app/commit/f8b46b7))

## 0.1.1

### Patch Changes

- chore: tweak forms and upgrade dev deps ([09bbebe](https://github.com/fuzdev/fuz_app/commit/09bbebe))

## 0.1.0

### Minor Changes

- fullstack app library ([0b58c18](https://github.com/fuzdev/fuz_app/commit/0b58c18))
