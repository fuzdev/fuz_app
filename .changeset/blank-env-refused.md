---
'@fuzdev/fuz_app': minor
---

feat: `BaseServerEnv` refuses a blank `DATABASE_URL` or `FUZ_BOOTSTRAP_TOKEN_PATH`

- a whitespace-only `DATABASE_URL` is refused, as an empty one was
- a blank (empty or whitespace) `FUZ_BOOTSTRAP_TOKEN_PATH` is refused rather than read as the path `''`; unset it for no bootstrap. The Rust spine's `BaseServerEnv` refuses both the same way
