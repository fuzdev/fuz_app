---
'@fuzdev/fuz_app': patch
---

fix: `with_legible_setup_failure` reports a setup failure whose thrown value or cause JSON has no form for: a cycle or a bigint, where it threw the `JSON.stringify` error in its place, and a function or symbol, where it printed an empty line
