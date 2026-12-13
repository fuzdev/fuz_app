---
'@fuzdev/fuz_app': patch
---

test: one `Set-Cookie` reader for the testing helpers, read as RFC 6265 §5.2 has a user agent read it

- `testing/set_cookie.ts`: `parse_set_cookie_line`, `set_cookie_attribute`, and `set_cookie_max_age` (the last valid `Max-Age`). The fetch transport's jar, `find_session_cookie_mints`, the cookie-attribute suite, and the request-target conformance's session-clear check read through it, so a line with two `Max-Age`s, a spaced `Max-Age = 5`, or a non-integer `Max-Age=1e3` is read as RFC 6265 applies it: the jar keeps `Max-Age=0; Max-Age=60`, the refusal floor counts `name=; Max-Age=0; Max-Age=5` as a mint and no longer counts `name=; Max-Age=5; Max-Age=0`, the login cookie's `Max-Age` must be digits, and a session clear is one whose last valid `Max-Age` is 0
