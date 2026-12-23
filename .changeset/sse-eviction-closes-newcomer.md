---
'@fuzdev/fuz_app': patch
---

fix: `SseRegistry.admit` returns `false`, and `subscribe` closes its stream, when a close listener of a stream the cap evicts closes the new registration or the registry
