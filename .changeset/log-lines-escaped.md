---
'@fuzdev/fuz_app': patch
---

fix: the `audit row dropped` line writes as `\uXXXX` each character that doesn't print and each space but the plain one, in its error's text too; the row in it still parses as the same JSON
