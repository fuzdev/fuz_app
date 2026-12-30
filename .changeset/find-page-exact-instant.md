---
'@fuzdev/fuz_app': patch
---

fix: a paged find neither repeats nor skips a row dated after June 2255, where its cursor's instant was computed through a double, and the largest cursor reads a page on pglet, which answered a 500
