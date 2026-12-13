---
'@fuzdev/fuz_app': patch
---

fix: `compile_action_registry` refuses an action spec pairing identity-optional auth (`account: 'optional', actor: 'optional'`) with `side_effects: true`, which let an anonymous caller reach the write; require the account, or resolve no actor (`actor: 'none'`) for a deliberate anonymous write
