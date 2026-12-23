---
'@fuzdev/fuz_app': patch
---

fix: read `UV_THREADPOOL_SIZE` as libuv does when sizing the Argon2 gate, so a value such as `0` or `2abc` leaves password work fewer permits
