---
'@fuzdev/fuz_app': patch
---

fix: answer the db browser's row delete 404 `row_not_found` for an id that is no date, or a date the calendar doesn't have, where it was a 500; a timestamp's bad time zone still answers 500
