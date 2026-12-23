---
'@fuzdev/fuz_app': patch
---

fix: `SocketTab.request` on a closing socket rejects with `service_unavailable`, as on a closed one, where it threw a plain `Error`
