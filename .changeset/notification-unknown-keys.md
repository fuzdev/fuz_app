---
'@fuzdev/fuz_app': patch
---

fix: a received `remote_notification` drops keys its spec doesn't declare

- `actions/action_event.ts`: `parse` reads a pushed notification's params with `safe_parse_dropping_unknown_keys`, as it reads a response's `result`, so a server that adds a key to a notification no longer breaks an older tab's `receive` handler; a missing or mistyped key still fails it, and every other input stays strict
