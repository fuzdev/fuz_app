---
'@fuzdev/fuz_app': patch
---

fix: `with_live_backend` leaves a later backend's handle in its `LiveBackend` when the body of a timed-out test settles late, so `teardown_live_backend` still reaches that backend
