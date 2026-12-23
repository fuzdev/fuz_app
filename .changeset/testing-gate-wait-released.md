---
'@fuzdev/fuz_app': patch
---

fix: `TestingGate.wait` keeps waiting when the request that woke it is released before it answers, instead of answering `0`
