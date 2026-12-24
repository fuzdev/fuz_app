---
'@fuzdev/fuz_app': minor
---

break: a `route_fail` whose definition derives `Content-Length` or a header of `ROUTE_RAW_REFUSED_HEADERS`, such as `Set-Cookie`, answers 500; to migrate, drop that header from the definition's `headers`
