---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketClient` heeds a revocation or supersede that reaches a socket it already tore down

- `actions/socket.svelte.ts`: a socket `connect()` drops before its close event arrived (while it was closing, or crossing the server's close) keeps a listener for that event; a `WS_CLOSE_SESSION_REVOKED` there, or a `WS_CLOSE_CONNECTION_LIMIT` on a socket the server was already closing, closes the socket opened since and sets `revoked` or `superseded`, where before the client reconnected into a 401 or a connection-limit loop. The requests in flight on the socket opened since reject as that close does: `unauthenticated` for a revocation, `service_unavailable` for a supersede. A supersede crossing the client's own close (the teardown's, or the heartbeat timeout's) is ignored, since at the cap it can be the reconnect evicting its old socket, as is one still on its way once a `connect()` has cleared a supersede; a close that reaches any dropped socket after `disconnect()` is still ignored
- a revocation clears `superseded`, so the two are never both set
