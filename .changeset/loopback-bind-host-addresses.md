---
'@fuzdev/fuz_app': patch
---

fix: `is_loopback_bind_host` refuses a `127.` host that is no IPv4 address, such as `127.999.1.1`
