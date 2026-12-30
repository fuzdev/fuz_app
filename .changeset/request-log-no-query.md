---
'@fuzdev/fuz_app': patch
---

fix: the server's request log has each request's path without its query, which carries the params of an RPC `GET`, such as a search term about people
