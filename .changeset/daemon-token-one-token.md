---
'@fuzdev/fuz_app': minor
---

break: `DaemonTokenState` loses `previous_token` and `rotated_at` — one daemon token per process, no rotation window, and `validate_daemon_token` accepts `current_token` alone; drop both fields from any `DaemonTokenState` literal
