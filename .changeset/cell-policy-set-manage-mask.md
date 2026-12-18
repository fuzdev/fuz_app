---
'@fuzdev/fuz_app': minor
---

break: `cell_policy_set` answers the manage mask, as the other manage verbs do

- a caller who doesn't manage the root, a viewer or an editor-grant holder included, gets the 404 `cell_not_found` mask where a viewer got 403 `cell_policy_manage_only`
- `ERROR_CELL_POLICY_MANAGE_ONLY` (`cell_policy_manage_only`) is removed from `auth/cell_action_specs.ts`; a client matching on the reason matches `cell_not_found`
