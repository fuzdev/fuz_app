---
'@fuzdev/fuz_app': minor
---

break: `RuntimeDeps` loses `fetch`, `env_all`, `args`, `cwd`, `read_text_from_offset` and `read_file_stream`, `FetchDeps` and `ReadTextFromOffsetResult` are gone, and `create_node_runtime` and `create_mock_runtime` take no argument. To migrate, drop the argument, and pass `fetch`, `process.argv` or `process.cwd()` to what needs it from your composition root
