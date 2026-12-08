---
'@fuzdev/fuz_app': minor
---

fix: the frontend RPC client logs a server's refusal as data, not as an error

- `actions/action_dispatcher.ts`: a request or notification whose error is a refusal (`unauthenticated`, `forbidden`, `not_found`, `conflict`, `validation_error`, `rate_limited`, `queue_overflow`, `request_cancelled`, or a consumer code registered with a 4xx status) logs `[peer] send … failed:` at `debug`, since the caller handles it from the result; a protocol fault (`parse_error`, `invalid_request`, `method_not_found`, `invalid_params`: twin drift, version skew) or a 5xx-class failure (a network failure, `internal_error`, `service_unavailable`, `timeout`) still logs at `error`
- `actions/transports_ws.ts`: `FrontendWebsocketTransportOptions.log` (an `ActionLog`, `console_action_log` when unset, `null` to silence), which `create_frontend_rpc_client` passes its `log` to; the connection's `error` events (one per failed reconnect) go to `debug` rather than `console.error`, and an inbound frame it can't handle to `error`
- `actions/rpc_client.ts`: a failed notification send no longer also logs `notification send failed:` at `error`; the dispatcher's `[peer] send notification failed:`, at its level, is the one line
- `resolve_action_log` also takes a transport's options (anything with an optional `log`)
- breaking: under fuz_app's logged-error gate, a test that `expect_logged_error`s `[peer] send request failed:` for a refusal now fails, as nothing is logged at `error` for it, and so does one expecting `notification send failed:`; drop the expectation (one for a protocol fault or a 5xx-class failure stays), and a log wrapper that filtered those refusals out of `error` can go
