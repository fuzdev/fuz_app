# actions/ — SAES (Symmetric Action Event System)

> One `ActionSpec` is served over JSON-RPC on HTTP and over WebSocket, and typed
> on the client from the same object.

The larger modules open with a comment that explains their design.

Read next, by task:

- Writing an action, an endpoint or a typed client: ../../../docs/usage.md §Canonical action-spec shape, §Single JSON-RPC 2.0 Endpoint, §WebSocket Endpoint, §Typed Client Codegen.
- The limits and closes of a socket: ../../../docs/security.md §WebSocket Connection Cap, §WebSocket Request Bounds, §Inbound JSON Bounds, §Outbound Bounds, §Connection Admission, §Closing on Revocation.
- Effects queued for after the commit: `http/CLAUDE.md` §Pending Effects.
- Refusals and their `data.reason`: ../../../docs/architecture.md §Error Schema System.
- Testing an action: `testing/CLAUDE.md` §RPC helpers over HTTP, and `create_ws_test_harness` (`testing/ws_round_trip.ts`) for a WebSocket endpoint in process, without its upgrade guards.

## Module map

Specs and dispatch:

- `action_spec.ts` — `ActionSpec` and its three kinds: `request_response` (called through the dispatchers), `remote_notification` (pushed over WebSocket or SSE, or the client's `cancel`), `local_call` (run by the client itself).
- `action_types.ts` — what a handler is written against: `rpc_action`, `ActionContext`, `RpcAction`.
- `compile_action_registry.ts` — the checks both dispatchers run at registration.
- `perform_action.ts` — the dispatch core both transports share: the auth gates, limits, validation, transaction.
- `action_rpc.ts` — `create_rpc_endpoint`, the HTTP binding.
- `ws_endpoint_spec.ts` — `WsEndpointSpec`, what a consumer declares for a WebSocket endpoint. `register_action_ws.ts` mounts it, and `ws_socket_session.ts` is one socket from admission to close.
- `protocol.ts` — `protocol_actions` and `to_ws_actions`, over the protocol actions `heartbeat.ts`, `cancel.ts` and `peer_ping.ts`.
- `action_bridge.ts` — `create_action_event_spec`, a notification spec as an SSE `EventSpec`.

Live connections on the server:

- `connection_registry.ts` — `ConnectionRegistry`, the open sockets and what is sent to them. `ws_outbound_writer.ts` is one connection's outbound queue and its deadlines, `peer_request.ts` the matching of replies to server→client requests.
- `connection_closer.ts` — closing connections on revocation: `queue_connection_close`, `RealtimeCloser`, `create_revocation_guard`.
- `notification_sender.ts` — `NotificationSender`, what `ctx.notification_sender` is.
- `broadcast_api.ts` — `create_broadcast_api`, typed notifications to many connections.

Rooms and presence sets:

- `room_action_specs.ts` (the wire), `room_registry.ts` (`RoomRegistry`), `room_actions.ts` (`create_room_actions`), `room_ice.ts` (STUN and TURN servers for a join's answer), `room_rpc.ts`, `room_client.svelte.ts` (`RoomClient`).
- `presence_action_specs.ts`, `presence_registry.ts` (`PresenceRegistry`), `presence_actions.ts` (`create_presence_actions`), `presence_rpc.ts`, `presence_client.svelte.ts` (`PresenceClient`).
- Shared by the two: `realtime_scope.ts` (eviction scopes and reasons), `admit_action_spec.ts` (which credentials may join, watch or hold), `ws_request_rpc.ts` (calling a WebSocket-only verb), and `hub_*.ts`, the `@internal` building blocks of the registries.

Client:

- `frontend_rpc_client.ts` — `create_frontend_rpc_client`, the client in one call. `rpc_client.ts` holds the two Proxies under it, `create_rpc_client` (answers a `Result`) and `create_throwing_api`.
- `socket.svelte.ts` — `FrontendWebsocketClient`: reconnect, durable queue, heartbeat.
- `transports.ts` — `Transports`, which picks a transport for each call, and the `WS_CLOSE_*` codes and message cap that server and client share. `transports_http.ts` and `transports_ws.ts` are the two transports.
- `action_dispatcher.ts` — `ActionDispatcher`, sending over the transports and dispatching what arrives.
- `action_event.ts` — `ActionEvent`, the phases and steps of one call as a client tracks them, with `action_event_types.ts`, `action_event_data.ts` and `action_event_helpers.ts`.
- `action_registry.ts`, `action_codegen.ts` — `ActionRegistry` and the `generate_*` helpers of a consumer's `*.gen.ts` files.

## Adding an action

- Declare the spec at module scope with `satisfies`, never with a type annotation, and bind the handler with `rpc_action`, whose comment says what an annotation loses.
- **A write declares `side_effects: true`.** That opens the transaction, and a success audit row is refused without one (`auth/CLAUDE.md` §Audit emitter).
- **What announces a write waits for its commit**: `emit_after_commit` for a notification, and for a revocation the `queue_*` helper of what it ends (§Connection closer, §Rooms, §Presence).
- **An input that accepts `{}` while its handler refuses it with a reason** is marked `empty_input_handler_guarded` (`schema_meta.ts`), or the generated client types the input as optional.
- **A refusal's reason goes in the spec's `error_reasons`.** A source scan holds the offer actions' lists to their handlers, ../../test/auth/role_grant_offer_actions.error_reasons.test.ts. For the room and presence verbs a test holds each family's declared reasons, taken together, to what its error map (`to_room_jsonrpc_error`, `to_presence_jsonrpc_error`) can produce. Nothing checks which verb throws which, so change a verb's list by hand with its handler. The admin, account, self-service role and cell specs declare none, so don't take one as the model for this.
- **One of fuz_app's own actions needs a Rust twin** with the same declarations (`ActionManifestEntry` lists them), and ../../test/cross_backend/action_manifest_parity.cross.test.ts compares the two spines. A plain `gro test` skips it: run `npm run test:cross:parity`, which needs PostgreSQL (`FUZ_TEST_POSTGRES_URL`). The twin's steps are in the `fuz` repo's `docs/crates.md` §Adding an action.
- **It also declares an `id_access` on each id in its input** (`id_access.ts`), and an RPC action takes a row in ../../test/cross_backend/spine_method_coverage.ts. `auth/CLAUDE.md` §RPC action surfaces has what else an account or admin action owes.

### Registry compile

`compile_action_registry` runs for both dispatchers, so a rule about a spec's
shape that can be read off the spec goes there, not in a test. Its module comment
lists the checks, and `RouteAuth` (`http/auth_shape.ts`) explains the auth ones.

## Single JSON-RPC 2.0 endpoint

`create_rpc_endpoint` owns the envelope and the method lookup, and
`perform_action` does the rest, as it does for a WebSocket message. Don't add a
guard to its routes: each action's auth is checked in the dispatch.

The order of the steps, and why validation comes after the authority gates and
the rate limit, is the module comment of `perform_action.ts`. The Rust spine keeps
the same order, so changing it changes both.

## WebSocket endpoints

A consumer declares `ws_endpoints` on `create_app_server`. `WsEndpointSpec.actions`
says what an entry serves with and without a list of its own.

**A WebSocket-only verb needs a written list.** The room and presence verbs can't
go on the RPC endpoint, so an endpoint serving them beside the RPC actions passes
`[...to_ws_actions(rpc_actions), ...room_actions, ...room_notification_actions]`.

### `register_action_ws` — the endpoint

The module comment of `register_action_ws.ts` explains the upgrade route and the
order of its guards, and that of `ws_socket_session.ts` an open socket.

A mount outside `create_app_server` passes what that assembly would, as each
option's comment says. Three steps aren't options:

- add the returned registry to `deps.notification_sender`
- register the revocation guard (§Revocation guard)
- mount inside `AUTH_MIDDLEWARE_PATH`, since no credential is read elsewhere

**A reply goes out before the message's effects are flushed**, so a cross-backend
test that reads the audit log after a WebSocket reply calls the
`_testing_drain_effects` barrier first.

### Close codes

The `WS_CLOSE_*` constants are in `transports.ts`. A new code gets its reason
constant beside it, and the same number and text in the Rust spine when that sends
it. If a reconnect would be wrong, it also gets a branch in
`FrontendWebsocketClient`, whose comment lists the closes that never reconnect on
their own. An explicit `connect()` reopens after any of them.

## `ConnectionRegistry`

- **An upgrade registers in two phases** ("Two-phase registration" in `connection_registry.ts`), never with `add_connection`.
- **Server→client requests** are `ctx.request_client` in a handler (../../../docs/usage.md §Server→client requests) and `request_connection` for a connection of your choice. `ActionDispatcher` has no part in them on the server.
- **`request_connection` checks no auth.** It asks that the connection is registered and admitted, and nothing about its account, roles or credential, so a caller whose request needs one of those checks it first. What does hold: a reply settles only a request sent on its own connection, the requests waiting on one connection are capped, and each ends at its deadline or with its connection if no reply comes. The Rust twin, `ActionPeer::request`, checks no auth either.
- A new way to name connections for closing is a field of `ConnectionIdentity` and a `ConnectionCloseTarget` kind, matched in `connection_identity_matches` and, for streams, `create_sse_connection_closer` (`realtime/audit_log_sse.ts`).

## Connection closer

A socket's or stream's credential is checked as it opens and not again, so a
revocation reaches it only when something closes it. The module comment of
`connection_closer.ts` has the reasoning.

- **Close after the commit, never inline.** In a route's or an action's transaction, call `queue_connection_close`. A handler that opens its own transaction calls `close_connections_after_commit` straight after it. Admission relies on this order.
- **Close only when the revocation hit**, if its id came from the caller. A close on a miss would let anyone close another user's connections.
- A factory whose handlers revoke takes `RevokingActionFactoryDeps` (`auth/deps.ts`), whose `connection_closer` is required.
- **One closer reaches every transport**, `deps.connection_closer`. A consumer's own `SseRegistry` joins with `deps.connection_closer.add(create_sse_connection_closer(registry))`, over the instance its streams register on, and a registry mounted by hand through the `connection_closer` option of its mount.

### Revocation guard

`create_revocation_guard` repeats the close that a success audit row calls for. It
is the backup: the handler still queues its own close.

- Which connections a row closes is `to_connection_close_target`, by the `RevocationScope` its event type declares in `audit_event_revocation_scopes` (`auth/audit_log_schema.ts`).
- `create_app_server` registers one guard, after the audit stream's listener, so that the row reaches the stream before the close. Wiring by hand keeps that order.

## Notification sender

A handler sends to an account's sockets, from either transport, through
`ctx.notification_sender` inside `emit_after_commit`. Don't pass a sender to an
action factory: the module comment of `notification_sender.ts` says what that
would miss. `ctx.notify` reaches only the connection that made the call.

## Rooms

A room is a call's members, relayed to each other over one endpoint's sockets. For
who is present in a group, or a consumer's own notification to a group, use
presence. The TS and Rust registries are twins on one wire, held to it by the
`rooms_ws` cross suite (`testing/cross_backend/rooms_ws.ts`).

- **Create the `ConnectionRegistry` yourself**, build the room registry over it, and pass it as the `registry` of the endpoint's `WsEndpointSpec`.
- **An action that takes access away queues `queue_room_evict`**, since the registry never re-checks a seat or a watch it admitted.
- In a page, `RoomClient` over `create_room_rpc` (`room_rpc.ts`) sends the verbs, never the typed RPC client, whose HTTP fallback serves none of them. `RtcMesh` (`rtc/`) connects a room's peers.

## Presence

A presence set's watchers hear who is present and what the consumer publishes. The
rules of §Rooms apply, with `queue_presence_evict`, `PresenceClient` and
`create_presence_rpc`. The twins are held together by the `presence_ws` cross
suite (`testing/cross_backend/presence_ws.ts`).

- **A removal awaits `queue_presence_evict` last in its transaction**, with the sets it takes someone out of in `fence`. Two removals that can fence the same set first take a database lock they share. "The publish fence" in `presence_registry.ts` says what breaks otherwise.
- **Publish after the commit**, with `queue_presence_publish`. Inside the transaction it can deadlock with a removal.
- For a hold the actor takes back, use `queue_presence_withdraw`.

## Protocol actions

`heartbeat`, `cancel` and `peer/ping` belong to the wire, not to a consumer's
domain, so codegen leaves them out unless asked.

- A new one goes in `protocol_actions` and in `PROTOCOL_ACTION_METHODS` (`action_codegen.ts`). ../../test/actions/action_codegen.test.ts fails when the two differ.
- **Its module never imports `perform_action.ts`**, or every frontend that imports the specs bundles the server's auth and query modules. `action_types.ts` is there for the types.

## Registry + codegen

A consumer's `*.gen.ts` files call the `generate_*` helpers and join their output
with `compose_gen_file`. The options they share are the module comment of
`action_codegen.ts`, and the wiring is
../../../docs/usage.md §Typed Client Codegen.

- **Two typed surfaces, one per direction**: `FrontendActionsApi` types the client of `create_rpc_client`, and `BackendActionsApi` that of `create_broadcast_api`.
- A new call surface takes `ActionCallInputs`, and a handler or receiver `ActionInputs`. `generate_action_inputs_outputs` says how they differ.
- `generate_action_method_enums` emits three enums: `ActionMethod`, `RemoteNotificationActionMethod` and `LocalCallActionMethod`. Their methods come from getters of `ActionRegistry`, which has only the getters something reads.
- A change to the output fails ../../test/actions/action_codegen.fixture.test.ts, which compares it to a frozen text. When the change is meant, regenerate the fixture as that test's comment says.

## Client

- Whether a request made while the socket is down goes over HTTP or waits for the reconnect is `queue` (`FrontendRpcClientWsOptions`): ../../../docs/usage.md §Client-authoritative vs server-authoritative dispatch.
- **Tag a read input that holds a secret or personal data** (`sensitivity.ts`), or the client can send it in the URL of a `GET`.
- **`request` rejects while the client is `revoked`**, never queues, so the `connect()` that revives it sends nothing asked for under the old session.
- Opening and closing the socket with the session, and the recheck after a revocation, is `bind_session_socket` (`ui/session_socket.svelte.ts`). It is in `ui/` with `AuthState`, which nothing here imports.
- What the server pushes needs its spec in the client's `specs` and a `'receive'` handler in `action_handlers`.
