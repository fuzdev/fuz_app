---
'@fuzdev/fuz_app': patch
---

fix: refuse a header value or `set_cookie` line holding a control character other than a tab before the route commits, since Node throws on writing one, in `route_ok`, `route_raw`, a definition's derived headers and `RouteSpec.response_headers`, and strip the whitespace around a header value, a line break included, as a `Headers` does
