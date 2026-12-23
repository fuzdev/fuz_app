---
'@fuzdev/fuz_app': patch
---

fix: list the actors `create_test_extra_actor` seeds in insert order on PGlite, whose clock can repeat a value, and name an absent table in `assert_columns_match_live` when it is called like an `Object.prototype` member
