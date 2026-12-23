---
'@fuzdev/fuz_app': patch
---

fix: `format_relative_time` reads `1y ago` from 360 to 364 days, where it read `0y ago`
