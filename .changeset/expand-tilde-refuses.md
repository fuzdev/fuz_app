---
'@fuzdev/fuz_app': minor
---

break: a `FUZ_BOOTSTRAP_TOKEN_PATH` that starts with `~` is refused when `HOME` is unset, empty, or relative, where the server booted with the literal path: `validate_server_env` answers `ok: false` with `field: 'FUZ_BOOTSTRAP_TOKEN_PATH'`, and `expand_tilde` returns `{ok: true, value}` or `{ok: false, message}` in place of a string. To migrate, set `HOME` or write the path out in full, handle the new `field`, and read `value` from `expand_tilde`
