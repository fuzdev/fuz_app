---
'@fuzdev/fuz_app': minor
---

break: `create_admin_actions` and `create_standard_rpc_actions` require `login_account_rate_limiter` (pass `ctx.login_account_rate_limiter`, or `null` where the account routes run with that limiter off), for the new admin action `account_lockout_clear` (and its `account_lockout_clear` audit event), which clears an account's login and password-change failure buckets once its audit row commits; the admin accounts UI gains a "clear lockout" control (`AdminAccountsRpc.clear_lockout`, `AdminRpcApi.account_lockout_clear`)
