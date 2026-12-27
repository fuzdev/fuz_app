---
'@fuzdev/fuz_app': minor
---

feat: `bind_session_socket` (`ui/session_socket.svelte.ts`) opens and closes a `FrontendWebsocketClient` with the account `AuthState` has signed in, rejects at sign-in whatever was queued while no one was signed in, rechecks the session when the socket is revoked, closed for a lost role, or its reconnects keep failing, and reopens a revoked socket unless the recheck finds the session ended
