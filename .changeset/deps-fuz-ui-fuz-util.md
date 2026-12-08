---
'@fuzdev/fuz_app': minor
---

deps: upgrade fuz_ui to 0.236.0, fuz_util to 0.85.0, and svelte-docinfo to 0.20.0

- break: the `@fuzdev/fuz_ui` peer is `>=0.236.0` (was `>=0.231.0`), the version with `fuz_ui_texts.ts`, which the `ui/` components now import; an app moving up takes fuz_ui's breaks since 0.231, among them its labels renamed texts (`fuz_ui_labels_context` → `fuz_ui_texts_context`) and `Svg`'s `currentColor` fill
- break: under fuz_util 0.85.0 a spawned TS test binary's `Logger`s no longer read `PUBLIC_LOG_LEVEL` themselves, so `TS_BACKEND_LOG_LEVEL` reaches them only through the binary's root: call fuz_util's `configure_log_from_env(process.env, terminals)` first in each spawn entry (the binary a cross-backend config's `start_command` runs, one per runtime), or it logs at fuz_util's unconfigured default, `debug` in dev
- `ConfirmButton`'s default remove icon draws in the button's `color` (fuz_ui's `Svg` now fills with `currentColor`), the same color its `--text_color` gave it
