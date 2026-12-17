---
'@fuzdev/fuz_app': patch
---

fix: error and validation text in the UI components takes `negative_60` instead of `color_c_50`, which was under AA contrast (3.4 to 4.3:1) on the page in light themes and pinned errors to red where a theme moves the negative intent off it
