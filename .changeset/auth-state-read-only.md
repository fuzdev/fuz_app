---
"@fuzdev/fuz_app": minor
---

break: `AuthState`'s state is read-only from outside, so the send order `recheck_session` rests on can't be broken by an assignment

- breaking: `verifying`, `verified`, `verify_error`, `account`, `actor`, `role_grants`, `needs_bootstrap`, and `session_checked` are getters over private state, with the same reactivity, and `account`, `actor`, `role_grants`, and `active_role_grants` are typed `Readonly` (`Readonly<SessionAccount>`, `Readonly<ActorSummaryJson>`, `ReadonlyArray<Readonly<RoleGrantSummaryJson>>`) — read-only at the type level, not frozen at runtime. The methods (`check_session`, `recheck_session`, `login`, `bootstrap`, `signup`, `logout`, `clear_verify_error`) are their only writers, for a subclass too. Code that assigned one, or wrote through one, calls the method that writes it, and a function taking the grant list takes a `ReadonlyArray`; a test seeds the state through a mocked status answer to `check_session` (a 200 body to sign in with grants, a 401 with `bootstrap_available` for `needs_bootstrap`), and through a refused `login` for `verify_error`
- `clear_verify_error()` clears `verify_error`, what `LoginForm`, `BootstrapForm`, and `SignupForm` call on input in place of assigning it; a consumer's own auth form does the same
