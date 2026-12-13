---
'@fuzdev/fuz_app': patch
---

fix: `apply_route_specs` refuses a non-`GET` route with identity-optional auth (`account: 'optional', actor: 'optional'`), which let an anonymous caller reach the write; require the account, or resolve no actor (`actor: 'none'`) for a deliberate anonymous write
