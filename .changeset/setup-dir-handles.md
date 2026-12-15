---
'@fuzdev/fuz_app': minor
---

break: the dev setup helpers and `update_env_variable` take directory handles in place of a `RuntimeDeps`, so each reaches only the directories its task opened, and a gro task can hand them gro's own

- breaking: `read_env_var` is `read_env_vars(dir, env_path, names)`, which reads the file once and returns only the names asked for that the file assigns
- breaking: `setup_env_file` and `update_env_variable` take a directory handle first, like gro's `fs.project`, and their paths are relative to it. An env file that's a symlink out of that directory is refused
- breaking: `setup_bootstrap_token` and `reset_bootstrap_token` take the state directory as a `DirPath`, like gro's `fs_paths.open_path` returns, in place of `(deps, app_name, {state_dir})`. They no longer read `HOME`, so a task names `~/.{app_name}` itself
- breaking: `reset_database` takes the required `remove_pglite_data_dir` in its deps (`ResetDatabaseDeps`), a function the root writes over a guarded remover like gro's `fs_paths.remove_path`, or `null` for an app with no PGlite directory, in place of the `pglite_data_dir` option
- breaking: `SetupEnvResult.path` is relative to the handle, `update_env_variable` requires `remove`, and there is no longer a skip for an unset `HOME` returning an empty `token_path`
- add `DirRead`, `DirWrite`, `DirRemove`, `DirPath`, and `write_dir_file_atomic` in `runtime/dir.ts`, and the in-memory `create_mock_dir` in `runtime/mock_dir.ts`
