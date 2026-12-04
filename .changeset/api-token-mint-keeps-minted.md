---
'@fuzdev/fuz_app': minor
---

fix: the token and session caps never evict the credential their own mint answers with

- `created_at` is the transaction's start, so a token create or a login whose transaction began before another's but took the account lock after it carries the older timestamp, and at the cap could evict its own row and still answer with a dead credential; each cap now keeps the minted credential and the newest `max - 1` others
- break: `query_api_token_enforce_limit(deps, account_id, keep_id, max_tokens)` and `query_session_enforce_limit(deps, account_id, keep_id, max_sessions)` take the minted credential's id (the token's public id, the session's token hash), which they never evict
- break: `create_account_actions` throws unless `max_tokens` is `null` or a positive safe integer, and `create_account_route_specs` likewise for `max_sessions`
