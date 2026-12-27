---
'@fuzdev/fuz_app': minor
---

break: `AuthState.logout` signs the tab out only when the server ended the session or answers 401, and returns whether it did; after any other status or a dropped connection the tab stays signed in, as its cookie still is, where it showed signed out. To migrate, run what follows a logout, such as a `goto`, only when it returns `true`, call `check_session` when it returns `false` after a `submit_revoke_all` that succeeded, since that session is already ended, and return `Promise<boolean>` from an override
