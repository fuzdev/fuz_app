---
'@fuzdev/fuz_app': minor
---

feat: `create_rpc_client` and `create_frontend_rpc_client` take `on_unauthenticated`, called when a call settles with the `unauthenticated` code; pass it a `create_session_recheck` over `AuthState.recheck_session`, so a tab whose session ended signs out on its next refused call
