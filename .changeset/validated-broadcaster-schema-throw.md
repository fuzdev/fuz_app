---
'@fuzdev/fuz_app': patch
---

fix: in DEV, `create_validated_broadcaster` logs an error a `params` schema throws and still broadcasts, instead of throwing it to the caller
