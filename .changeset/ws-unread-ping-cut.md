---
'@fuzdev/fuz_app': minor
---

break: the cross-backend suites cover a client that pings and doesn't read its pongs

- new required flag `BackendCapabilities.ws_unread_ping_cut`: the backend drops such a client. `ts_default_capabilities` and `rust_default_capabilities` set it `true`
- a Bun backend sets it `false` and declares it in `expected_capability_skips`
- a Node backend on `ws` 8.22.0 or earlier fails the new case, since those versions hold pongs without limit: install 8.23.1 or later
- a Rust backend fails it until it is built on a `fuz` that bounds pongs
- `connect_raw_ws`'s client gains `send_pings`, `stop_reading` and `closed`, and its module exports `RAW_WS_OPCODE_PONG`
