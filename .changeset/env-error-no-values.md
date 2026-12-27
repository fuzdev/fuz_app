---
'@fuzdev/fuz_app': minor
---

break: `EnvValidationError.raw` is gone, so printing the error shows no env value, and its constructor takes `(issues, all_undefined)`. To migrate, read a value from your own env source
