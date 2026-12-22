---
'@fuzdev/fuz_app': patch
---

fix: `GET /ready` checks the schema at most about once a second, however many anonymous requests it gets

- requests during a check share it, and its answer is served for `READY_ANSWER_TTL_MS` after
