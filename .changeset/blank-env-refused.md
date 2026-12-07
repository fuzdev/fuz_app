---
'@fuzdev/fuz_app': minor
---

feat: `BaseServerEnv` refuses a blank `DATABASE_URL` or `FUZ_BOOTSTRAP_TOKEN_PATH`

- a whitespace-only `DATABASE_URL` is refused, as an empty one was
- a blank (empty or whitespace) `FUZ_BOOTSTRAP_TOKEN_PATH` is refused rather than read as the path `''`; unset it for no bootstrap. The Rust spine's `BaseServerEnv` refuses both the same way
- a blank `HOST` reads as unset (`localhost`), as on the Rust spine; it reached `listen` as `''`, every interface
- blank means empty or only Unicode `White_Space`, the set the Rust spine's `trim` strips (`env_value_is_blank`, `EnvNonBlankString` in `env/env_schemas.ts`)
