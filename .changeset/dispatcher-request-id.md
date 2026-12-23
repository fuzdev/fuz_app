---
'@fuzdev/fuz_app': patch
---

fix: `ActionDispatcher.receive` answers `invalid_request` to a request whose `id` is not a string or number, such as `null`, instead of dispatching it
