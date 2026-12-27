---
'@fuzdev/fuz_app': minor
---

break: `create_cell_grant_actions` takes `roles` in a second `options` argument, not in its deps. To migrate, call `create_cell_grant_actions(deps, { roles })`; a mount through `create_all_cell_actions` changes nothing
