---
'@fuzdev/fuz_app': patch
---

fix: `describe_spine_cross_suites` fails an `expected_skips` entry for a suite that skips itself because the mounted surface lacks its method, as stale, where it passed silently
