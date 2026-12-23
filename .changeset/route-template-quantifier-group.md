---
'@fuzdev/fuz_app': patch
---

fix: read a route param pattern with a `{n}` quantifier before a `/`, such as `:x{[0-9]{2}/b}`, as one segment in `split_route_template` and `compile_route_path`, as Hono does
