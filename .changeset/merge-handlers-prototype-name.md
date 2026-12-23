---
'@fuzdev/fuz_app': patch
---

fix: `merge_frontend_action_handlers` keeps the handlers of a method named like an `Object.prototype` member, such as `constructor`, where it dropped them and wrote them onto that shared built-in member
