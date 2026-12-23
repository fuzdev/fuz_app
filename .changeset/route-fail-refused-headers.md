---
'@fuzdev/fuz_app': patch
---

fix: refuse a `route_fail` whose definition derives `Content-Length` or a header of `ROUTE_RAW_REFUSED_HEADERS`, such as `Set-Cookie`, with a 500
