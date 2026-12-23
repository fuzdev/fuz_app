---
'@fuzdev/fuz_app': patch
---

fix: `TableState.delete_row` lowers `total` once when a refetch answers during the delete, where it counted the row out twice
