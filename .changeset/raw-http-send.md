---
'@fuzdev/fuz_app': minor
---

feat: add `raw_http_send(base_url, request_bytes, options?)` to `testing/transports/raw_http.ts`: send raw bytes, get the one whole response parsed, or an error saying what came instead

- **breaking:** `raw_http_exchange` loses `until`: it always reads to the close, and `raw_http_send` replaces `until: 'response'`
- a response with no `Content-Length` or chunked framing is read to the connection's close, not to its head
- a malformed chunk size no longer hangs `raw_http_parse_response`
- `raw_http_parse_response` reads a `1xx`, `204` or `304` as bodiless whatever its framing headers say
