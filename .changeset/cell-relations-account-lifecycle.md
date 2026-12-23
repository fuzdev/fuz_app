---
'@fuzdev/fuz_app': patch
---

fix: `describe_cell_relations_cross_tests` skips its case that deletes accounts on a backend whose `capabilities.account_lifecycle` is `false`, where it ran and failed
