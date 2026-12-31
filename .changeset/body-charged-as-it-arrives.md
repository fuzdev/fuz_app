---
'@fuzdev/fuz_app': minor
---

break: a request body is charged to the server's in-flight budget as it arrives, where it was charged once read, so a request is charged what it has sent. `read_json_body` reads the request's own stream, so a middleware's later `c.req.text()` or `c.req.json()` throws on a body that declared its length; `InboundBytesCharge` gains a required `try_grow`; and a `Transfer-Encoding` body is charged while the body limit buffers it, on any path, until the response. With the budget spent, a body past the JSON token cap answers 503 where it answered 400, and a `Transfer-Encoding` body past `max_body_size` gets its route's own answer where it got 413, which on a JSON route is 503. `buffer_inbound_body` is new in `http/json_text.ts`
