---
'@fuzdev/fuz_app': minor
---

break: bound inbound JSON by a token pre-scan and in-flight byte budgets, as the Rust spine does

- break: a JSON message past `MAX_JSON_TOKENS` (16,384 `{`, `[`, strings, numbers and literals) is refused before it is parsed, with the answer an unparseable one gets: `parse_error` on `POST /rpc` and a WebSocket frame, `invalid_params` on `GET /rpc` `?params=`, `invalid_json_body` on a REST body
- break: each message is charged its bytes plus `JSON_TOKEN_HEAP_BYTES` (256) per token against one per-server budget of `INBOUND_BYTES_BUDGET_PER_PROCESS` (128 MiB), shared by the WebSocket endpoints, `/rpc` and REST bodies, and held until the response; past it `/rpc` answers 503 `service_unavailable` `server busy` (id null on `POST`), a REST body 503 `{"error":"service_unavailable"}`, and a WebSocket request `queue_overflow` `too many request bytes in flight on this server`
- break: a WebSocket holds at most `max(INBOUND_BYTES_BUDGET_PER_CONNECTION_MIN, one message's worst charge)` (16 MiB at the default cap) in flight; past it a request is answered `queue_overflow` `too many request bytes in flight on this connection` and the socket stays open
- break: `create_app_server` throws on a `max_body_size`, and `register_action_ws` on a `max_message_bytes`, whose one message could be charged past the process budget
- break: `apply_route_specs`'s options and their `inbound_budget`, and `register_action_ws`'s `inbound_budget`, are required — one `InboundBytesBudget` per server, so a hand mount can't multiply the process cap. To migrate: pass the server's budget (`AppServerContext.inbound_budget`), or in a test `new InboundBytesBudget()`
- break: `AppServerContext` has a required `inbound_budget`, and `WsSocketEndpoint` required `inbound_budget` and `inbound_bytes_per_connection`. To migrate: add them where you build one
- break: `JsonBodyResult`'s refusal carries `refusal: 'invalid_json' | 'server_busy'`; `JsonBodyRequest` reads `arrayBuffer` in place of `text` (a body is charged its raw bytes); and `read_json_body` throws on a request `apply_route_specs` didn't bind (`bind_inbound_json_budget`). To migrate: read bodies through the route pipeline (`RouteContext.read_json_body`)
- break: a body with two leading BOMs is `invalid_json_body` on Node, as on Rust (one BOM is dropped, as the Fetch spec decodes; Node's `text()` dropped both)
- break: on an actor route, a body the budget can't hold answers the 503 in the authorization phase, not `actor_required`
- feat: `http/inbound_budget.ts` (`InboundBytesBudget`, `inbound_charge`, `inbound_charge_max`, `inbound_bytes_budget_per_connection`, `assert_inbound_cap_fits_process_budget`, the constants), `count_json_tokens`, `json_text_charge`, `admit_request_json_text`, `INBOUND_BUDGET_EXHAUSTED_MESSAGE`, `WS_INBOUND_CONNECTION_BYTES_OVERFLOW_MESSAGE`, `WS_INBOUND_PROCESS_BYTES_OVERFLOW_MESSAGE`
- test: `SERDE_REFUSED_PARAMS_JSON` gains a past-the-token-cap entry (left out of the `GET` envelope cases, whose URL a server's header limit would refuse first), and `describe_ws_inbound_dispatch_cross_tests` a per-socket byte-budget case (`max_message_bytes` option)
