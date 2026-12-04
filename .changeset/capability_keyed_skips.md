---
'@fuzdev/fuz_app': minor
---

feat: capability-keyed skip declarations — a backend declares each capability flag it lacks once, not every case the flag skips

- `requires(capabilities, flags, residue?)` returns a `CapabilityGate` (`{ok, missing}`), and `test_if` takes one beside a boolean: a gate's skip is tagged with the flags the backend lacks (`TaskMeta.fuz_gated_skip: {missing}`); a boolean, or a gate whose flags hold but whose residue fails, registers a skip with none missing, held by its path as before. Every shipped cross suite gates through it
- new `GatingCapability` (every boolean `BackendCapabilities` flag but the answer-picking `AnswerCapability`s, `ws_refusal_body` and `runtime_resolves_dot_segments`), `ExpectedCapabilitySkips`, `read_gated_skip`, `assert_declared_capability_skips`
- `check_declared_skips(expected_skips, {expected_capability_skips, capabilities}?)`: a skip lacking flags passes only when every one is declared; a declared flag no skip in the run lacks fails as stale; a declared flag the config holds `true` throws at collection; a path in `expected_skips` naming a capability skip fails
- breaking: `describe_spine_cross_suites` takes a required `expected_capability_skips` (`{}` for none), and `expected_skips` keeps only the skips no flag explains (option-derived predicates, residues, backdoor suite skips, the rate census). `register_spine_suites` takes the two optional, together
- breaking: `describe_session_cap_cross_tests` takes a required `capabilities` (`ws`, `ws_account_actions`) in place of its `ws_account_actions` option; its socket cases and `describe_testing_backdoor_cross_tests`' session-socket cases gate on `ws` by flag, a dropped `ws` target held by path
- `assert_declared_capability_skips` refuses an `AnswerCapability` key (`ANSWER_CAPABILITIES`): it picks an answer and skips nothing
- breaking: `find_declared_skip_problems(declared, tests)` takes `{expected_skips, expected_capability_skips}`; `CollectedTest.gated_skip` is a `GatedSkip | null`; `test_skip_gated` takes the missing flags as a third argument; `AccountRevocation.gate` is `needs` (the flags a row needs), and `create_account_revocations` no longer takes `capabilities`; `TransportCompositionCase.gate` is a `GatingCapability`

To migrate: delete every capability `declare_skips` group from `expected_skips`, and add one `expected_capability_skips` line per flag your backend lacks, reusing the existing reason constants — a constant naming several flags goes on each of them (`expected_capability_skips: {cell_crud: NO_CELLS, cell_relations: NO_CELLS, rooms: NO_ROOMS}`); the closing check names any capability path left behind and any flag declared in excess. Your own `test_if(capabilities.X, …)` calls keep working, held by path; move them to `requires(capabilities, ['X'])` to declare them by flag.
