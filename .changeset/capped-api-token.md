---
'@fuzdev/fuz_app': minor
---

feat: `create_capped_api_token` (`auth/api_token_queries.ts`) mints an API token as `account_token_create` does: it locks the live account, re-reads the session, applies the token cap, queues the closes of the evicted tokens and writes the `token_create` audit row
