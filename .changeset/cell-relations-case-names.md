---
'@fuzdev/fuz_app': patch
---

test: the cell relations parity suite's visibility cases drop an internal tracking id from their names; a consumer listing them (a skip list, an expected-skip declaration) updates to the new names:

- `relation reads filter non-viewable targets: anon sees only public children`
- `relation reads filter non-viewable targets: viewer-grant sees only independently-viewable children`
- `clone: shallow drops edges to non-viewable children (no count leak)`
- `clone: deep silently skips non-viewable children (no count leak)`
