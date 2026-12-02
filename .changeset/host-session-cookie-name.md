---
'@fuzdev/fuz_app': minor
---

break: the session cookie name must start with `__Host-`, and the default is `__Host-fuz_session`

- break: `create_app_server` throws on a `session_cookie_name` that does not start with `__Host-` (`HOST_COOKIE_PREFIX`): `session cookie name "<name>" must start with "__Host-": the session cookie is host-only (Secure, Path=/, no Domain)`. A browser stores a `__Host-` cookie only from a secure origin, with `Secure`, `Path=/` and no `Domain`, so no other host, a sibling subdomain included, can set or shadow it. The fixed attributes already qualify. To migrate: prefix your name (`my_session` → `__Host-my_session`), here and in the Rust server's constant. Users log in once more, and the old cookie is ignored until it expires
- break: `SESSION_COOKIE_NAME` is `__Host-fuz_session` (was `fuz_session`), and so is the `cookie_name` default of the cross-backend configs in `testing/cross_backend/default_backend_configs.ts`
- break: test helpers that assemble a server throw the same way, e.g. `create_test_app` given a `session_cookie_name` without the prefix
- feat: export `HOST_COOKIE_PREFIX` from `auth/session_cookie.ts`
