---
'@fuzdev/fuz_app': patch
---

fix: `create_describe_db` gives a suite's database a minute to be created and to be closed, where vitest's 10 seconds failed a suite on a loaded machine
