---
'@fuzdev/fuz_app': patch
---

fix: `ActionDispatcher.receive` answers a bare string or number with `id: null`, where it echoed the value as the id
