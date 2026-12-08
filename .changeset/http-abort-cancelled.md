---
'@fuzdev/fuz_app': patch
---

fix: an aborted HTTP request answers `request_cancelled`, not `internal_error`

- `actions/transports_http.ts`: a request whose caller's `signal` aborted it, during the fetch or the body read, answers `request_cancelled` (a refusal, logged at `debug`) where it answered `internal_error` (`error sending request`, logged at `error`), as `FrontendWebsocketTransport` does
