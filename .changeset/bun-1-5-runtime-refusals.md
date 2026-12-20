---
'@fuzdev/fuz_app': minor
---

break: the cross-backend suites' tested Bun floor is 1.5.0; `ws_upgrade_runtime_refusals` is `runtime_refusals`

- `BackendCapabilities.ws_upgrade_runtime_refusals` is renamed `runtime_refusals`, `WS_UPGRADE_RUNTIME_REFUSALS` `RUNTIME_REFUSALS` and `WsUpgradeRuntimeRefusal` `RuntimeRefusal`, and it covers plain requests too: `'repeated_host'` joins `'empty_host'`, for a runtime that answers more than one `Host` line with its own bodiless `400`, as Bun does from 1.5.0. A Bun backend of your own declares `runtime_refusals: ['repeated_host']`
- a row of `request_header_conformance.json` lists them as `runtime_refusals`, was `upgrade_runtime_refusal`
- the Bun spine config declares `ws_handshake_pipelining: true`: from 1.5.0 Bun hands over frames sent with the upgrade request, so a Bun backend's `expected_capability_skips` drops it
