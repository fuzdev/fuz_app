---
'@fuzdev/fuz_app': patch
---

fix: serve a fact stored with a blank `content_type`, or one a header can't carry, as `application/octet-stream` instead of answering 500; a type with a newline at either end, which was served without it, now gets `application/octet-stream` too
