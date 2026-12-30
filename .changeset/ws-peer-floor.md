---
'@fuzdev/fuz_app': minor
---

break: the optional `ws` peer is `>=8.23.1`. Earlier versions hold the pongs of a client that pings and doesn't read, with no limit, so one client could use up a Node server's memory. A server on Node upgrades `ws` with this release
