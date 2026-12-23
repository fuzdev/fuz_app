---
'@fuzdev/fuz_app': patch
---

fix: `FrontendWebsocketClient.set_reconnect` measures the time a reconnect has waited on the monotonic clock, so a step of the wall clock no longer moves it later or leaves a shorter delay unapplied
