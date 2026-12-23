---
'@fuzdev/fuz_app': patch
---

fix: `spawn_backend` names the backend and closes its log file when Node refuses the spawn at once, such as for an argument that is too long
