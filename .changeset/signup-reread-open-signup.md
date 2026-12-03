---
'@fuzdev/fuz_app': patch
---

fix: signup reads `open_signup` again inside its transaction when the read before the hash found it open, so turning open signup off governs a signup already waiting on its hash: it needs a matching invite (403 `no_matching_invite` without one)
