---
'@fuzdev/fuz_app': patch
---

fix: `MockWebSocket.close` leaves a closing or closed socket as it is, and a listener added while an event is dispatched waits for the next one, as in a browser
