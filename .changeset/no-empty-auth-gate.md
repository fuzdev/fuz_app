---
'@fuzdev/fuz_app': minor
---

break: a route or action spec whose `auth.roles` or `auth.credential_types` is an empty list is refused at registration; it used to check nothing while reading as a gate. Omit the field for an ungated spec
