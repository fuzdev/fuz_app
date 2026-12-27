---
'@fuzdev/fuz_app': minor
---

break: `create_fuz_authorization_handler` and `run_authorization_phase` take a required `Logger` last, and every 500 `no_actors_on_account`, over REST, RPC and the WebSocket upgrade, logs an error `account has no active actors` with the `account_id`
