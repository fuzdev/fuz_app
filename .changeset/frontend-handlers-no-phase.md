---
'@fuzdev/fuz_app': patch
---

fix: `generate_frontend_action_handlers` emits an empty interface when no spec has a frontend phase, where it emitted a lone `;`
