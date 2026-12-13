---
'@fuzdev/fuz_app': minor
---

break: `generate_daemon_token` moves from `auth/daemon_token.ts` to `testing/daemon_token_file.ts`, beside the rest of the test-only daemon-token producer; import it from `@fuzdev/fuz_app/testing/daemon_token_file.ts`
