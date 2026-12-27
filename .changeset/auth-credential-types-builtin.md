---
'@fuzdev/fuz_app': minor
---

break: `RouteAuth.credential_types` takes only the builtin names and registration throws on any other, and `require_credential_types` takes only those names; type a list declared apart from the spec or the call as `ReadonlyArray<BuiltinCredentialType>`
