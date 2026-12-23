---
'@fuzdev/fuz_app': patch
---

fix: `RoleGrantOffersState.reset` keeps the cache clear of an RPC still in flight, whose late answer refilled it
