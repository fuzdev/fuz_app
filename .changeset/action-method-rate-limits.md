---
'@fuzdev/fuz_app': minor
---

feat: `action_method_rate_limits` gives an action method a rate budget of its own, stacked on its class's

- feat: `AppServerOptions.action_method_rate_limits` maps a method to `RateLimiterOptions` or a `RateLimiter`. The budget is charged after the class limiters, keyed as the spec's class keys (the client IP's /64 for `'ip'`, the account id for `'account'` and `'mutation'`); a refusal on any axis records nothing on the others, and is the class refusal's `rate_limited` 429 with `retry_after`. Options build no limiter under `rate_limiters: 'disabled_for_testing'`; an instance is used as given
- feat: assembly throws on a budget naming a method no RPC or WS endpoint mounts, on a spec with no `rate_limit` class or `'both'`, or on a method its endpoints mount with specs of different classes
- break: `AppServerContext`, `PerformActionDeps`, `CreateRpcEndpointOptions` and `RegisterActionWsOptions` require `action_method_rate_limiters` (`ReadonlyMap<string, RateLimiter>`; pass `new Map()` for none); on `AppServerContext` it holds the resolved budgets
- feat: the cross-backend action rate-limit suite takes `method_max_attempts`, and the backend configs `action_method_rate_limit_max_attempts` (`FUZ_ACTION_METHOD_RATE_LIMIT_MAX_ATTEMPTS`, on `cell_get`)
