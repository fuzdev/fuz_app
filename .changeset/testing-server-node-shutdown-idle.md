---
'@fuzdev/fuz_app': patch
---

fix: the Node testing server's shutdown closes a kept-alive connection once its last response is done, instead of waiting out its keep-alive
